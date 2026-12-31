import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import {
  cleanVendorToolEnv,
  encryptAgentAuth,
  findProgram,
  generateAgentAuthEpoch,
  prepareSpawnCommand,
  userError,
} from '@codetinder/cli-core';
import {
  AGENT_NAMES,
  AGENT_PROVIDERS,
  type AgentAuthMode,
  type AgentName,
  REPO_PRIVATE_KEY_SECRET_NAME,
  type RepoPublicKey,
  SessionFileSchema,
} from '@codetinder/core';
import * as Config from 'effect/Config';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Redacted from 'effect/Redacted';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { CliAuthClient, requestApproval } from './approval';
import {
  type CommandSpec,
  chooseMissingCliSetup,
  type InstallStep,
  installClaudeCode,
  prepareTemporaryLogin,
  type RotatingAgent,
  VENDOR_LOGINS,
} from './vendor-cli';

const MODE_NAMES: Readonly<Record<AgentAuthMode, string>> = {
  subscription: 'subscription',
  'api-key': 'API key',
};

/** The repository an agent is connected to, and the key its credential is encrypted with. */
export type AgentDestination = {
  readonly repo: string;
  readonly publicKey: RepoPublicKey;
  /** Where the key is from, for the developer to judge it by. */
  readonly publicKeySource: string;
};

type AuthPlan = AgentDestination & {
  readonly agent: AgentName;
  readonly mode: AgentAuthMode;
  /** Where the encrypted credential goes. */
  readonly origin: string;
};

/** The run in full, for the developer to approve: the names, never a value. */
const describePlan = ({
  repo,
  agent,
  mode,
  origin,
  publicKey,
  publicKeySource,
}: AuthPlan): string => `
Repository:  ${repo}
Agent:       ${AGENT_PROVIDERS[agent].label}, by ${MODE_NAMES[mode]}
Public key:  ${publicKey} (${publicKeySource})

Your credential is encrypted on this computer with the repository's public key. Only the ciphertext is uploaded to ${origin}, and it is stored once you approve it in your browser.

${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets stays unchanged.
`;

type ClaudeSetup =
  | { readonly kind: 'installed'; readonly path: string }
  | { readonly kind: 'from-environment' }
  | { readonly kind: 'install-claude' }
  | { readonly kind: 'paste-token' };

type RotatingSetup =
  | { readonly kind: 'installed'; readonly path: string }
  | { readonly kind: 'temporary' };

type SignIn =
  | { readonly mode: 'api-key'; readonly agent: AgentName }
  | { readonly mode: 'subscription'; readonly agent: 'claude'; readonly setup: ClaudeSetup }
  | { readonly mode: 'subscription'; readonly agent: RotatingAgent; readonly setup: RotatingSetup };

/** Runs a vendor's own login in this terminal, with `env` over ours. */
const runLogin = Effect.fn('auth.runLogin')(function* (
  agent: AgentName,
  {
    program = VENDOR_LOGINS[agent],
    args: extraArgs = [],
    env = {},
    cwd = tmpdir(),
  }: {
    readonly program?: CommandSpec;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { loginCommand } = VENDOR_LOGINS[agent];
  const spawn = prepareSpawnCommand({
    command: program.command,
    args: [...program.args, ...extraArgs],
    ...(program.resolvedPath !== undefined && { resolvedPath: program.resolvedPath }),
  });
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(spawn.command, spawn.args, {
        cwd,
        env: yield* cleanVendorToolEnv(env),
        extendEnv: true,
        shell: spawn.shell,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        // It reads the keyboard, which only the terminal's own process group may.
        detached: false,
      }),
    )
    .pipe(Effect.mapError(() => userError(`Couldn't start \`${loginCommand}\`.`)));
  if (Number(exitCode) !== 0) return yield* userError(`\`${loginCommand}\` didn't finish.`);
});

/**
 * What points a vendor's login at a home under `root`, as `localAuthRelativePath` lays it out. `HOME`
 * stays the developer's own: the browser the login opens, and other helpers, need it.
 */
