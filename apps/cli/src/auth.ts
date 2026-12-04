import { stripVTControlCharacters } from 'node:util';
import {
  AGENT_AUTH_MODES,
  AGENT_NAMES,
  AGENT_PROVIDERS,
  type AgentAuthMode,
  type AgentName,
  AUTH_KEY_SECRET_NAME,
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
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import { SessionFileSchema } from './agent';
import { encryptAgentAuth, generateAgentAuthKey } from './agent-auth-crypto';
import { CliAuthBrowserOpener, CliAuthClient, requestApproval } from './approval';
import { Clipboard } from './clipboard';
import { githubRepoArg, isGhReady, runGh } from './gh';
import { resolveRepo } from './remotes';
import { userError } from './user-error';

export const AUTH_MODES = AGENT_AUTH_MODES;
export type AuthMode = AgentAuthMode;

/** Where a rotating login for CI comes from: a new one made for it, or this computer's own. */
export const SESSION_SOURCES = ['fresh', 'existing'] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

export type AuthFlags = {
  readonly repo: Option.Option<string>;
  readonly agent: Option.Option<AgentName>;
  readonly mode: Option.Option<AuthMode>;
  readonly session: Option.Option<SessionSource>;
  readonly yes: boolean;
  readonly dryRun: boolean;
};

const SecretListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const MODE_NAMES: Readonly<Record<AuthMode, string>> = {
  subscription: 'subscription',
  'api-key': 'API key',
};

/** What the run will do, named but never valued, so it can be shown whole first. */
type AuthPlan = {
  readonly repo: string;
  readonly agent: AgentName;
  readonly mode: AuthMode;
  /** Where the encrypted credential goes. */
  readonly origin: string;
  /** Whether `gh` saves the key; without it, the developer pastes it into GitHub. */
  readonly hasGh: boolean;
};

const secretArgs = ({ repo }: AuthPlan) => [
  'secret',
  'set',
  AUTH_KEY_SECRET_NAME,
  '--repo',
  githubRepoArg(repo),
];

const secretsUrl = (repo: string) => `https://github.com/${repo}/settings/secrets/actions`;

/** The run in full, for the developer to approve: the names and the command, never a value. */
const describePlan = (plan: AuthPlan): string => {
  const { repo, agent, mode, origin, hasGh } = plan;
  const key = `${AUTH_KEY_SECRET_NAME} (the decryption key, never sent to ${origin})`;
  const sections = [
    `Repository:  ${repo}\nAgent:       ${AGENT_PROVIDERS[agent].label}, by ${MODE_NAMES[mode]}`,
    `This encrypts your credential on this computer with AES-256-GCM and uploads only the ciphertext to ${origin}, stored after a 1-click approval in your browser.`,
    ...(hasGh
      ? [
          `This sets 1 GitHub Actions secret:\n  ${key}`,
          `by running this command, the secret's value piped in over stdin:\n  gh ${secretArgs(plan).join(' ')}`,
        ]
      : [
          `Then it helps you copy 1 secret into GitHub yourself (no \`gh\` needed):\n  ${key}`,
          `which you save at:\n  ${secretsUrl(repo)}`,
        ]),
  ];
  return `\n${sections.join('\n\n')}\n`;
};

/** Why the secret can't be made without this command, and where it is once it has been. */
const describeManualSetup = ({ repo, origin }: AuthPlan): string =>
  `${AUTH_KEY_SECRET_NAME} can't be made by hand: it is paired with the encrypted credential on ${origin}, so \`npx codetinder auth\` makes both. Once it has, the secret is at ${secretsUrl(repo)}`;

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
  env: Readonly<Record<string, string>> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { loginCommand, command, args } = LOGINS[agent];
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, args, {
        env,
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

/** An agent's login file under `home`; its text is a secret, and is checked to be whole. */
const readSessionFile = Effect.fn('auth.readSessionFile')(function* (
  agent: AgentName,
  home: string,
  missing: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { localAuthRelativePath } = AGENT_PROVIDERS[agent];
  if (localAuthRelativePath === undefined) return yield* Effect.die(`${agent} has no login file`);
  const text = yield* fs
    .readFileString(path.join(home, localAuthRelativePath))
    .pipe(Effect.mapError(() => userError(missing)));
  yield* Schema.decodeEffect(SessionFileSchema)(text).pipe(
    Effect.mapError(() =>
      userError(`~/${localAuthRelativePath} isn't a login file CodeTinder knows.`),
    ),
  );
  return Redacted.make(text);
});

/**
 * A login made for GitHub Actions and held by nothing else: the vendor's own, in a home that is
 * deleted with the scope.
 */
const freshSession = Effect.fn('auth.freshSession')(function* (agent: AgentName) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { localAuthRelativePath } = AGENT_PROVIDERS[agent];
  const { loginCommand } = LOGINS[agent];
  const home = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-login-' })
    .pipe(Effect.orDie);
  const env = {
    HOME: home,
    CODEX_HOME: path.join(home, '.codex'),
    GEMINI_HOME: path.join(home, '.gemini'),
    ...(agent === 'agy'
      ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
      : {}),
  };
  yield* Effect.forEach(
    [env.CODEX_HOME, env.GEMINI_HOME],
    dir => fs.makeDirectory(dir, { mode: 0o700 }),
    { discard: true },
  ).pipe(Effect.orDie);
  if (agent === 'codex') {
    // Force file-backed credentials so Codex writes $CODEX_HOME/auth.json instead of the OS keychain.
    yield* fs
      .writeFileString(
        path.join(env.CODEX_HOME, 'config.toml'),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      )
      .pipe(Effect.orDie);
  }
  yield* Console.log(
    `\nStarting \`${loginCommand}\` in a temporary home. Sign in as usual: this login is for GitHub Actions only, and your own stays as it is.\n`,
  );
  yield* runLogin(agent, env);
  return yield* readSessionFile(
    agent,
    home,
    `\`${loginCommand}\` finished without writing ~/${localAuthRelativePath}: it may have stored the login in this computer's keychain instead. Use an API key instead: --mode api-key.`,
  );
});

const existingSession = Effect.fn('auth.existingSession')(function* (agent: AgentName) {
  const { localAuthRelativePath } = AGENT_PROVIDERS[agent];
  const home = yield* Config.NonEmptyString('HOME').pipe(
    Effect.mapError(() => userError('HOME is not set.')),
  );
  return yield* readSessionFile(
    agent,
    home,
    `There is no login at ~/${localAuthRelativePath}: run this again with --session fresh.`,
  );
});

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

const WHY_SEPARATE_SESSIONS = (agent: AgentName): string => `
GitHub Actions and your computer need a login each. ${AGENT_PROVIDERS[agent].label} renews its login by
trading the refresh token for a new one, and the old one stops working at once. If both held the same
login, whichever renewed it first would sign the other out.
`;

const chooseSession = Effect.fn('auth.chooseSession')(function* (
  agent: AgentName,
  given: Option.Option<SessionSource>,
) {
  yield* Console.log(WHY_SEPARATE_SESSIONS(agent));
  if (Option.isSome(given)) return given.value;
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdinIsTerminal)) {
    return yield* userError('Say which login to use: --session fresh or --session existing.');
  }
  return yield* Prompt.Select<SessionSource>({
    message: 'Which login should GitHub Actions get?',
    choices: [
      { title: 'A new one, made just for GitHub Actions (recommended)', value: 'fresh' },
      { title: "This computer's, and I sign in here again straight after", value: 'existing' },
    ],
  });
});

