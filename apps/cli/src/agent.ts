import { AGENT_PROVIDERS, type AgentName, oneLine } from '@codetinder/core';
import * as Config from 'effect/Config';
import * as Console from 'effect/Console';
import * as Context from 'effect/Context';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Redacted from 'effect/Redacted';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import { type ChildEnv, inheritEnv, runCaptured } from './shell';

/** `read-only` may read the copy it runs in; `edit` may also change files in it. Never a shell. */
export type AgentMode = 'read-only' | 'edit';

export type AgentPrompt = {
  /** A workspace of `makeAgentWorkspace`: the agent loads whatever configuration it finds there. */
  readonly cwd: string;
  readonly prompt: string;
  readonly mode: AgentMode;
  readonly agent: AgentName;
  readonly timeout: Duration.Duration;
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

/** Sends a coding agent one prompt and returns the text it answers with. */
export class AgentDriver extends Context.Service<
  AgentDriver,
  { readonly runPrompt: (prompt: AgentPrompt) => Effect.Effect<string, AgentFailedError> }
>()('@codetinder/cli/AgentDriver') {}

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
    packages: [ACPX, '@xai-official/grok@1.0.100'],
    agentArgs: [AGENT_PROVIDERS.grok.acpxAgent],
    permissionArgs: EDITS_THROUGH_ACPX,
    modes: undefined,
    homeFiles: mode => ({ '.grok/config.toml': grokConfig(mode) }),
    apiKeyAliases: [],
    runtimeEnv: {},
  },
  agy: {
    // Antigravity's CLI isn't on npm: the workflow installs it into runner.temp when agy is used.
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
  npmCache,
}: Omit<AgentPrompt, 'prompt'> & { readonly npmCache: string }): string[] => {
  const { packages, permissionArgs, agentArgs: agentName, modes } = AGENT_LAUNCHES[agent];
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
    ...agentName,
    'exec',
    ...(modes === undefined ? [] : [`--config-option=mode=${modes[mode]}`]),
    '--file=-',
  ];
};

/** The run's one credential: a secret in the environment, or a login restored as a file. */
type Credential =
  | {
      readonly _tag: 'Variable';
      /** The repository secret it came from. */
      readonly secretName: string;
      /** The variable the agent reads it from. */
      readonly envName: string;
      readonly value: Redacted.Redacted<string>;
    }
  | { readonly _tag: 'AuthFile'; readonly file: string; readonly value: Redacted.Redacted<string> };

const readSecret = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Effect.orDie,
    Effect.map(Option.filter(secret => Redacted.value(secret).trim() !== '')),
  );