const isolateLogin = Effect.fn('auth.isolateLogin')(function* (agent: AgentName, root: string) {
  const path = yield* Path.Path;
  const grokHome = path.join(root, '.grok');
  const geminiHome = path.join(root, '.gemini');
  const isolations: Readonly<
    Record<
      AgentName,
      { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> }
    >
  > = {
    claude: { args: [], env: {} },
    codex: { args: [], env: { CODEX_HOME: path.join(root, '.codex') } },
    grok: {
      // Or it would talk to the Grok that may be running here already.
      args: ['--leader-socket', path.join(grokHome, 'leader.sock')],
      env: { GROK_HOME: grokHome, GROK_AUTH_PATH: path.join(grokHome, 'auth.json') },
    },
    agy: {
      // `agy` writes to `~/.gemini` whatever GEMINI_HOME says: only the flag moves its login.
      args: [`--gemini-dir=${geminiHome}`],
      env: {
        GEMINI_HOME: geminiHome,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      },
    },
  };
  return isolations[agent];
});

/**
 * A login made for GitHub Actions and held by nothing else: the vendor's own, in a home that is
 * deleted with the scope. A renewed login voids the one before it, so one shared with this computer
 * would sign one of the two out. Without the CLI installed, a temporary copy of it runs from that
 * home too. None when the developer would rather not start it.
 */
const freshSession = Effect.fn('auth.freshSession')(function* (
  agent: RotatingAgent,
  setup: RotatingSetup,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { localAuthRelativePath, shortName } = AGENT_PROVIDERS[agent];
  const { loginCommand } = VENDOR_LOGINS[agent];
  const signInBanner = `\nSign in to ${shortName} in your browser for GitHub Actions. Your local login stays untouched.\n`;
  // A temporary copy was chosen just before Connect was confirmed: asking again adds nothing.
  if (setup.kind === 'installed') {
    yield* Console.log(signInBanner);
    const isStarted = yield* Prompt.Confirm({
      message: `Start \`${loginCommand}\` now?`,
      initial: true,
    });
    if (!isStarted) return Option.none<Redacted.Redacted<string>>();
  }

  // Retry cleanup briefly and ignore final errors so a lingering Windows file handle cannot fail an already-read login.
  const root = yield* Effect.acquireRelease(
    fs.makeTempDirectory({ prefix: 'codetinder-login-' }).pipe(Effect.orDie),
    directory =>
      fs
        .remove(directory, { recursive: true, force: true })
        .pipe(Effect.retry({ schedule: Schedule.spaced('150 millis'), times: 3 }), Effect.ignore()),
  );
  yield* fs.chmod(root, 0o700).pipe(Effect.orDie);
  yield* Effect.forEach(
    ['.codex', '.grok', '.gemini'],
    name => fs.makeDirectory(path.join(root, name), { mode: 0o700 }),
    { discard: true },
  ).pipe(Effect.orDie);
  if (agent === 'codex') {
    // Force file-backed credentials so Codex writes $CODEX_HOME/auth.json instead of the OS keychain.
    yield* fs
      .writeFileString(
        path.join(root, '.codex', 'config.toml'),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      )
      .pipe(Effect.orDie);
  }
  const launch: InstallStep =
    setup.kind === 'installed'
      ? { ...VENDOR_LOGINS[agent], resolvedPath: setup.path, extraEnv: {} }
      : yield* prepareTemporaryLogin(agent, root);
  if (setup.kind !== 'installed') yield* Console.log(signInBanner);
  const isolation = yield* isolateLogin(agent, root);
  yield* runLogin(agent, {
    program: launch,
    args: isolation.args,
    env: { ...isolation.env, ...launch.extraEnv },
    cwd: root,
  });

  const text = yield* fs
    .readFileString(path.join(root, localAuthRelativePath))
    .pipe(
      Effect.mapError(() =>
        userError(
          `\`${loginCommand}\` finished without writing its login file. Run this again and sign in with an API key instead.`,
        ),
      ),
    );
  yield* Schema.decodeEffect(SessionFileSchema)(text).pipe(
    Effect.mapError(() =>
      userError(`\`${loginCommand}\` wrote a login file CodeTinder doesn't know.`),
    ),
  );
  return Option.some(Redacted.make(text));
}, Effect.scoped);

const notEmpty = (text: string) =>
  text.trim() === ''
    ? Effect.fail('Paste the value, or press Ctrl+C to stop')
    : Effect.succeed(text.trim());

/** The environment variable of a secret's name, when it holds more than space. */
const readFromEnvironment = (name: string) =>
  Config.Redacted(name).pipe(
    Config.option,
    Effect.orDie,
    Effect.map(
      Option.flatMap(secret => {
        const text = Redacted.value(secret).trim();
        return text === '' ? Option.none() : Option.some(Redacted.make(text));
      }),
    ),
  );