const readHasAuthKey = (repo: string) =>
  runGh(['secret', 'list', '--repo', githubRepoArg(repo), '--json', 'name']).pipe(
    Effect.flatMap(Schema.decodeEffect(SecretListSchema)),
    Effect.map(secrets => secrets.some(({ name }) => name === AUTH_KEY_SECRET_NAME)),
  );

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

type NewCredential = {
  readonly secret: Redacted.Redacted<string>;
  /** This computer's own login is handed over, so it has to sign in again. */
  readonly isLocalLoginTaken: boolean;
};

/** A login that renews itself: a new one for GitHub Actions, or this computer's. */
const gatherRotatingLogin = Effect.fn('auth.gatherRotatingLogin')(function* (
  agent: AgentName,
  givenSession: Option.Option<SessionSource>,
) {
  const source = yield* chooseSession(agent, givenSession);
  if (source === 'existing') {
    return {
      secret: yield* existingSession(agent),
      isLocalLoginTaken: true,
    } satisfies NewCredential;
  }
  const secret = yield* Effect.scoped(freshSession(agent));
  yield* Console.log('Deleted the temporary login from this computer.');
  return { secret, isLocalLoginTaken: false } satisfies NewCredential;
});

/** The agent's credential, collected before anything is uploaded or changed. */
const gatherCredential = Effect.fn('auth.gatherCredential')(function* (
  { agent, mode }: AuthPlan,
  givenSession: Option.Option<SessionSource>,
) {
  const { label, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
  if (mode === 'subscription' && isRotating) return yield* gatherRotatingLogin(agent, givenSession);
  const secret =
    mode === 'api-key'
      ? yield* readValue(apiKeySecretName, `Paste the API key for ${label} (it stays hidden)`)
      : yield* readClaudeToken();
  return { secret, isLocalLoginTaken: false } satisfies NewCredential;
});

/**
 * Encrypts the credential under a new key, and has the ciphertext stored once the developer approves
 * it. The key it returns is in no request, nor in any message.
 */
const storeEncrypted = Effect.fn('auth.storeEncrypted')(function* ({
  plan: { repo, agent, mode },
  secret,
  isInteractive,
}: {
  readonly plan: AuthPlan;
  readonly secret: Redacted.Redacted<string>;
  readonly isInteractive: boolean;
}) {
  const { rawKey, epoch, keyBase64Url } = yield* Effect.sync(generateAgentAuthKey);
  const ciphertext = yield* encryptAgentAuth({
    keyBase64Url,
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
  });
  yield* Console.log('Approved: the encrypted credential is stored.');
  return rawKey;
});

/** Sets the key's secret, its value over stdin only: an argument shows in a process list. */
const setAuthKey = Effect.fn('auth.setAuthKey')(function* (
  plan: AuthPlan,
  rawKey: Redacted.Redacted<string>,
) {
  yield* runGh(secretArgs(plan), Redacted.value(rawKey)).pipe(
    Effect.mapError(message =>
      userError(
        `The encrypted credential was saved on ${plan.origin}, but \`gh\` couldn't set ${AUTH_KEY_SECRET_NAME}, the key that opens it: ${message.replaceAll(Redacted.value(rawKey), '***')}. CodeTinder can't run your agent until you re-run \`npx codetinder auth\`.`,
      ),
    ),
  );
  yield* Console.log(`Set the secret ${AUTH_KEY_SECRET_NAME}`);
});

type KeyAction = {
  readonly title: string;
  readonly isCopied?: boolean;
  readonly isOpened?: boolean;
  readonly isRevealed?: boolean;
};

const KEY_ACTIONS = {
  copyAndOpen: {
    title: 'Copy key to clipboard and open GitHub Secrets',
    isCopied: true,
    isOpened: true,
  },
  copy: { title: 'Copy key to clipboard only', isCopied: true },
  copyAgain: { title: 'Copy key to clipboard again', isCopied: true },
  openAndReveal: {
    title: 'Open GitHub Secrets and reveal key in terminal',
    isOpened: true,
    isRevealed: true,
  },
  open: { title: 'Open GitHub Secrets in browser', isOpened: true },
  reveal: { title: 'Reveal key in terminal', isRevealed: true },
} satisfies Readonly<Record<string, KeyAction>>;

const toChoice = (action: KeyAction) => ({ title: action.title, value: action });

/**
 * Has the developer save the key in GitHub themselves. It is shown only when they ask for that, and
 * a copy of it doesn't stay on their clipboard.
 */
const saveKeyByHand = Effect.fn('auth.saveKeyByHand')(function* (
  { repo, origin }: AuthPlan,
  rawKey: Redacted.Redacted<string>,
) {
  const browser = yield* CliAuthBrowserOpener;
  const clipboard = yield* Clipboard;
  const key = Redacted.value(rawKey);
  const url = secretsUrl(repo);
  const canCopyRef = yield* Ref.make(yield* clipboard.isAvailable());
  const isCopiedRef = yield* Ref.make(false);

  /** Whether all of it was done: nothing is opened for a key that couldn't be copied. */
  const perform = Effect.fnUntraced(function* ({ isCopied, isOpened, isRevealed }: KeyAction) {
    if (isCopied) {
      // Set first: a copy that is cut off may have been made.
      yield* Ref.set(isCopiedRef, true);
      if (!(yield* clipboard.copy(key).pipe(Effect.isSuccess))) {
        yield* Ref.set(canCopyRef, false);
        yield* Console.log("Couldn't copy the key to your clipboard.");
        return false;
      }
      yield* Console.log('Copied the key to your clipboard.');
    }
    if (isRevealed) yield* Console.log(`\n${key}\n`);
    if (isOpened) yield* browser.open(url);
    return true;
  });

  const clearClipboard = Effect.gen(function* () {
    if (!(yield* Ref.get(isCopiedRef))) return;
    const held = yield* clipboard.read();
    // Whatever the developer has copied since is theirs to keep.
    if (Option.isSome(held) && held.value.trim() !== key) return;
    const isCleared = Option.isSome(held) && (yield* clipboard.copy('').pipe(Effect.isSuccess));
    yield* Console.log(
      isCleared
        ? 'Cleared the key from your clipboard.'
        : 'Your clipboard may still hold the key: copy something else to replace it.',
    );
  });

  const handOver = Effect.gen(function* () {
    yield* Console.log(`\nSave it at:   ${url}\nSecret name:  ${AUTH_KEY_SECRET_NAME}\n`);
    yield* Effect.suspend(() => Ref.get(canCopyRef)).pipe(
      Effect.flatMap(canCopy =>
        Prompt.Select<KeyAction>({
          message: `How do you want to add ${AUTH_KEY_SECRET_NAME} to GitHub?`,
          choices: (canCopy
            ? [KEY_ACTIONS.copyAndOpen, KEY_ACTIONS.copy, KEY_ACTIONS.reveal]
            : [KEY_ACTIONS.openAndReveal, KEY_ACTIONS.reveal]
          ).map(toChoice),
        }),
      ),
      Effect.flatMap(perform),
      Effect.repeat({ until: isDone => isDone }),
    );
    yield* Ref.get(canCopyRef).pipe(
      Effect.flatMap(canCopy =>
        Prompt.Select<KeyAction | undefined>({
          message: `Saved ${AUTH_KEY_SECRET_NAME} in GitHub Secrets?`,
          choices: [
            { title: 'Done — I saved it', value: undefined },
            ...[
              ...(canCopy ? [KEY_ACTIONS.copyAgain] : []),
              KEY_ACTIONS.open,
              KEY_ACTIONS.reveal,
            ].map(toChoice),
          ],
        }),
      ),
      Effect.tap(action => (action === undefined ? Effect.void : perform(action))),
      Effect.repeat({ until: action => action === undefined }),
    );
  });

  yield* handOver.pipe(
    Effect.tapErrorTag('QuitError', () =>
      Console.log(
        `\nThe encrypted credential is already saved on ${origin}. If you didn't finish saving ${AUTH_KEY_SECRET_NAME} in GitHub, re-run \`npx codetinder auth\`.`,
      ),
    ),
    Effect.ensuring(clearClipboard),
  );
});

const offerLocalLogin = Effect.fn('auth.offerLocalLogin')(function* (
  agent: AgentName,
  isConfirmed: boolean,
) {
  const { loginCommand } = LOGINS[agent];
  const stdio = yield* Stdio.Stdio;
  if (isConfirmed || !(yield* stdio.stdinIsTerminal)) return;
  const shouldLogin = yield* Prompt.Confirm({
    message: `Run \`${loginCommand}\` now?`,
    initial: true,
  });
  if (shouldLogin) yield* runLogin(agent);
});

/**
 * Connects a coding agent to a repository: its credential encrypted on codetinder.dev, and the key to
 * it as a GitHub Actions secret. Nothing changes until the developer has seen it all and said yes.
 */
export const auth = Effect.fn('auth.run')(
  function* ({
    repo: givenRepo,
    agent: givenAgent,
    mode: givenMode,
    session,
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
    const repo = yield* resolveRepo({ repo: givenRepo, canAsk: isInteractive && !yes && !dryRun });
    const hasGh = yield* isGhReady;
    if (!hasGh && !dryRun && (yes || !isInteractive)) {
      return yield* userError(
        isInteractive
          ? `Nothing was set: --yes requires \`gh\` to set ${AUTH_KEY_SECRET_NAME} automatically. Install and sign in to \`gh\` (\`gh auth login\`), or run without --yes to copy-paste it yourself.`
          : `Nothing was set: without an interactive terminal to copy-paste ${AUTH_KEY_SECRET_NAME}, install and sign in to \`gh\` (\`gh auth login\`).`,
      );
    }
    if (hasGh) {
      const hasAuthKey = yield* readHasAuthKey(repo).pipe(Effect.option);
      if (Option.isNone(hasAuthKey)) {
        yield* Console.log(`Couldn't read existing secrets on ${repo}.`);
      }
      if (Option.contains(hasAuthKey, true)) {
        yield* Console.log(`${repo} already has ${AUTH_KEY_SECRET_NAME} set.`);
      }
    }
    const agent = yield* chooseAgent(givenAgent);
    const mode = yield* chooseMode(givenMode);
    const { origin } = yield* CliAuthClient;
    const plan: AuthPlan = { repo, agent, mode, origin, hasGh };
    yield* Console.log(describePlan(plan));

    const stopWith = (reason: string) => Console.log(`${reason}\n\n${describeManualSetup(plan)}`);
    if (dryRun) return yield* stopWith('Dry run: nothing was set.');
    if (!yes && !isInteractive) {
      return yield* stopWith('Nothing was set: without a terminal to confirm in, pass --yes.');
    }
    const isConfirmed =
      yes || (yield* Prompt.Confirm({ message: `Apply these changes to ${repo}?` }));
    if (!isConfirmed) return yield* stopWith('Nothing was set.');

    const { secret, isLocalLoginTaken } = yield* gatherCredential(plan, session);
    const rawKey = yield* storeEncrypted({ plan, secret, isInteractive });
    if (hasGh) {
      yield* setAuthKey(plan, rawKey).pipe(
        Effect.catchIf(
          () => isInteractive && !yes,
          error =>
            Console.log(
              `\n${error.message}\n\nFalling back to manual copy-paste so you don't lose this key:`,
            ).pipe(Effect.andThen(saveKeyByHand(plan, rawKey))),
        ),
      );
    } else {
      yield* saveKeyByHand(plan, rawKey);
    }
    const agentName = AGENT_PROVIDERS[agent].shortName;
    if (isLocalLoginTaken) {
      yield* Console.log(
        `\nThat login is GitHub Actions' now. Sign in again on this computer before you next use ${agentName}: \`${LOGINS[agent].loginCommand}\``,
      );
    }
    yield* Console.log(
      `\n${repo} is ready: CodeTinder runs ${agentName} on its next pull request.`,
    );
    if (isLocalLoginTaken) yield* offerLocalLogin(agent, yes);
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
