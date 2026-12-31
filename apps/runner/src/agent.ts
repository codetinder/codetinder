import type {
  CiAgentAuthSuccess,
  CiRotateAgentAuthPayload,
  CiRotateAgentAuthSuccess,
} from '@codetinder/api/github';
import {
  type ChildEnv,
  decryptAgentAuth,
  deriveRepoPublicKey,
  encryptAgentAuth,
  GROK_CLI_PACKAGE,
  inheritEnv,
  messageOf,
  runCaptured,
} from '@codetinder/cli-core';
import {
  type AcpxConfig,
  AGENT_PROVIDERS,
  type AgentAuthMode,
  type AgentAuthPayload,
  type AgentName,
  formatRepoPrivateKey,
  oneLine,
  parseRepoPrivateKey,
  REPO_KEY_VERSION,
  REPO_PRIVATE_KEY_SECRET_NAME,
  RESERVED_ACPX_CONFIG_OPTIONS,
  type RepoPrivateKey,
  SessionFileSchema,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import * as Cause from 'effect/Cause';
import * as Config from 'effect/Config';
import * as Console from 'effect/Console';
import * as Context from 'effect/Context';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Predicate from 'effect/Predicate';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Redacted from 'effect/Redacted';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import { WorkerClient } from './worker-client';

/** `read-only` may read the copy it runs in; `edit` may also change files in it. Never a shell. */
export type AgentMode = 'read-only' | 'edit';

export type AgentPrompt = {
  /** A workspace of `makeAgentWorkspace`: the agent loads whatever configuration it finds there. */
  readonly cwd: string;
  readonly prompt: string;
  readonly mode: AgentMode;
  readonly timeout: Duration.Duration;
  readonly acpx?: AcpxConfig;
};

/** The agent gave no answer; the message says why, and what the developer can do. */
export class AgentFailedError extends Schema.TaggedError<AgentFailedError>()('AgentFailedError', {
  reason: Schema.Literals([
    'MissingCredential',
    'SessionSuperseded',
    'NotInstalled',
    'TimedOut',
    'Failed',
  ]),
  message: Schema.String,
}) {}

/** The coding agent whose credential the repository has connected. */
export class AgentDriver extends Context.Service<
  AgentDriver,
  {
    readonly activeAgent: () => Effect.Effect<AgentName, AgentFailedError>;
    /** Sends the agent one prompt and returns the text it answers with. */
    readonly runPrompt: (prompt: AgentPrompt) => Effect.Effect<string, AgentFailedError>;
  }
>()('@codetinder/runner/AgentDriver') {}

export class AgentAuthStoreError extends Schema.TaggedError<AgentAuthStoreError>()(
  'AgentAuthStoreError',
  {
    reason: Schema.Literals([
      'NotFound',
      'EpochMismatch',
      'GenerationMismatch',
      'Forbidden',
      'Unavailable',
      'BadRequest',
    ]),
    message: Schema.String,
  },
) {}

const STORE_ERROR_REASONS: Readonly<Record<string, AgentAuthStoreError['reason']>> = {
  NotFoundError: 'NotFound',
  UnauthorizedError: 'Forbidden',
  ForbiddenError: 'Forbidden',
  BadRequestError: 'BadRequest',
  PayloadTooLargeError: 'BadRequest',
  EpochMismatch: 'EpochMismatch',
  GenerationMismatch: 'GenerationMismatch',
};

const toStoreError = (error: { readonly _tag: string; readonly reason?: unknown }) => {
  const kind = error._tag === 'ConflictError' ? String(error.reason) : error._tag;
  return new AgentAuthStoreError({
    reason: STORE_ERROR_REASONS[kind] ?? 'Unavailable',
    message: messageOf(error),
  });
};

/** Keeps a job short of hanging on its last step, after the agent has answered. */
const STORE_TIMEOUT = {
  duration: '30 seconds',
  orElse: () =>
    Effect.fail(
      new AgentAuthStoreError({
        reason: 'Unavailable',
        message: "codetinder.dev didn't answer in time",
      }),
    ),
} as const;

/** The repository's encrypted credential on codetinder.dev, which holds no key to it. */
export class AgentAuthStore extends Context.Service<
  AgentAuthStore,
  {
    readonly get: () => Effect.Effect<CiAgentAuthSuccess, AgentAuthStoreError>;
    /** Replaces the ciphertext, unless another run or the wizard has done so first. */
    readonly rotate: (
      payload: CiRotateAgentAuthPayload,
    ) => Effect.Effect<CiRotateAgentAuthSuccess, AgentAuthStoreError>;
  }
>()('@codetinder/runner/AgentAuthStore') {
  static readonly layerFromWorkerClient = Layer.effect(
    AgentAuthStore,
    Effect.gen(function* () {
      const { ci } = yield* WorkerClient;
      return AgentAuthStore.of({
        get: Effect.fn('AgentAuthStore.get')(
          () => ci.getAgentAuth().pipe(Effect.mapError(toStoreError)),
          Effect.timeoutOrElse(STORE_TIMEOUT),
        ),
        // Safe to repeat, as `WorkerClient` does: the server knows a rotation it has already taken.
        rotate: Effect.fn('AgentAuthStore.rotate')(
          payload => ci.rotateAgentAuth({ payload }).pipe(Effect.mapError(toStoreError)),
          // It runs as a prompt ends, uninterruptible, where the timeout couldn't stop it otherwise.
          Effect.interruptible,
          Effect.timeoutOrElse(STORE_TIMEOUT),
        ),
      });
    }),
  );
}

type AgentLaunch = {
  /** The npm packages of the run, pinned: they are handed the credential. */
  readonly packages: readonly string[];
  /** How `acpx` names the agent. */
  readonly agentArgs: readonly string[];
  /** What `acpx` grants when the agent asks; a request nobody can answer is refused. */
  readonly permissionArgs: Readonly<Record<AgentMode, readonly string[]>>;
  /** The agent's own permission mode for each of ours; none for one without modes. */
  readonly modes: Readonly<Record<AgentMode, string>> | undefined;
  /** Configuration written into the agent's home, by path: what its modes can't say. */
  readonly homeFiles: (mode: AgentMode, credential: Credential) => Readonly<Record<string, string>>;
  /** The other names an API key needs so that the agent's ACP handshake picks it up. */
  readonly apiKeyAliases: readonly string[];
  /** Non-secret runtime flags for the agent subprocess. */
  readonly runtimeEnv: Readonly<Record<string, string>>;
};

const ACPX = 'acpx@0.23.0';

/**
 * Reads only. An agent whose own mode covers its edits makes them with its own tools (`--no-fs`):
 * through acpx each write would be a request for permission.
 */
const READS_ONLY = {
  'read-only': ['--approve-reads'],
  edit: ['--approve-reads', '--no-fs'],
} as const;

/**
 * Grok has no mode that confines its edits, so acpx makes them for it and refuses a path outside the
 * working directory. Only then may it approve: the policy settles every request first, and refuses
 * all but a read or an edit.
 */
const EDITS_THROUGH_ACPX = {
  'read-only': ['--approve-reads'],
  edit: [
    '--approve-all',
    `--permission-policy=${JSON.stringify({
      autoDeny: ['execute', 'fetch', 'delete', 'move', 'other'],
      autoApprove: ['edit', 'read', 'search'],
      defaultAction: 'deny',
    })}`,
  ],
} as const;

/** Grok runs some commands without asking, unless a rule of its own configuration denies them. */
const grokConfig = (mode: AgentMode): string => {
  const denied = ['Bash', 'WebFetch', 'WebSearch', 'MCPTool', ...(mode === 'edit' ? [] : ['Edit'])];
  return `[ui]\npermission_mode = "default"\n\n[permission]\ndeny = ${JSON.stringify(denied)}\n`;
};

/**
 * How each agent is launched, and how it is let edit files in its directory without being let run
 * commands. The mode is always named: left out, some agents start in one that approves itself.
 */
export const AGENT_LAUNCHES: Readonly<Record<AgentName, AgentLaunch>> = {
  claude: {
    // Installed beside acpx, so acpx never resolves an adapter from the pull request's directory.
    packages: [ACPX, '@agentclientprotocol/claude-agent-acp@0.95.0'],
    agentArgs: [AGENT_PROVIDERS.claude.acpxAgent],
    permissionArgs: READS_ONLY,
    modes: { 'read-only': 'default', edit: 'acceptEdits' },
    homeFiles: () => ({}),
    apiKeyAliases: [],
    runtimeEnv: {},
  },
  codex: {
    // Newer than acpx's own pick, whose Codex is refused the current models.
    packages: [ACPX, '@agentclientprotocol/codex-acp@2.13.0'],
    agentArgs: [AGENT_PROVIDERS.codex.acpxAgent],
    permissionArgs: READS_ONLY,
    modes: { 'read-only': 'read-only', edit: 'workspace-write' },
    // Force file-backed credentials so Codex always reads/rotates .codex/auth.json rather than a keyring.
    homeFiles: () => ({ '.codex/config.toml': 'cli_auth_credentials_store = "file"\n' }),
    apiKeyAliases: ['ACPX_AUTH_API_KEY'],
    runtimeEnv: {},
  },
  grok: {
    packages: [ACPX, GROK_CLI_PACKAGE],
    agentArgs: [AGENT_PROVIDERS.grok.acpxAgent],
    permissionArgs: EDITS_THROUGH_ACPX,
    modes: undefined,
    homeFiles: mode => ({ '.grok/config.toml': grokConfig(mode) }),
    apiKeyAliases: [],
    runtimeEnv: {},
  },
  agy: {
    // Antigravity's CLI isn't on npm: `codetinder-runner prepare` installs it in the job.
    packages: [ACPX],
    agentArgs: ['--agent', AGENT_PROVIDERS.agy.acpxAgent],
    permissionArgs: READS_ONLY,
    modes: { 'read-only': 'default', edit: 'accept-edits' },
    // API-key mode requires modelProvider: "gemini" in settings.json; subscription mode must omit it.
    homeFiles: (_mode, credential): Readonly<Record<string, string>> =>
      credential._tag === 'Variable'
        ? { '.gemini/antigravity-cli/settings.json': '{"modelProvider":"gemini"}\n' }
        : {},
    apiKeyAliases: ['ACPX_AUTH_GEMINI_API_KEY'],
    // Force file-based OAuth token storage so agy never reads the host keyring, and skip updates in CI.
    runtimeEnv: {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    },
  },
};

/** The command line of one prompt, which `acpx` reads from stdin. */
export const agentArgs = ({
  agent,
  mode,
  cwd,
  timeout,
  acpx,
  npmCache,
}: Omit<AgentPrompt, 'prompt'> & {
  readonly agent: AgentName;
  readonly npmCache: string;
}): string[] => {
  const { packages, permissionArgs, agentArgs: agentName, modes } = AGENT_LAUNCHES[agent];
  const configOptionArgs =
    acpx?.configOptions === undefined
      ? []
      : Object.entries(acpx.configOptions)
          .filter(([optionKey]) => !RESERVED_ACPX_CONFIG_OPTIONS.has(optionKey.toLowerCase()))
          .map(([optionKey, optionValue]) => `--config-option=${optionKey}=${optionValue}`);
  return [
    '--yes',
    `--cache=${npmCache}`,
    ...packages.map(name => `--package=${name}`),
    '--',
    'acpx',
    `--cwd=${cwd}`,
    ...permissionArgs[mode],
    '--non-interactive-permissions=deny',
    '--no-terminal',
    '--format=quiet',
    `--timeout=${Math.ceil(Duration.toSeconds(timeout))}`,
    ...(acpx?.model === undefined ? [] : [`--model=${acpx.model}`]),
    ...agentName,
    'exec',
    ...configOptionArgs,
    ...(modes === undefined ? [] : [`--config-option=mode=${modes[mode]}`]),
    '--file=-',
  ];
};

/** The run's one credential: a secret in the environment, or a login restored as a file. */
type Credential =
  | {
      readonly _tag: 'Variable';
      /** The variable the agent reads it from. */
      readonly envName: string;
      readonly isApiKey: boolean;
      readonly value: Redacted.Redacted<string>;
    }
  | { readonly _tag: 'AuthFile'; readonly file: string; readonly value: Redacted.Redacted<string> };

/** An unacknowledged rotation kept whole so a retry matches the server's idempotent ciphertext check. */
type PendingRotation = {
  readonly secret: Redacted.Redacted<string>;
  readonly payload: CiRotateAgentAuthPayload;
};

/** The decrypted credential, with what it takes to encrypt its next version. */
type ActiveAgentAuth = {
  readonly agent: AgentName;
  readonly mode: AgentAuthMode;
  readonly epoch: string;
  readonly privateKey: Redacted.Redacted<RepoPrivateKey>;
  /** The version on codetinder.dev this run last read or wrote. */
  readonly generation: number;
  readonly credential: Credential;
  /** The wizard has replaced the credential: what this run holds must not overwrite it. */
  readonly isEpochStale: boolean;
  /** The login was renewed, and its save hasn't been acknowledged yet. */
  readonly pendingRotation: PendingRotation | undefined;
};

const missingCredential = (message: string) =>
  new AgentFailedError({ reason: 'MissingCredential', message });

const readPrivateKey = Effect.fn('agent.readPrivateKey')(function* () {
  const rawKey = yield* Config.Redacted(REPO_PRIVATE_KEY_SECRET_NAME).pipe(
    Config.option,
    Effect.orDie,
  );
  if (Option.isNone(rawKey) || Redacted.value(rawKey.value).trim() === '') {
    return yield* missingCredential(
      `${REPO_PRIVATE_KEY_SECRET_NAME} is not set in GitHub Secrets. Run \`${WIZARD_COMMAND}\` and choose "Add repository key" or "Rotate encryption key" to save a new one.`,
    );
  }
  const parsedKey = parseRepoPrivateKey(Redacted.value(rawKey.value));
  if (parsedKey === undefined) {
    return yield* missingCredential(
      `${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets isn't a valid CodeTinder key. Run \`${WIZARD_COMMAND}\` and choose "Rotate encryption key" to replace it.`,
    );
  }
  return Redacted.make(formatRepoPrivateKey(parsedKey.keyBase64Url));
});

const isGitHubActions = Config.String('GITHUB_ACTIONS').pipe(
  Config.option,
  Effect.orDie,
  Effect.map(Option.contains('true')),
);

const toCredential = ({ agent, mode, secret }: AgentAuthPayload) => {
  const { apiKeyEnvName, localAuthRelativePath, secretEnvName } = AGENT_PROVIDERS[agent];
  const value = Redacted.make(secret);
  if (mode === 'api-key') {
    return Effect.succeed<Credential>({
      _tag: 'Variable',
      envName: apiKeyEnvName,
      isApiKey: true,
      value,
    });
  }
  if (localAuthRelativePath !== undefined) {
    return Effect.succeed<Credential>({ _tag: 'AuthFile', file: localAuthRelativePath, value });
  }
  if (secretEnvName === undefined) return Effect.die(`${agent} has no variable to read`);
  return Effect.succeed<Credential>({
    _tag: 'Variable',
    envName: secretEnvName,
    isApiKey: false,
    value,
  });
};

/**
 * The agent's whole environment. It reads a pull request's text, which can hold instructions, so it
 * gets a home of its own and its one credential: no GitHub or OIDC token, and no other provider's.
 */
export const agentEnv = Effect.fn('agent.env')(function* ({
  home,
  agent,
  credential,
}: {
  readonly home: string;
  readonly agent: AgentName;
  readonly credential: Credential;
}) {
  const path = yield* Path.Path;
  const names =
    credential._tag === 'Variable'
      ? [credential.envName, ...(credential.isApiKey ? AGENT_LAUNCHES[agent].apiKeyAliases : [])]
      : [];
  return {
    ...(yield* inheritEnv(['PATH', 'LANG', 'LC_ALL'])),
    HOME: home,
    TMPDIR: path.join(home, 'tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: path.join(home, '.codex'),
    GROK_HOME: path.join(home, '.grok'),
    GROK_AUTH_PATH: path.join(home, '.grok', 'auth.json'),
    GEMINI_HOME: path.join(home, '.gemini'),
    ...AGENT_LAUNCHES[agent].runtimeEnv,
    ...Object.fromEntries(names.map(name => [name, Redacted.value(credential.value)])),
  } satisfies ChildEnv;
});

/**
 * A provider's refusal, as Codex gives it: as its answer, in a run that ends well. An answer has no
 * line like these, whatever code it quotes: it is one JSON document.
 */
const PROVIDER_ERROR =
  /^(?:unexpected status [45]\d\d\b.*|Your access token could not be refreshed.*|\{"type":"error","status":[45]\d\d\b.*)$/m;

const SESSION_EXPIRED =
  /AUTH_REQUIRED|authentication required|invalid_grant|(?:refresh|access|oauth) ?_?token\b.*\b(?:expired|invalid|revoked|reused|already used)|(?:expired|invalid|revoked) (?:refresh|access|oauth) ?_?token|\b401\b|could not be refreshed|not logged in|please (?:log|sign) ?in/i;

const COMMAND_MISSING = /\bENOENT\b|command not found|AGENT_(?:SPAWN|NOT_FOUND)|not found in PATH/i;

/** acpx's own exit code for a run whose every permission request was refused. */
const PERMISSION_DENIED_EXIT = 5;

/** Why acpx failed: its own error line, or the last thing it said. */
const failureLine = (stderr: string): string => {
  const lines = stderr
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '');
  return lines.findLast(line => line.startsWith('[acpx] error:')) ?? lines.at(-1) ?? '';
};

/** Shorter strings in a login file are its settings, such as `chatgpt`, and not worth hiding. */
const MIN_SECRET_LENGTH = 16;

/** Every long string in a credential, so an error that quotes one can be cut out of our output. */
const secretStrings = (credential: string): string[] => {
  const strings: string[] = [credential.trim()];
  const collect = (value: unknown): void => {
    if (typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) strings.push(value);
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
  };
  Option.map(Schema.decodeOption(SessionFileSchema)(credential), collect);
  return strings.filter(text => text !== '');
};

/**
 * Has GitHub blank the credential out of the job's log. It knows only the secrets stored with it, and
 * this one was decrypted here. A mask holds one line, so a text of several needs one for each.
 */
const maskInJobLog = Effect.fn('agent.maskInJobLog')(function* (credential: string) {
  if (!(yield* isGitHubActions)) return;
  const lines = secretStrings(credential)
    .flatMap(text => text.split(/\r?\n|\r/))
    .map(line => line.trim())
    .filter(line => line.length >= MIN_SECRET_LENGTH);
  yield* Effect.forEach(
    new Set(lines),
    // The runner reads `%` in a command as the start of an escape.
    line => Console.log(`::add-mask::${line.replaceAll('%', '%25')}`),
    { discard: true },
  );
});

/**
 * The repository's credential, fetched from codetinder.dev and decrypted with the job's private key.
 * The key's public half comes from it too, never from the checkout, which is the pull request's.
 */
const loadAgentAuth = Effect.fn('agent.loadAgentAuth')(function* () {
  const privateKey = yield* readPrivateKey();
  const store = yield* AgentAuthStore;
  const { agent, epoch, generation, ciphertext } = yield* store.get().pipe(
    Effect.mapError(({ reason, message }) =>
      reason === 'NotFound'
        ? missingCredential(
            `No coding agent is connected for this repository. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to connect one.`,
          )
        : new AgentFailedError({
            reason: 'Failed',
            message: `couldn't fetch the encrypted credential: ${message}`,
          }),
    ),
  );
  const payload = yield* decryptAgentAuth({
    privateKey: Redacted.value(privateKey),
    agent,
    epoch,
    generation,
    ciphertext,
  }).pipe(
    Effect.mapError(({ reason, message }) =>
      missingCredential(
        reason === 'DecryptFailed'
          ? `${REPO_PRIVATE_KEY_SECRET_NAME} doesn't match the stored credential. Merge any open key-rotation PR and run \`${WIZARD_CONNECT_AGENT_COMMAND}\`, or run \`${WIZARD_COMMAND}\` and choose "Rotate encryption key" if the private key was lost.`
          : `Couldn't decrypt the stored credential: ${message}. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to reconnect your agent.`,
      ),
    ),
  );
  yield* maskInJobLog(payload.secret);
  return {
    agent,
    mode: payload.mode,
    epoch,
    privateKey,
    generation,
    credential: yield* toCredential(payload),
    isEpochStale: false,
    pendingRotation: undefined,
  } satisfies ActiveAgentAuth;
});

const explainFailure = ({
  activeAuth: { agent, credential, privateKey },
  renewedCredential,
  exitCode,
  stderr,
}: {
  readonly activeAuth: ActiveAgentAuth;
  /** What the run may have traded the credential for. */
  readonly renewedCredential: Credential;
  readonly exitCode: number;
  readonly stderr: string;
}): AgentFailedError => {
  const { label } = AGENT_PROVIDERS[agent];
  if (SESSION_EXPIRED.test(stderr)) {
    if (credential._tag === 'AuthFile') {
      return new AgentFailedError({
        reason: 'SessionSuperseded',
        message: `Your agent login expired or was replaced by another run. Retry the run, or run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to reconnect.`,
      });
    }
    return missingCredential(
      `${label} rejected the saved credential. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to reconnect.`,
    );
  }
  if (agent === 'agy' && COMMAND_MISSING.test(stderr)) {
    return new AgentFailedError({
      reason: 'NotInstalled',
      message: `The Antigravity CLI (\`agy\`) isn't installed on this runner. Run \`${WIZARD_COMMAND}\` and choose "Update workflow and setup files", or install it with \`curl -fsSL https://antigravity.google/cli/install.sh | bash\`.`,
    });
  }
  const line = [
    ...secretStrings(Redacted.value(credential.value)),
    ...secretStrings(Redacted.value(renewedCredential.value)),
    Redacted.value(privateKey),
    // The key without its version, as a decoder would quote it.
    Redacted.value(privateKey).slice(`${REPO_KEY_VERSION}.`.length),
  ].reduce((text, secret) => text.replaceAll(secret, '***'), failureLine(stderr));
  return new AgentFailedError({
    reason: 'Failed',
    message: `the agent stopped with exit code ${exitCode}${line === '' ? '' : `: ${oneLine(line).slice(0, 300)}`}`,
  });
};

/** What becomes of a renewed login that codetinder.dev didn't take. */
const UNSAVED_ROTATIONS = {
  EpochMismatch: {
    isEpochStale: true,
    pendingRotation: undefined,
    warning: `Warning: \`${WIZARD_COMMAND}\` replaced the credential while this run was active. The new one stays as it is, and this run finishes on its own login.`,
  },
  GenerationMismatch: {
    pendingRotation: undefined,
    warning: `Warning: another run already renewed the agent's login, so this run's own wasn't saved. If the next run can't sign in, re-run \`${WIZARD_COMMAND}\`.`,
  },
} as const;

/**
 * Runs each prompt as a one-shot `acpx` session in a home made for it and deleted after. An agent on
 * a rotating login may trade its refresh token for a new one mid-run, which voids the old: the new
 * one is kept for the run's next prompt, and saved encrypted on codetinder.dev for the next run.
 */
const makeAcpxAgentDriver = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const store = yield* AgentAuthStore;
  const npmCache = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-npm-' })
    .pipe(Effect.orDie);
  const activeAuthRef = yield* Ref.make(Option.none<ActiveAgentAuth>());

  const writePrivateFile = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(file, text, { mode: 0o600 });
    // `mode` only applies to a file this creates.
    yield* fs.chmod(file, 0o600);
  }, Effect.orDie);

  const getActiveAuth = Effect.fnUntraced(
    function* () {
      const cached = yield* Ref.get(activeAuthRef);
      if (Option.isSome(cached)) return cached.value;
      const loaded = yield* loadAgentAuth();
      yield* Ref.set(activeAuthRef, Option.some(loaded));
      return loaded;
    },
    Effect.provideService(AgentAuthStore, store),
  );

  const sealRotation = Effect.fnUntraced(function* (
    { agent, mode, epoch, privateKey }: ActiveAgentAuth,
    expectedGeneration: number,
    secret: string,
  ) {
    const ciphertext = yield* encryptAgentAuth({
      publicKey: yield* deriveRepoPublicKey(Redacted.value(privateKey)),
      agent,
      epoch,
      generation: expectedGeneration + 1,
      payload: { v: 1, agent, mode, secret },
    });
    return { agent, epoch, expectedGeneration, ciphertext } satisfies CiRotateAgentAuthPayload;
  });

  const reportTransientRotationFailure = (
    state: ActiveAgentAuth,
    error: unknown,
    pendingRotation: PendingRotation | undefined,
  ) =>
    Effect.as(
      Console.log(
        `Warning: couldn't save the agent's renewed login (${oneLine(messageOf(error))}). This run keeps it, and tries again after its next prompt; if it has none, re-run \`${WIZARD_COMMAND}\`.`,
      ),
      { ...state, pendingRotation },
    );

  const putRotation = Effect.fnUntraced(function* (
    state: ActiveAgentAuth,
    secret: string,
    payload: CiRotateAgentAuthPayload,
    priorPending: PendingRotation | undefined,
  ): Effect.fn.Return<ActiveAgentAuth> {
    const attemptPending: PendingRotation = { secret: Redacted.make(secret), payload };
    return yield* store.rotate(payload).pipe(
      Effect.matchCauseEffect({
        onSuccess: saved =>
          Console.log('The agent renewed its login; saved the encrypted credential.').pipe(
            Effect.as({ ...state, generation: saved.generation, pendingRotation: undefined }),
          ),
        // A defect too: the agent's answer is already in, and must not be lost with the login.
        onFailure: cause => {
          const error = Cause.squash(cause);
          const reason = Predicate.hasProperty(error, 'reason') ? error.reason : undefined;
          if (reason === 'EpochMismatch') {
            const { warning, ...outcome } = UNSAVED_ROTATIONS.EpochMismatch;
            return Effect.as(Console.log(warning), { ...state, ...outcome });
          }
          if (reason === 'GenerationMismatch') {
            if (priorPending !== undefined) {
              return reconcileOwnRotation(state, secret, priorPending);
            }
            const { warning, ...outcome } = UNSAVED_ROTATIONS.GenerationMismatch;
            return Effect.as(Console.log(warning), { ...state, ...outcome });
          }
          return reportTransientRotationFailure(state, error, attemptPending);
        },
      }),
    );
  });

  /**
   * When a prior PUT may have committed without an ack before the agent renewed again, confirm the
   * stored ciphertext is our exact unacknowledged payload before advancing to the next generation.
   */
  const reconcileOwnRotation = Effect.fnUntraced(function* (
    state: ActiveAgentAuth,
    secret: string,
    priorPending: PendingRotation,
  ): Effect.fn.Return<ActiveAgentAuth> {
    const stored = yield* store.get().pipe(
      Effect.matchCauseEffect({
        onSuccess: value => Effect.succeed(Option.some(value)),
        onFailure: cause =>
          reportTransientRotationFailure(state, Cause.squash(cause), priorPending).pipe(
            Effect.as(Option.none<CiAgentAuthSuccess>()),
          ),
      }),
    );
    if (Option.isNone(stored)) return { ...state, pendingRotation: priorPending };
    if (stored.value.epoch !== state.epoch) {
      const { warning, ...outcome } = UNSAVED_ROTATIONS.EpochMismatch;
      return yield* Effect.as(Console.log(warning), { ...state, ...outcome });
    }
    if (
      stored.value.agent !== state.agent ||
      stored.value.ciphertext !== priorPending.payload.ciphertext
    ) {
      const { warning, ...outcome } = UNSAVED_ROTATIONS.GenerationMismatch;
      return yield* Effect.as(Console.log(warning), { ...state, ...outcome });
    }
    const advancedState: ActiveAgentAuth = { ...state, generation: stored.value.generation };
    return yield* sealRotation(advancedState, stored.value.generation, secret).pipe(
      Effect.matchCauseEffect({
        onSuccess: nextPayload => putRotation(advancedState, secret, nextPayload, undefined),
        onFailure: cause =>
          reportTransientRotationFailure(advancedState, Cause.squash(cause), undefined),
      }),
    );
  });

  /** The renewed login's next version on codetinder.dev, or why it isn't there. It never fails. */
  const saveRotation = Effect.fnUntraced(function* (
    renewed: ActiveAgentAuth,
    secret: string,
  ): Effect.fn.Return<ActiveAgentAuth> {
    const priorPending = renewed.pendingRotation;
    if (priorPending !== undefined && Redacted.value(priorPending.secret) === secret) {
      return yield* putRotation(renewed, secret, priorPending.payload, undefined);
    }
    return yield* sealRotation(renewed, renewed.generation, secret).pipe(
      Effect.matchCauseEffect({
        onSuccess: payload => putRotation(renewed, secret, payload, priorPending),
        onFailure: cause =>
          reportTransientRotationFailure(renewed, Cause.squash(cause), priorPending),
      }),
    );
  });

  const captureRotation = Effect.fnUntraced(function* (home: string, activeAuth: ActiveAgentAuth) {
    const { credential, isEpochStale, pendingRotation } = activeAuth;
    if (credential._tag === 'Variable') return;
    const current = yield* fs.readFileString(path.join(home, credential.file)).pipe(Effect.option);
    if (Option.isNone(current)) return;
    const isRenewed = current.value !== Redacted.value(credential.value);
    if (!isRenewed && pendingRotation === undefined) return;
    // A file cut off as the agent was stopped must not replace a login that may still work.
    if (Option.isNone(Schema.decodeOption(SessionFileSchema)(current.value))) return;
    if (isRenewed) yield* maskInJobLog(current.value);
    const renewed = {
      ...activeAuth,
      credential: { ...credential, value: Redacted.make(current.value) },
    };
    const settled = isEpochStale ? renewed : yield* saveRotation(renewed, current.value);
    yield* Ref.set(activeAuthRef, Option.some(settled));
  });

  const runPrompt = Effect.fn('AgentDriver.runPrompt')(function* (prompt: AgentPrompt) {
    const { mode, timeout } = prompt;
    const activeAuth = yield* getActiveAuth();
    const { agent, credential } = activeAuth;

    const home = yield* fs
      .makeTempDirectoryScoped({ prefix: 'codetinder-agent-' })
      .pipe(Effect.flatMap(fs.realPath), Effect.orDie);
    yield* Effect.forEach(
      ['tmp', '.config', '.codex', '.grok', '.gemini', 'launch'],
      name => fs.makeDirectory(path.join(home, name), { mode: 0o700 }),
      { discard: true },
    ).pipe(Effect.orDie);
    if (credential._tag === 'AuthFile') {
      yield* writePrivateFile(path.join(home, credential.file), Redacted.value(credential.value));
    }

    yield* Effect.forEach(
      Object.entries(AGENT_LAUNCHES[agent].homeFiles(mode, credential)),
      ([file, text]) => writePrivateFile(path.join(home, file), text),
      { discard: true },
    );

    const { exitCode, stdout, stderr } = yield* runCaptured({
      command: 'npx',
      args: agentArgs({ ...prompt, agent, npmCache }),
      // Not the pull request's directory, whose npm configuration could name another registry.
      cwd: path.join(home, 'launch'),
      env: yield* agentEnv({ home, agent, credential }),
      stdin: prompt.prompt,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.orDie,
      // acpx ends at the timeout by itself; this is for one that doesn't.
      Effect.timeoutOrElse({
        duration: Duration.sum(timeout, Duration.minutes(1)),
        orElse: () => Effect.succeed({ exitCode: TIMED_OUT_EXIT, stdout: '', stderr: '' }),
      }),
      Effect.ensuring(captureRotation(home, activeAuth)),
    );

    if (exitCode === TIMED_OUT_EXIT) {
      return yield* new AgentFailedError({
        reason: 'TimedOut',
        message: `the agent didn't finish within ${Duration.format(timeout)}`,
      });
    }
    const { credential: renewedCredential } = Option.getOrElse(
      yield* Ref.get(activeAuthRef),
      () => activeAuth,
    );
    const providerError = PROVIDER_ERROR.exec(stdout)?.[0];
    if (providerError !== undefined) {
      return yield* explainFailure({
        activeAuth,
        renewedCredential,
        exitCode,
        stderr: providerError,
      });
    }
    const hasAnswered = stdout.trim() !== '';
    // A refused request, such as one to run a command, doesn't spoil the answer given after it.
    if (hasAnswered && (exitCode === 0 || exitCode === PERMISSION_DENIED_EXIT)) return stdout;
    if (exitCode === 0) {
      return yield* new AgentFailedError({
        reason: 'Failed',
        message: 'the agent ended without an answer',
      });
    }
    return yield* explainFailure({ activeAuth, renewedCredential, exitCode, stderr });
  }, Effect.scoped);

  return AgentDriver.of({
    activeAgent: Effect.fn('AgentDriver.activeAgent')(function* () {
      const { agent } = yield* getActiveAuth();
      return agent;
    }),
    runPrompt: prompt =>
      runPrompt(prompt).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  });
});

/** acpx's own exit code for a prompt past its `--timeout`. */
const TIMED_OUT_EXIT = 3;

export const AcpxAgentDriver = Layer.effect(AgentDriver, makeAcpxAgentDriver);