/** The agent's subscription if the job has it, else its API key. */
const readCredential = Effect.fn('agent.readCredential')(function* (agent: AgentName) {
  const {
    label,
    secretName,
    secretEnvName,
    apiKeySecretName,
    apiKeyEnvName,
    localAuthRelativePath,
  } = AGENT_PROVIDERS[agent];
  const subscription = yield* readSecret(secretName);
  if (Option.isSome(subscription)) {
    if (localAuthRelativePath !== undefined) {
      return {
        _tag: 'AuthFile',
        file: localAuthRelativePath,
        value: subscription.value,
      } satisfies Credential;
    }
    if (secretEnvName === undefined) return yield* Effect.die(`${agent} has no variable to read`);
    return {
      _tag: 'Variable',
      secretName,
      envName: secretEnvName,
      value: subscription.value,
    } satisfies Credential;
  }
  const apiKey = yield* readSecret(apiKeySecretName);
  if (Option.isSome(apiKey)) {
    return {
      _tag: 'Variable',
      secretName: apiKeySecretName,
      envName: apiKeyEnvName,
      value: apiKey.value,
    } satisfies Credential;
  }
  return yield* new AgentFailedError({
    reason: 'MissingCredential',
    message: `no credential for ${label}: set the repository secret ${secretName} or ${apiKeySecretName}, which \`npx codetinder auth\` does for you`,
  });
});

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
      ? [
          credential.envName,
          ...(credential.secretName === AGENT_PROVIDERS[agent].apiKeySecretName
            ? AGENT_LAUNCHES[agent].apiKeyAliases
            : []),
        ]
      : [];
  return {
    ...(yield* inheritEnv(['PATH', 'LANG', 'LC_ALL'])),
    HOME: home,
    TMPDIR: path.join(home, 'tmp'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CODEX_HOME: path.join(home, '.codex'),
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

/** An agent's login file: some JSON object, whose fields are the vendor's own. */
export const SessionFileSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/** Every long string in a credential, so an error that quotes one can be cut out of our output. */
const secretStrings = (credential: string): string[] => {
  const strings: string[] = [credential.trim()];
  const collect = (value: unknown): void => {
    if (typeof value === 'string' && value.length >= 16) strings.push(value);
    if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
  };
  Option.map(Schema.decodeOption(SessionFileSchema)(credential), collect);
  return strings.filter(text => text !== '');
};

const explainFailure = ({
  agent,
  credential,
  exitCode,
  stderr,
}: {
  readonly agent: AgentName;
  readonly credential: Credential;
  readonly exitCode: number;
  readonly stderr: string;
}): AgentFailedError => {
  const { label, secretName, isRotating } = AGENT_PROVIDERS[agent];
  if (SESSION_EXPIRED.test(stderr)) {
    if (isRotating && credential._tag === 'AuthFile') {
      return new AgentFailedError({
        reason: 'SessionSuperseded',
        message: `Your rotating agent session (${secretName}) was superseded by another run or local login — start a new run or re-run \`npx codetinder auth\``,
      });
    }
    const refusedSecretName = credential._tag === 'Variable' ? credential.secretName : secretName;
    return new AgentFailedError({
      reason: 'MissingCredential',
      message: `${label} refused the repository secret ${refusedSecretName} — renew it with \`npx codetinder auth\``,
    });
  }
  if (agent === 'agy' && COMMAND_MISSING.test(stderr)) {
    return new AgentFailedError({
      reason: 'NotInstalled',
      message:
        "the Antigravity CLI (`agy`) isn't installed on this runner — set the repository variable `CODETINDER_AGENT=agy` so the workflow installs it, or install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`",
    });
  }
  const line = secretStrings(Redacted.value(credential.value)).reduce(
    (text, secret) => text.replaceAll(secret, '***'),
    failureLine(stderr),
  );
  return new AgentFailedError({
    reason: 'Failed',
    message: `the agent stopped with exit code ${exitCode}${line === '' ? '' : `: ${oneLine(line).slice(0, 300)}`}`,
  });
};

/**
 * Runs each prompt as a one-shot `acpx` session in a home made for it and deleted after. An agent on
 * a rotating login may trade its refresh token for a new one mid-run, which voids the old: the new
 * one is kept for the run's next prompt, and written to `CODETINDER_ROTATED_AUTH_OUT` for the
 * workflow's last step to store.
 */
const makeAcpxAgentDriver = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const rotatedAuthOut = yield* Config.NonEmptyString('CODETINDER_ROTATED_AUTH_OUT').pipe(
    Config.option,
    Effect.orDie,
  );
  const npmCache = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-npm-' })
    .pipe(Effect.orDie);
  const rotated = yield* Ref.make(Option.none<Redacted.Redacted<string>>());

  const writePrivateFile = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(file, text, { mode: 0o600 });
    // `mode` only applies to a file this creates.
    yield* fs.chmod(file, 0o600);
  }, Effect.orDie);

  const captureRotation = Effect.fnUntraced(function* (home: string, credential: Credential) {
    if (credential._tag === 'Variable') return;
    const current = yield* fs.readFileString(path.join(home, credential.file)).pipe(Effect.option);
    if (Option.isNone(current) || current.value === Redacted.value(credential.value)) return;
    // A file cut off as the agent was stopped must not replace a login that may still work.
    if (Option.isNone(Schema.decodeOption(SessionFileSchema)(current.value))) return;
    yield* Ref.set(rotated, Option.some(Redacted.make(current.value)));
    if (Option.isNone(rotatedAuthOut)) return;
    yield* writePrivateFile(rotatedAuthOut.value, current.value);
    yield* Console.log('The agent renewed its login; the workflow stores the new one at the end.');
  });

  const runPrompt = Effect.fn('AgentDriver.runPrompt')(function* (prompt: AgentPrompt) {
    const { agent, mode, timeout } = prompt;
    const stored = yield* readCredential(agent);
    const credential: Credential =
      stored._tag === 'AuthFile'
        ? { ...stored, value: Option.getOrElse(yield* Ref.get(rotated), () => stored.value) }
        : stored;

    const home = yield* fs
      .makeTempDirectoryScoped({ prefix: 'codetinder-agent-' })
      .pipe(Effect.flatMap(fs.realPath), Effect.orDie);
    yield* Effect.forEach(
      ['tmp', '.config', '.codex', '.gemini', 'launch'],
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
      args: agentArgs({ ...prompt, npmCache }),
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
      Effect.ensuring(captureRotation(home, credential)),
    );

    if (exitCode === TIMED_OUT_EXIT) {
      return yield* new AgentFailedError({
        reason: 'TimedOut',
        message: `the agent didn't finish within ${Duration.format(timeout)}`,
      });
    }
    const providerError = PROVIDER_ERROR.exec(stdout)?.[0];
    if (providerError !== undefined) {
      return yield* explainFailure({ agent, credential, exitCode, stderr: providerError });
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
    return yield* explainFailure({ agent, credential, exitCode, stderr });
  }, Effect.scoped);

  return AgentDriver.of({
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