/** A secret's value from the environment variable of its name, else as `ask` gets it. */
const readValue = Effect.fn('auth.readValue')(function* <E, R>(
  name: string,
  ask: Effect.Effect<Redacted.Redacted<string>, E, R>,
) {
  const fromEnv = yield* readFromEnvironment(name);
  if (Option.isNone(fromEnv)) return yield* ask;
  yield* Console.log(`Using ${name} from your environment.`);
  return fromEnv.value;
});

const CLAUDE_TOKEN_START = /(?:^|[\s='"])(sk-ant-oat\d+-[A-Za-z0-9_-]+)/;
const CLAUDE_TOKEN_CONTINUATION = /^[A-Za-z0-9_-]+$/;
// Real Claude OAuth tokens are ~108 chars; rejecting short fragments avoids uploading truncated lines.
const MIN_CLAUDE_TOKEN_LENGTH = 80;
const CLEAR_LINE = `${String.fromCodePoint(0x1b)}[2K`;

const dropErasedPrefixes = (raw: string): string =>
  raw
    .split('\n')
    .map(line => {
      const last = line.lastIndexOf(CLEAR_LINE);
      return last === -1 ? line : line.slice(last + CLEAR_LINE.length);
    })
    .join('\n');

const collectCandidatesFromLine = (
  lines: readonly string[],
  startIndex: number,
  tokens: Set<string>,
): number => {
  const line = lines[startIndex] ?? '';
  // A standalone `\r` inside a line is a terminal overwrite, never a soft line wrap.
  const segments = line.split('\r');
  if (segments.length > 1) {
    for (const segment of segments) {
      const match = CLAUDE_TOKEN_START.exec(segment);
      const piece = match?.[1];
      const after = match === null ? '' : segment.slice(match.index + match[0].length);
      if (
        piece !== undefined &&
        !after.startsWith('...') &&
        !after.startsWith('…') &&
        piece.length >= MIN_CLAUDE_TOKEN_LENGTH
      ) {
        tokens.add(piece);
      }
    }
    return startIndex;
  }
  const match = CLAUDE_TOKEN_START.exec(line);
  const startToken = match?.[1];
  if (match === null || startToken === undefined) return startIndex;
  const openingQuote =
    match[0].startsWith('"') || match[0].startsWith("'") ? match[0][0] : undefined;
  const after = line.slice(match.index + match[0].length);
  if (after.startsWith('...') || after.startsWith('…')) return startIndex;
  let token = startToken;
  let index = startIndex;
  // ponytail: relies on `claude setup-token` leaving a blank line after its wrapped token paragraph.
  if (after.trim() === '') {
    while (index + 1 < lines.length) {
      const nextRaw = lines[index + 1] ?? '';
      if (nextRaw.includes('\r')) break;
      const next = nextRaw.trim();
      if (next.startsWith('sk-ant-')) break;
      if (openingQuote !== undefined && next.endsWith(openingQuote)) {
        const piece = next.slice(0, -1);
        if (CLAUDE_TOKEN_CONTINUATION.test(piece)) {
          token += piece;
          index += 1;
        }
        break;
      }
      if (!CLAUDE_TOKEN_CONTINUATION.test(next)) break;
      token += next;
      index += 1;
    }
  }
  if (token.length >= MIN_CLAUDE_TOKEN_LENGTH) tokens.add(token);
  return index;
};

/**
 * Extracts the OAuth token `claude setup-token` printed into a PTY transcript, stripping VT escape
 * codes and rejoining lines soft-wrapped at the terminal width. Returns none unless one unambiguous
 * token appears.
 */
export const extractClaudeToken = (raw: string): Option.Option<string> => {
  const lines = stripVTControlCharacters(dropErasedPrefixes(raw))
    .replaceAll(/\r+\n/g, '\n')
    .split('\n');
  const tokens = new Set<string>();
  for (let index = 0; index < lines.length; index += 1) {
    index = collectCandidatesFromLine(lines, index, tokens);
  }
  const [firstToken, secondToken] = tokens;
  return firstToken !== undefined && secondToken === undefined
    ? Option.some(firstToken)
    : Option.none();
};

const ptyClaudeSetupCommand = (
  transcript: string,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } | undefined => {
  // OpenBSD `script` takes `-c` and differs from FreeBSD/macOS, so let it fall back to `runLogin`.
  if (platform === 'darwin' || platform === 'freebsd') {
    return { command: 'script', args: ['-q', transcript, 'claude', 'setup-token'] };
  }
  if (platform === 'linux') {
    return { command: 'script', args: ['-q', '-e', '-c', 'claude setup-token', transcript] };
  }
  return undefined;
};

/**
 * Runs `claude setup-token` under a PTY so its interactive TUI keeps a real terminal while we
 * capture and unwrap the printed token from a scoped `0600` transcript file. `claudePath` is used
 * on Windows, where `script` is unavailable and `runLogin` spawns `claude` directly.
 */
const runClaudeSetupToken = Effect.fn('auth.runClaudeSetupToken')(function* (
  claudePath: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runPlainly = runLogin('claude', {
    program: {
      ...VENDOR_LOGINS.claude,
      ...(claudePath !== undefined && { resolvedPath: claudePath }),
    },
  }).pipe(Effect.as(Option.none<Redacted.Redacted<string>>()));
  const dir = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-claude-' })
    .pipe(Effect.orDie);
  yield* fs.chmod(dir, 0o700).pipe(Effect.orDie);
  const transcript = path.join(dir, 'transcript');
  yield* fs.writeFileString(transcript, '', { mode: 0o600 }).pipe(Effect.orDie);
  yield* fs.chmod(transcript, 0o600).pipe(Effect.orDie);

  const pty = ptyClaudeSetupCommand(transcript);
  if (pty === undefined) return yield* runPlainly;
  // ponytail: `script` restores the parent TTY on normal exit and SIGINT; an external SIGTERM can
  // leave raw mode set, and a SIGHUP skips Effect's scoped delete (file remains owner-only 0600).
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(pty.command, pty.args, {
        cwd: dir,
        // Finds a `claude` just installed in the vendor's directory, before the shell knows it.
        env: yield* cleanVendorToolEnv(),
        extendEnv: true,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false,
      }),
    )
    .pipe(Effect.option);
  if (Option.isNone(exitCode)) return yield* runPlainly;
  const raw = yield* fs.readFileString(transcript).pipe(Effect.orElseSucceed(() => ''));
  if (Number(exitCode.value) !== 0) {
    // Incompatible `script` flags (e.g. BusyBox without `-e`) or missing `claude` leave an empty
    // transcript (or only a `script:` diagnostic); fall back so `runLogin` handles it directly.
    if (raw.trim() === '' || /^script:/i.test(raw.trim())) return yield* runPlainly;
    return yield* userError("`claude setup-token` didn't finish.");
  }
  return Option.map(extractClaudeToken(raw), Redacted.make);
}, Effect.scoped);

const pasteClaudeToken = () =>
  Prompt.Password({ message: 'Paste the token (it stays hidden)', validate: notEmpty });

/** A Claude token minted by `claude setup-token`, or pasted when it can't be read from there. */
const mintClaudeToken = Effect.fn('auth.mintClaudeToken')(function* (
  claudePath: string | undefined,
) {
  const captured = yield* runClaudeSetupToken(claudePath);
  if (Option.isSome(captured)) {
    yield* Console.log('Captured the token from `claude setup-token`.');
    return captured.value;
  }
  yield* Console.log(
    "Couldn't read the token automatically from `claude setup-token`; paste it below.",
  );
  return yield* pasteClaudeToken();
});

/** A Claude token, minted and captured from `claude setup-token`, or pasted by the developer. */
const askForClaudeToken = Effect.fn('auth.askForClaudeToken')(function* (
  claudePath: string | undefined,
) {
  const shouldMint = yield* Prompt.Select({
    message: 'The Claude token for GitHub Actions',
    choices: [
      { title: 'Run `claude setup-token` now', value: true },
      { title: 'Paste one I already have', value: false },
    ],
  });
  return yield* shouldMint ? mintClaudeToken(claudePath) : pasteClaudeToken();
});

/** A Claude subscription token, as the developer chose to get it. */
const claudeToken = Effect.fn('auth.claudeToken')(function* (setup: ClaudeSetup) {
  // Each was chosen just before Connect was confirmed: asking again adds nothing.
  if (setup.kind === 'paste-token') return yield* pasteClaudeToken();
  if (setup.kind === 'install-claude') return yield* mintClaudeToken(yield* installClaudeCode());
  return yield* readValue(
    AGENT_PROVIDERS.claude.secretName,
    askForClaudeToken(setup.kind === 'installed' ? setup.path : undefined),
  );
});

/** The agent's credential, collected before anything is uploaded; none when it was declined. */
const gatherCredential = Effect.fn('auth.gatherCredential')(function* (signIn: SignIn) {
  if (signIn.mode === 'api-key') {
    const { label, apiKeySecretName } = AGENT_PROVIDERS[signIn.agent];
    return Option.some(
      yield* readValue(
        apiKeySecretName,
        Prompt.Password({
          message: `Paste the API key for ${label} (it stays hidden)`,
          validate: notEmpty,
        }),
      ),
    );
  }
  if (signIn.agent === 'claude') return Option.some(yield* claudeToken(signIn.setup));
  return yield* freshSession(signIn.agent, signIn.setup);
});

/**
 * How the agent signs in. A subscription needs the agent's CLI, so a missing one is settled here,
 * before the plan is shown: an API key chosen instead is the plan's mode.
 */
const chooseSignIn = Effect.fn('auth.chooseSignIn')(function* (agent: AgentName) {
  const mode = yield* Prompt.Select<AgentAuthMode>({
    message: 'How does it sign in?',
    choices: [
      { title: 'My subscription', value: 'subscription' },
      { title: 'An API key', value: 'api-key' },
    ],
  });
  if (mode === 'api-key') return { mode, agent } satisfies SignIn;
  if (agent === 'claude') {
    // A token set in the environment needs no `claude` to mint one.
    if (Option.isSome(yield* readFromEnvironment(AGENT_PROVIDERS.claude.secretName))) {
      return { mode, agent, setup: { kind: 'from-environment' } } satisfies SignIn;
    }
    const installed = yield* findProgram(VENDOR_LOGINS.claude.command, { includeVendorDirs: true });
    if (Option.isSome(installed)) {
      return { mode, agent, setup: { kind: 'installed', path: installed.value } } satisfies SignIn;
    }
    const choice = yield* chooseMissingCliSetup(agent);
    if (choice === 'api-key') return { mode: choice, agent } satisfies SignIn;
    if (choice === 'install-claude' || choice === 'paste-token') {
      return { mode, agent, setup: { kind: choice } } satisfies SignIn;
    }
    return yield* Effect.die(`Unexpected Claude missing-CLI choice: ${choice}`);
  }
  const installed = yield* findProgram(VENDOR_LOGINS[agent].command, { includeVendorDirs: true });
  if (Option.isSome(installed)) {
    return { mode, agent, setup: { kind: 'installed', path: installed.value } } satisfies SignIn;
  }
  const choice = yield* chooseMissingCliSetup(agent);
  if (choice === 'api-key') return { mode: choice, agent } satisfies SignIn;
  return { mode, agent, setup: { kind: 'temporary' } } satisfies SignIn;
});

/**
 * Connects a coding agent to a repository: its credential, encrypted to the repository's public key,
 * on codetinder.dev. GitHub is neither read nor changed, so it needs no `gh`.
 */
export const connectAgent = Effect.fn('auth.connectAgent')(function* (
  destination: AgentDestination,
) {
  const { repo, publicKey } = destination;
  const agent = yield* Prompt.Select<AgentName>({
    message: 'Which agent should CodeTinder run?',
    choices: AGENT_NAMES.map(name => ({ title: AGENT_PROVIDERS[name].label, value: name })),
  });
  const signIn = yield* chooseSignIn(agent);
  const { mode } = signIn;
  const { origin } = yield* CliAuthClient;
  yield* Console.log(describePlan({ ...destination, agent, mode, origin }));
  const { shortName } = AGENT_PROVIDERS[agent];
  if (!(yield* Prompt.Confirm({ message: `Connect ${shortName} to ${repo}?`, initial: true }))) {
    yield* Console.log('Nothing was set.');
    return false;
  }

  const secret = yield* gatherCredential(signIn);
  if (Option.isNone(secret)) {
    yield* Console.log('Nothing was set.');
    return false;
  }
  const epoch = yield* Effect.sync(generateAgentAuthEpoch);
  const ciphertext = yield* encryptAgentAuth({
    publicKey,
    agent,
    epoch,
    generation: 1,
    payload: { v: 1, agent, mode, secret: Redacted.value(secret.value) },
  }).pipe(
    Effect.mapError(({ message }) =>
      userError(`Nothing was set: couldn't encrypt the credential: ${message}.`),
    ),
  );
  yield* requestApproval({ repoFullName: repo, agent, mode, epoch, ciphertext });
  yield* Console.log(
    `\nApproved: encrypted ${shortName} credential saved for ${repo}. Merge your setup PR if it's still open, then open a pull request or comment \`@codetinder round\`.`,
  );
  return true;
});
