import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import {
  AGENT_AUTH_MODES,
  AGENT_NAMES,
  AGENT_PROVIDERS,
  type AgentAuthMode,
  type AgentName,
  PROJECT_CONFIG_PATH,
  parseRepoPublicKey,
  REPO_PRIVATE_KEY_SECRET_NAME,
  type RepoPublicKey,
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
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import { SessionFileSchema } from './agent';
import { encryptAgentAuth, generateAgentAuthEpoch } from './agent-auth-crypto';
import { CliAuthClient, requestApproval } from './approval';
import { decodeProjectConfig } from './checkout';
import { readRemoteConfigFile, resolveRepoTarget } from './remotes';
import { cleanToolEnv } from './shell';
import { userError } from './user-error';

export const AUTH_MODES = AGENT_AUTH_MODES;
export type AuthMode = AgentAuthMode;

export type AuthFlags = {
  readonly repo: Option.Option<string>;
  readonly agent: Option.Option<AgentName>;
  readonly mode: Option.Option<AuthMode>;
  /** The repository's key to encrypt to; this checkout's configuration has it by default. */
  readonly publicKey: Option.Option<string>;
  readonly yes: boolean;
  readonly dryRun: boolean;
};

const MODE_NAMES: Readonly<Record<AuthMode, string>> = {
  subscription: 'subscription',
  'api-key': 'API key',
};

type AuthPlan = {
  readonly repo: string;
  readonly agent: AgentName;
  readonly mode: AuthMode;
  /** Where the encrypted credential goes. */
  readonly origin: string;
  readonly publicKey: RepoPublicKey;
  readonly publicKeySource: string;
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

/**
 * The public key to encrypt to. Reads from the selected remote's fetched default branch (never
 * from a checked-out PR branch's working tree) unless `--public-key` was passed explicitly.
 */
const resolvePublicKey = Effect.fn('auth.resolvePublicKey')(function* ({
  repo,
  remoteName,
  givenPublicKey,
}: {
  readonly repo: string;
  readonly remoteName: string | undefined;
  readonly givenPublicKey: Option.Option<string>;
}) {
  if (Option.isSome(givenPublicKey)) {
    if (parseRepoPublicKey(givenPublicKey.value) === undefined) {
      return yield* userError(
        `--public-key takes the publicKey of ${PROJECT_CONFIG_PATH}, which starts with "v1.".`,
      );
    }
    return { publicKey: givenPublicKey.value.trim(), source: '--public-key' };
  }
  if (remoteName === undefined) {
    return yield* userError(
      `Current directory isn't a clone of ${repo}. Run from its clone or pass --public-key <v1...>.`,
    );
  }
  const file = yield* readRemoteConfigFile(remoteName, PROJECT_CONFIG_PATH);
  if (file._tag === 'NoRemoteRef') {
    return yield* userError(
      `Couldn't find a fetched default branch for remote "${remoteName}". Run \`git fetch ${remoteName}\` first, or pass --public-key <v1...>.`,
    );
  }
  if (file._tag === 'Missing') {
    return yield* userError(
      `${file.refLabel} has no ${PROJECT_CONFIG_PATH}. Run \`npx codetinder setup\` first, or merge its pull request and run \`git fetch ${remoteName}\`.`,
    );
  }
  const config = file._tag === 'Text' ? decodeProjectConfig(file.content) : Option.none();
  if (Option.isNone(config)) {
    return yield* userError(
      `${PROJECT_CONFIG_PATH} on ${file.refLabel} isn't valid. Fix it, then run this again, or pass --public-key <v1...>.`,
    );
  }
  const { publicKey } = config.value;
  if (publicKey === undefined) {
    return yield* userError(
      `${PROJECT_CONFIG_PATH} on ${file.refLabel} has no publicKey. Run \`npx codetinder setup --rotate-key\` (or \`npx codetinder setup\`) to create the repository's key pair and save ${REPO_PRIVATE_KEY_SECRET_NAME}, then merge its pull request and run \`git fetch ${remoteName}\`.`,
    );
  }
  return { publicKey, source: file.refLabel };
});

/** How each agent signs in, for the developer to run and for a login of CI's own. */
const LOGINS: Readonly<
  Record<
    AgentName,
    { readonly loginCommand: string; readonly command: string; readonly args: readonly string[] }
  >
> = {
  claude: { loginCommand: 'claude setup-token', command: 'claude', args: ['setup-token'] },
  codex: { loginCommand: 'codex login', command: 'codex', args: ['login'] },
  grok: { loginCommand: 'grok login', command: 'grok', args: ['login'] },
  agy: { loginCommand: 'agy acp --login', command: 'agy', args: ['acp', '--login'] },
};

/** Runs a vendor's own login in this terminal, with `env` over ours. */
const runLogin = Effect.fn('auth.runLogin')(function* (
  agent: AgentName,
  {
    args: extraArgs,
    env,
    cwd = tmpdir(),
  }: {
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly cwd?: string;
  } = { args: [], env: {} },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { loginCommand, command, args } = LOGINS[agent];
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, [...args, ...extraArgs], {
        cwd,
        env: yield* cleanToolEnv(env),
        extendEnv: true,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        // It reads the keyboard, which only the terminal's own process group may.
        detached: false,
      }),
    )
    .pipe(
      Effect.mapError(() =>
        userError(`Couldn't run \`${loginCommand}\`: is \`${command}\` installed?`),
      ),
    );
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
 * would sign one of the two out. None when the developer would rather not start it.
 */
const freshSession = Effect.fn('auth.freshSession')(function* (
  agent: AgentName,
  { canPrompt }: { readonly canPrompt: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { localAuthRelativePath, shortName } = AGENT_PROVIDERS[agent];
  if (localAuthRelativePath === undefined) return yield* Effect.die(`${agent} has no login file`);
  const { loginCommand } = LOGINS[agent];
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdinIsTerminal)) {
    return yield* userError(
      `Signing in to ${shortName} with a subscription needs an interactive terminal. In a script, use --mode api-key.`,
    );
  }
  yield* Console.log(
    `\nSign in to ${shortName} in your browser for GitHub Actions. Your local login stays untouched.\n`,
  );
  const isStarted =
    !canPrompt ||
    (yield* Prompt.Confirm({ message: `Start \`${loginCommand}\` now?`, initial: true }));
  if (!isStarted) return Option.none<Redacted.Redacted<string>>();

  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-login-' })
    .pipe(Effect.orDie);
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
  yield* runLogin(agent, { ...(yield* isolateLogin(agent, root)), cwd: root });

  const text = yield* fs
    .readFileString(path.join(root, localAuthRelativePath))
    .pipe(
      Effect.mapError(() =>
        userError(
          `\`${loginCommand}\` finished without writing its login file. Use an API key instead: --mode api-key.`,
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

/** A secret's value from the environment variable of its name, else from a hidden prompt. */
const readValue = Effect.fn('auth.readValue')(function* (name: string, message: string) {
  const fromEnv = yield* readFromEnvironment(name);
  if (Option.isSome(fromEnv)) {
    yield* Console.log(`Using ${name} from your environment.`);
    return fromEnv.value;
  }
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) return yield* Prompt.Password({ message, validate: notEmpty });
  const piped = yield* stdio.stdin.pipe(Stream.decodeText, Stream.mkString, Effect.orDie);
  if (piped.trim() === '') {
    return yield* userError(`Set ${name} in the environment, or pipe its value in.`);
  }
  return Redacted.make(piped.trim());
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
  const [only, extra] = tokens;
  return only !== undefined && extra === undefined ? Option.some(only) : Option.none();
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
 * capture and unwrap the printed token from a scoped `0600` transcript file.
 */
const runClaudeSetupToken = Effect.fn('auth.runClaudeSetupToken')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-claude-' })
    .pipe(Effect.orDie);
  yield* fs.chmod(dir, 0o700).pipe(Effect.orDie);
  const transcript = path.join(dir, 'transcript');
  yield* fs.writeFileString(transcript, '', { mode: 0o600 }).pipe(Effect.orDie);
  yield* fs.chmod(transcript, 0o600).pipe(Effect.orDie);

  const pty = ptyClaudeSetupCommand(transcript);
  if (pty === undefined) {
    yield* runLogin('claude');
    return Option.none<Redacted.Redacted<string>>();
  }
  // ponytail: `script` restores the parent TTY on normal exit and SIGINT; an external SIGTERM can
  // leave raw mode set, and a SIGHUP skips Effect's scoped delete (file remains owner-only 0600).
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(pty.command, pty.args, {
        cwd: dir,
        env: yield* cleanToolEnv(),
        extendEnv: true,
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        detached: false,
      }),
    )
    .pipe(Effect.option);
  if (Option.isNone(exitCode)) {
    yield* runLogin('claude');
    return Option.none<Redacted.Redacted<string>>();
  }
  const raw = yield* fs.readFileString(transcript).pipe(Effect.orElseSucceed(() => ''));
  if (Number(exitCode.value) !== 0) {
    // Incompatible `script` flags (e.g. BusyBox without `-e`) or missing `claude` leave an empty
    // transcript (or only a `script:` diagnostic); fall back so `runLogin` handles it directly.
    if (raw.trim() === '' || /^script:/i.test(raw.trim())) {
      yield* runLogin('claude');
      return Option.none<Redacted.Redacted<string>>();
    }
    return yield* userError("`claude setup-token` didn't finish.");
  }
  return Option.map(extractClaudeToken(raw), Redacted.make);
}, Effect.scoped);

/** The Claude token: minted and captured from `claude setup-token`, or pasted by the developer. */
const readClaudeToken = Effect.fn('auth.readClaudeToken')(function* () {
  const { secretName } = AGENT_PROVIDERS.claude;
  const stdio = yield* Stdio.Stdio;
  const hasToken = yield* Config.NonEmptyString(secretName).pipe(Effect.isSuccess);
  if (!hasToken && (yield* stdio.stdinIsTerminal)) {
    const shouldMint = yield* Prompt.Select({
      message: 'The Claude token for GitHub Actions',
      choices: [
        { title: 'Run `claude setup-token` now', value: true },
        { title: 'Paste one I already have', value: false },
      ],
    });
    if (shouldMint) {
      const captured = yield* runClaudeSetupToken();
      if (Option.isSome(captured)) {
        yield* Console.log('Captured the token from `claude setup-token`.');
        return captured.value;
      }
      yield* Console.log(
        "Couldn't read the token automatically from `claude setup-token`; paste it below.",
      );
    }
  }
  return yield* readValue(secretName, 'Paste the token (it stays hidden)');
});

const chooseAgent = (given: Option.Option<AgentName>) =>
  Option.match(given, {
    onSome: Effect.succeed,
    onNone: () =>
      Prompt.Select<AgentName>({
        message: 'Which agent should CodeTinder run?',
        choices: AGENT_NAMES.map(agent => ({ title: AGENT_PROVIDERS[agent].label, value: agent })),
      }),
  });

const chooseMode = (given: Option.Option<AuthMode>) =>
  Option.match(given, {
    onSome: Effect.succeed,
    onNone: () =>
      Prompt.Select<AuthMode>({
        message: 'How does it sign in?',
        choices: [
          { title: 'My subscription', value: 'subscription' as const },
          { title: 'An API key', value: 'api-key' as const },
        ],
      }),
  });

/** The agent's credential, collected before anything is uploaded; none when it was declined. */
const gatherCredential = Effect.fn('auth.gatherCredential')(function* (
  { agent, mode }: AuthPlan,
  { canPrompt }: { readonly canPrompt: boolean },
) {
  const { label, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
  if (mode === 'api-key') {
    return Option.some(
      yield* readValue(apiKeySecretName, `Paste the API key for ${label} (it stays hidden)`),
    );
  }
  if (isRotating) return yield* freshSession(agent, { canPrompt });
  return Option.some(yield* readClaudeToken());
});

/** Encrypts the credential to the repository's key, and has it stored once the developer approves. */
const storeEncrypted = Effect.fn('auth.storeEncrypted')(function* ({
  plan: { repo, agent, mode },
  publicKey,
  secret,
  isInteractive,
  yes,
}: {
  readonly plan: AuthPlan;
  readonly publicKey: RepoPublicKey;
  readonly secret: Redacted.Redacted<string>;
  readonly isInteractive: boolean;
  readonly yes: boolean;
}) {
  const epoch = yield* Effect.sync(generateAgentAuthEpoch);
  const ciphertext = yield* encryptAgentAuth({
    publicKey,
    agent,
    epoch,
    generation: 1,
    payload: { v: 1, agent, mode, secret: Redacted.value(secret) },
  }).pipe(
    Effect.mapError(({ message }) =>
      userError(`Nothing was set: couldn't encrypt the credential: ${message}.`),
    ),
  );
  yield* requestApproval({
    payload: { repoFullName: repo, agent, mode, epoch, ciphertext },
    isInteractive,
    yes,
  });
});

/**
 * Connects a coding agent to a repository: its credential, encrypted to the repository's public key,
 * on codetinder.dev. GitHub is neither read nor changed, so it needs no `gh`.
 */
export const auth = Effect.fn('auth.run')(
  function* ({
    repo: givenRepo,
    agent: givenAgent,
    mode: givenMode,
    publicKey: givenPublicKey,
    yes,
    dryRun,
  }: AuthFlags) {
    const stdio = yield* Stdio.Stdio;
    const isInteractive = yield* stdio.stdinIsTerminal;
    if (!isInteractive && (Option.isNone(givenAgent) || Option.isNone(givenMode))) {
      return yield* userError(
        'Without a terminal, name the agent and how it signs in: --agent and --mode.',
      );
    }
    const { repo, remoteName } = yield* resolveRepoTarget({
      repo: givenRepo,
      canAsk: isInteractive && !yes && !dryRun,
      lookupRemote: Option.isNone(givenPublicKey),
    });
    const { publicKey, source: publicKeySource } = yield* resolvePublicKey({
      repo,
      remoteName,
      givenPublicKey,
    });
    const agent = yield* chooseAgent(givenAgent);
    const mode = yield* chooseMode(givenMode);
    const { origin } = yield* CliAuthClient;
    const plan: AuthPlan = { repo, agent, mode, origin, publicKey, publicKeySource };
    yield* Console.log(describePlan(plan));

    if (dryRun) return yield* Console.log('Dry run: nothing was set.');
    if (!yes && !isInteractive) {
      return yield* Console.log('Nothing was set: without a terminal to confirm in, pass --yes.');
    }
    const { shortName } = AGENT_PROVIDERS[agent];
    const isConfirmed =
      yes || (yield* Prompt.Confirm({ message: `Connect ${shortName} to ${repo}?` }));
    if (!isConfirmed) return yield* Console.log('Nothing was set.');

    const secret = yield* gatherCredential(plan, { canPrompt: isInteractive && !yes });
    if (Option.isNone(secret)) return yield* Console.log('Nothing was set.');
    yield* storeEncrypted({ plan, publicKey, secret: secret.value, isInteractive, yes });
    yield* Console.log(`\nApproved: CodeTinder runs ${shortName} on ${repo}'s pull requests.`);
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
