import { stripVTControlCharacters } from 'node:util';
import { RepoSegmentSchema } from '@codetinder/api/github';
import {
  AGENT_NAMES,
  AGENT_PROVIDERS,
  AGENT_VARIABLE_NAME,
  type AgentName,
  AgentNameSchema,
  MANAGED_SECRET_NAMES,
  ROTATING_SECRETS_PAT_NAME,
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
import { git, runCaptured } from './shell';
import { userError } from './user-error';

export const AUTH_MODES = ['subscription', 'api-key'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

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

const isRepoSegment = Schema.is(RepoSegmentSchema);

/** `owner/repo`, when that is what `text` is. */
export const parseRepo = (text: string): Option.Option<string> => {
  const [owner, repo, ...rest] = text.split('/');
  const isRepo = rest.length === 0 && isRepoSegment(owner) && isRepoSegment(repo);
  return isRepo ? Option.some(`${owner}/${repo}`) : Option.none();
};

/** The `owner/repo` of a github.com remote, in any form git takes: HTTPS, `ssh://` or `git@`. */
export const parseRemoteUrl = (remote: string): Option.Option<string> => {
  const [, repoPath] =
    /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@/]+@)(?:www\.|ssh\.)?github\.com(?::\d+\/|[:/])(.+?)(?:\.git)?\/?$/i.exec(
      remote.trim(),
    ) ?? [];
  return repoPath === undefined ? Option.none() : parseRepo(repoPath);
};

const detectRepo = Effect.fn('auth.detectRepo')(function* (given: Option.Option<string>) {
  if (Option.isSome(given)) {
    return yield* Effect.fromOption(parseRepo(given.value)).pipe(
      Effect.mapError(() => userError(`--repo takes owner/repo, not "${given.value}".`)),
    );
  }
  const path = yield* Path.Path;
  const remote = yield* git(path.resolve('.'), ['remote', 'get-url', 'origin']).pipe(Effect.option);
  return yield* Effect.fromOption(Option.flatMap(remote, parseRemoteUrl)).pipe(
    Effect.mapError(() =>
      userError(
        "This directory's `origin` isn't a GitHub repository: name one with --repo owner/repo.",
      ),
    ),
  );
});

const SecretListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const VariableListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
);

/** What a repository already holds of CodeTinder's: names only, as GitHub never shows a secret. */
export type ExistingSetup = {
  readonly activeAgent: AgentName | undefined;
  readonly managedSecretNames: readonly string[];
  readonly configuredAgents: readonly {
    readonly agent: AgentName;
    readonly modes: readonly AuthMode[];
    readonly secretNames: readonly string[];
  }[];
  readonly hasRotatingPat: boolean;
  /** The agent to offer to re-authenticate: the active one, else the only one with a secret. */
  readonly primaryAgent: AgentName | undefined;
};

export const summarizeExistingSetup = (
  secretNames: readonly string[],
  variables: readonly { readonly name: string; readonly value: string }[],
): ExistingSetup => {
  const managedSecretNames = MANAGED_SECRET_NAMES.filter(name => secretNames.includes(name));
  const activeAgent = Option.getOrUndefined(
    Schema.decodeUnknownOption(AgentNameSchema)(
      variables.find(({ name }) => name === AGENT_VARIABLE_NAME)?.value,
    ),
  );
  const configuredAgents = AGENT_NAMES.flatMap(agent => {
    const { secretName, apiKeySecretName } = AGENT_PROVIDERS[agent];
    const credentials = [
      { mode: 'subscription' as const, name: secretName },
      { mode: 'api-key' as const, name: apiKeySecretName },
    ].filter(({ name }) => managedSecretNames.includes(name));
    if (credentials.length === 0) return [];
    return [
      {
        agent,
        modes: credentials.map(({ mode }) => mode),
        secretNames: credentials.map(({ name }) => name),
      },
    ];
  });
  const [onlyConfigured, ...otherConfigured] = configuredAgents;
  return {
    activeAgent,
    managedSecretNames,
    configuredAgents,
    hasRotatingPat: managedSecretNames.includes(ROTATING_SECRETS_PAT_NAME),
    primaryAgent: activeAgent ?? (otherConfigured.length === 0 ? onlyConfigured?.agent : undefined),
  };
};

const MODE_NAMES: Readonly<Record<AuthMode, string>> = {
  subscription: 'subscription',
  'api-key': 'API key',
};

const describeExistingSetup = (
  repo: string,
  { activeAgent, configuredAgents, managedSecretNames }: ExistingSetup,
  {
    wereSecretsRead = true,
    wereVariablesRead = true,
  }: { readonly wereSecretsRead?: boolean; readonly wereVariablesRead?: boolean } = {},
): string => {
  const activePart = (() => {
    if (activeAgent !== undefined) return `active agent ${AGENT_PROVIDERS[activeAgent].shortName}`;
    return wereVariablesRead ? `${AGENT_VARIABLE_NAME} names no agent` : 'active agent unknown';
  })();
  const secretsPart = (() => {
    if (!wereSecretsRead) return 'existing secrets unreadable';
    return managedSecretNames.length === 0
      ? 'no CODETINDER_* secrets found'
      : `secrets ${managedSecretNames.join(', ')}`;
  })();
  const parts = [
    activePart,
    ...configuredAgents.map(
      ({ agent, modes }) =>
        `${AGENT_PROVIDERS[agent].shortName} set up by ${modes.map(mode => MODE_NAMES[mode]).join(' and ')}`,
    ),
    secretsPart,
  ];
  return `\n${repo} already has CodeTinder: ${parts.join('; ')}.`;
};

/** What the run will set and remove, named but never valued, so it can be shown whole first. */
export type AuthPlan = {
  readonly repo: string;
  readonly agent: AgentName;
  readonly mode: AuthMode;
  readonly secretNames: readonly string[];
  /** Secrets the new setup uses as they already are. */
  readonly keptSecretNames: readonly string[];
  /** CodeTinder's secrets that the new setup has no use for. */
  readonly deleteSecretNames: readonly string[];
  readonly wasExistingInspected: boolean;
};

export const makeAuthPlan = ({
  repo,
  agent,
  mode,
  existingSetup,
  shouldKeepPat,
  wereSecretsRead = existingSetup !== undefined,
}: Pick<AuthPlan, 'repo' | 'agent' | 'mode'> & {
  readonly existingSetup: ExistingSetup | undefined;
  readonly shouldKeepPat: boolean;
  readonly wereSecretsRead?: boolean;
}): AuthPlan => {
  const { secretName, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
  const neededSecretNames = (() => {
    if (mode === 'api-key') return [apiKeySecretName];
    return isRotating ? [ROTATING_SECRETS_PAT_NAME, secretName] : [secretName];
  })();
  const keptSecretNames = neededSecretNames.filter(
    name => shouldKeepPat && name === ROTATING_SECRETS_PAT_NAME,
  );
  return {
    repo,
    agent,
    mode,
    secretNames: neededSecretNames.filter(name => !keptSecretNames.includes(name)),
    keptSecretNames,
    deleteSecretNames: (existingSetup?.managedSecretNames ?? [])
      .filter(name => !neededSecretNames.includes(name))
      .toSorted(),
    wasExistingInspected: wereSecretsRead,
  };
};

const secretArgs = ({ repo }: AuthPlan, name: string) => ['secret', 'set', name, '--repo', repo];

const deleteArgs = ({ repo }: AuthPlan, name: string) => ['secret', 'delete', name, '--repo', repo];

const variableArgs = ({ repo, agent }: AuthPlan) => [
  'variable',
  'set',
  AGENT_VARIABLE_NAME,
  '--body',
  agent,
  '--repo',
  repo,
];

const indented = (lines: readonly string[]): string => lines.map(line => `  ${line}`).join('\n');

/** The run in full, for the developer to approve: the names and the commands, never a value. */
export const describePlan = (plan: AuthPlan): string => {
  const { repo, agent, mode, secretNames, keptSecretNames, deleteSecretNames } = plan;
  const { label, secretName } = AGENT_PROVIDERS[agent];
  const commands = [
    ...secretNames.map(name => secretArgs(plan, name)),
    variableArgs(plan),
    ...deleteSecretNames.map(name => deleteArgs(plan, name)),
  ];
  const sections = [
    `Repository:  ${repo}\nAgent:       ${label}, by ${MODE_NAMES[mode]}`,
    `This sets these GitHub Actions secrets:\n${indented(secretNames)}`,
    `and this GitHub Actions variable:\n  ${AGENT_VARIABLE_NAME}=${agent}`,
    ...keptSecretNames.map(name => `Keeping existing secret: ${name}`),
    ...(deleteSecretNames.length === 0
      ? []
      : [`This removes these old CodeTinder secrets:\n${indented(deleteSecretNames)}`]),
    `by running these commands, each secret's value piped in over stdin:\n${indented(commands.map(args => `gh ${args.join(' ')}`))}`,
    ...(mode === 'api-key' && !plan.wasExistingInspected
      ? [
          `If ${repo} already has the secret ${secretName}, delete it: CodeTinder uses a subscription before an API key.`,
        ]
      : []),
  ];
  return `\n${sections.join('\n\n')}\n`;
};

/** The same by hand, in the repository's settings. */
export const describeManualSetup = ({
  repo,
  agent,
  mode,
  secretNames,
  deleteSecretNames,
}: AuthPlan): string => {
  const { loginCommand } = LOGINS[agent];
  const { isRotating, localAuthRelativePath, label } = AGENT_PROVIDERS[agent];
  const howToGet = (name: string): string => {
    if (name === ROTATING_SECRETS_PAT_NAME) return `a fine-grained token: ${PAT_RECIPE(repo)}`;
    if (mode === 'api-key') return `your API key for ${label}`;
    if (!isRotating) return `the token \`${loginCommand}\` prints`;
    const command =
      agent === 'agy' ? `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 ${loginCommand}` : loginCommand;
    return `the text of ~/${localAuthRelativePath}, from a login made for GitHub Actions alone (\`${command}\`)`;
  };
  const removalStep =
    deleteSecretNames.length === 0
      ? ''
      : `\n3. Delete these old CodeTinder secrets at https://github.com/${repo}/settings/secrets/actions\n${deleteSecretNames.map(name => `   - ${name}`).join('\n')}`;
  return `To set this up by hand, open the repository's Settings → Secrets and variables → Actions:

1. Add ${secretNames.length === 1 ? 'this repository secret' : 'these repository secrets'} at https://github.com/${repo}/settings/secrets/actions
${secretNames.map(name => `   - ${name}: ${howToGet(name)}`).join('\n')}
2. Add this repository variable at https://github.com/${repo}/settings/variables/actions
   - ${AGENT_VARIABLE_NAME}: ${agent}${removalStep}`;
};

const PAT_RECIPE = (repo: string): string =>
  `only ${repo}, with the one repository permission "Secrets: Read and write", at https://github.com/settings/personal-access-tokens/new`;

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
 * deleted with the scope, once the secret is stored.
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
    `\`${loginCommand}\` finished without writing ~/${localAuthRelativePath}: it may have stored the login in this computer's keychain instead. Use an API key (--mode api-key), or set it up by hand.`,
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
        yield* Console.log(`Captured ${secretName} from \`claude setup-token\`.`);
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

/** Sets one secret, its value over stdin only: an argument or a variable shows in a process list. */
const setSecret = Effect.fn('auth.setSecret')(function* (
  plan: AuthPlan,
  name: string,
  value: Redacted.Redacted<string>,
) {
  yield* runGh(secretArgs(plan, name), Redacted.value(value)).pipe(
    Effect.mapError(message => userError(`\`gh\` couldn't set ${name}: ${message}`)),
  );
  yield* Console.log(`Set the secret ${name}`);
});

/** Both CodeTinder's own secret names and the ambient vendor variables stripped from `gh`. */
const GH_SCRUBBED_ENV_NAMES: readonly string[] = [
  ...MANAGED_SECRET_NAMES,
  ...AGENT_NAMES.flatMap(agent => {
    const { secretEnvName, apiKeyEnvName } = AGENT_PROVIDERS[agent];
    return secretEnvName === undefined ? [apiKeyEnvName] : [secretEnvName, apiKeyEnvName];
  }),
];

/** Runs `gh` and returns its stdout; fails with the last line it complained with. */
const runGh = Effect.fn('auth.runGh')(function* (args: readonly string[], stdin?: string) {
  const { exitCode, stdout, stderr } = yield* runCaptured({
    command: 'gh',
    args,
    cwd: '.',
    // gh needs its own login, proxy and config variables, whatever they are. No managed or
    // ambient vendor credential is passed on to it.
    inheritExcept: GH_SCRUBBED_ENV_NAMES,
    ...(stdin === undefined ? {} : { stdin }),
  }).pipe(Effect.mapError(() => '`gh` is not installed'));
  if (exitCode === 0) return stdout;
  return yield* Effect.fail(stderr.trim().split('\n').at(-1) ?? `exit ${exitCode}`);
});

const isGhReady = runGh(['auth', 'status', '--hostname', 'github.com']).pipe(Effect.isSuccess);

/** Reads secret names and variables independently so one failure keeps the other's result. */
const readExistingSetup = Effect.fn('auth.readExistingSetup')(function* (repo: string) {
  const secrets = yield* runGh(['secret', 'list', '--repo', repo, '--json', 'name']).pipe(
    Effect.flatMap(Schema.decodeEffect(SecretListSchema)),
    Effect.option,
  );
  const variables = yield* runGh(['variable', 'list', '--repo', repo, '--json', 'name,value']).pipe(
    Effect.flatMap(Schema.decodeEffect(VariableListSchema)),
    Effect.option,
  );
  const wereSecretsRead = Option.isSome(secrets);
  const wereVariablesRead = Option.isSome(variables);
  const setup =
    wereSecretsRead || wereVariablesRead
      ? summarizeExistingSetup(
          Option.match(secrets, {
            onNone: () => [],
            onSome: listed => listed.map(({ name }) => name),
          }),
          Option.getOrElse(variables, () => []),
        )
      : undefined;
  return { setup, wereSecretsRead, wereVariablesRead };
});

const hasSecretsToRemoveForAgent = (
  managedSecretNames: readonly string[],
  targetAgent: AgentName,
): boolean => {
  const target = AGENT_PROVIDERS[targetAgent];
  const keptForTarget = [
    target.secretName,
    target.apiKeySecretName,
    ...(target.isRotating ? [ROTATING_SECRETS_PAT_NAME] : []),
  ];
  return managedSecretNames.some(name => !keptForTarget.includes(name));
};

const preferredModeForAgent = (
  existingSetup: ExistingSetup | undefined,
  agent: AgentName,
): AuthMode | undefined => {
  const configured = existingSetup?.configuredAgents.find(entry => entry.agent === agent);
  return configured?.modes.length === 1 ? configured.modes[0] : undefined;
};

const selectAgent = (agents: readonly AgentName[]) =>
  Prompt.Select<AgentName>({
    message: 'Which agent should CodeTinder run?',
    choices: agents.map(agent => ({ title: AGENT_PROVIDERS[agent].label, value: agent })),
  });

/** The agent to set up, offering to keep the one the repository already has. */
const chooseAgent = Effect.fn('auth.chooseAgent')(function* ({
  repo,
  given,
  existingSetup,
  isInteractive,
  canAsk,
}: {
  readonly repo: string;
  readonly given: Option.Option<AgentName>;
  readonly existingSetup: ExistingSetup | undefined;
  readonly isInteractive: boolean;
  /** Whether a choice the flags already made may be questioned. */
  readonly canAsk: boolean;
}) {
  const currentAgent = existingSetup?.primaryAgent;
  if (currentAgent === undefined || !isInteractive) {
    return Option.isSome(given) ? given.value : yield* selectAgent(AGENT_NAMES);
  }
  const { shortName: currentName } = AGENT_PROVIDERS[currentAgent];
  if (Option.isNone(given)) {
    const shouldSwitch = yield* Prompt.Select({
      message: 'What would you like to do?',
      choices: [
        { title: `Re-authenticate ${currentName}`, value: false },
        { title: 'Switch to another agent', value: true },
      ],
    });
    if (!shouldSwitch) return currentAgent;
    return yield* selectAgent(AGENT_NAMES.filter(agent => agent !== currentAgent));
  }
  if (!canAsk) return given.value;
  if (given.value === currentAgent) {
    yield* Console.log(`${currentName} is already set up: re-authenticating it.`);
    return currentAgent;
  }
  const targetShortName = AGENT_PROVIDERS[given.value].shortName;
  const removesOldSecrets = hasSecretsToRemoveForAgent(
    existingSetup?.managedSecretNames ?? [],
    given.value,
  );
  return yield* Prompt.Select<AgentName>({
    message: `${currentName} is already set up on ${repo}. What would you like to do?`,
    choices: [
      {
        title: removesOldSecrets
          ? `Switch to ${targetShortName} (removes old CodeTinder secrets)`
          : `Switch to ${targetShortName}`,
        value: given.value,
      },
      { title: `Re-authenticate ${currentName} instead`, value: currentAgent },
    ],
  });
});

const chooseMode = (
  agent: AgentName,
  given: Option.Option<AuthMode>,
  preferredMode: AuthMode | undefined = undefined,
) => {
  const { isRotating } = AGENT_PROVIDERS[agent];
  const subscriptionChoice = {
    title: isRotating
      ? 'My subscription (needs a GitHub token too, to store each renewed login)'
      : 'My subscription',
    value: 'subscription' as const,
  };
  const apiKeyChoice = { title: 'An API key', value: 'api-key' as const };
  const choices =
    preferredMode === 'api-key'
      ? [apiKeyChoice, subscriptionChoice]
      : [subscriptionChoice, apiKeyChoice];
  return Option.match(given, {
    onSome: Effect.succeed,
    onNone: () =>
      Prompt.Select<AuthMode>({
        message: 'How does it sign in?',
        choices,
      }),
  });
};

/** Whether the repository's GitHub token stays as it is; one in the environment replaces it. */
const chooseToKeepPat = Effect.fn('auth.chooseToKeepPat')(function* ({
  repo,
  canAsk,
}: {
  readonly repo: string;
  readonly canAsk: boolean;
}) {
  if (Option.isSome(yield* readFromEnvironment(ROTATING_SECRETS_PAT_NAME))) return false;
  if (!canAsk) return true;
  return yield* Prompt.Confirm({
    message: `Reuse the existing ${ROTATING_SECRETS_PAT_NAME} secret on ${repo}?`,
    initial: true,
  });
});

type NewCredentials = {
  readonly secrets: readonly {
    readonly name: string;
    readonly value: Redacted.Redacted<string>;
  }[];
  /** This computer's own login is handed over, so it has to sign in again. */
  readonly isLocalLoginTaken: boolean;
};

/** A rotating login and, unless the repository keeps its own, the GitHub token that renews it. */
const gatherRotatingLogin = Effect.fn('auth.gatherRotatingLogin')(function* (
  { agent, repo, secretNames }: AuthPlan,
  givenSession: Option.Option<SessionSource>,
) {
  const { secretName } = AGENT_PROVIDERS[agent];
  const source = yield* chooseSession(agent, givenSession);
  const tokenSecrets = yield* Effect.forEach(
    secretNames.filter(name => name === ROTATING_SECRETS_PAT_NAME),
    name =>
      Console.log(
        `A workflow can't store a secret with its own token, so it needs a fine-grained one that can do nothing else: ${PAT_RECIPE(repo)}`,
      ).pipe(
        Effect.andThen(readValue(name, 'Paste the GitHub token (it stays hidden)')),
        Effect.map(value => ({ name, value })),
      ),
    { concurrency: 1 },
  );
  if (source === 'existing') {
    return {
      secrets: [...tokenSecrets, { name: secretName, value: yield* existingSession(agent) }],
      isLocalLoginTaken: true,
    } satisfies NewCredentials;
  }
  const session = yield* Effect.scoped(freshSession(agent));
  yield* Console.log('Deleted the temporary login from this computer.');
  return {
    secrets: [...tokenSecrets, { name: secretName, value: session }],
    isLocalLoginTaken: false,
  } satisfies NewCredentials;
});

/** Every new value of the plan, collected before anything in the repository changes. */
const gatherCredentials = Effect.fn('auth.gatherCredentials')(function* (
  plan: AuthPlan,
  givenSession: Option.Option<SessionSource>,
) {
  const { agent, mode } = plan;
  const { label, secretName, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
  if (mode === 'subscription' && isRotating) return yield* gatherRotatingLogin(plan, givenSession);
  const secret =
    mode === 'api-key'
      ? {
          name: apiKeySecretName,
          value: yield* readValue(
            apiKeySecretName,
            `Paste the API key for ${label} (it stays hidden)`,
          ),
        }
      : { name: secretName, value: yield* readClaudeToken() };
  return { secrets: [secret], isLocalLoginTaken: false } satisfies NewCredentials;
});

/** Tries every old secret, so one refusal leaves as few behind as it can. */
const deleteOldSecrets = Effect.fn('auth.deleteOldSecrets')(function* (plan: AuthPlan) {
  const { repo, agent, mode, deleteSecretNames } = plan;
  const failures = yield* Effect.forEach(
    deleteSecretNames,
    name =>
      runGh(deleteArgs(plan, name)).pipe(
        Effect.matchEffect({
          onFailure: message => Effect.succeed([{ name, message }]),
          onSuccess: () => Console.log(`Removed old secret ${name}`).pipe(Effect.as([])),
        }),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map(results => results.flat()));
  if (failures.length === 0) return;
  const isSubscriptionLeft =
    mode === 'api-key' && failures.some(({ name }) => name === AGENT_PROVIDERS[agent].secretName);
  return yield* userError(
    `The new ${agent} setup is active, but \`gh\` couldn't remove these old secrets: ${failures.map(({ name, message }) => `${name} (${message})`).join(', ')}. Delete them at https://github.com/${repo}/settings/secrets/actions${isSubscriptionLeft ? ': until then, CodeTinder uses the old subscription before your API key.' : '.'}`,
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
 * Sets a repository up for CodeTinder's workflow: the agent's credential as GitHub Actions secrets,
 * and which agent as a variable, removing the secrets of a setup it replaces. Nothing changes until
 * the developer has seen it all and said yes.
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
    const repo = yield* detectRepo(givenRepo);
    const hasGh = yield* isGhReady;
    const inspection = hasGh
      ? yield* readExistingSetup(repo)
      : { setup: undefined, wereSecretsRead: false, wereVariablesRead: false };
    const existingSetup = inspection.setup;
    if (hasGh && !inspection.wereSecretsRead) {
      yield* Console.log(
        `Couldn't read existing secrets on ${repo}; skipping automatic cleanup of old secrets.`,
      );
    } else if (hasGh && !inspection.wereVariablesRead) {
      yield* Console.log(`Couldn't read existing variables on ${repo}; active agent is unknown.`);
    }
    if (
      existingSetup !== undefined &&
      (existingSetup.activeAgent !== undefined || existingSetup.managedSecretNames.length > 0)
    ) {
      yield* Console.log(describeExistingSetup(repo, existingSetup, inspection));
    }
    const canAsk = isInteractive && !yes && !dryRun;
    const agent = yield* chooseAgent({
      repo,
      given: givenAgent,
      existingSetup,
      isInteractive,
      canAsk,
    });
    const modeForChosenAgent =
      Option.isSome(givenAgent) && agent !== givenAgent.value ? Option.none() : givenMode;
    const mode = yield* chooseMode(
      agent,
      modeForChosenAgent,
      preferredModeForAgent(existingSetup, agent),
    );
    const shouldKeepPat =
      mode === 'subscription' &&
      AGENT_PROVIDERS[agent].isRotating &&
      existingSetup?.hasRotatingPat === true &&
      (yield* chooseToKeepPat({ repo, canAsk }));
    const plan = makeAuthPlan({
      repo,
      agent,
      mode,
      existingSetup,
      shouldKeepPat,
      wereSecretsRead: inspection.wereSecretsRead,
    });
    yield* Console.log(describePlan(plan));

    const stopWith = (reason: string) => Console.log(`${reason}\n\n${describeManualSetup(plan)}`);
    if (dryRun) return yield* stopWith('Dry run: nothing was set.');
    if (!yes && !isInteractive) {
      return yield* stopWith('Nothing was set: without a terminal to confirm in, pass --yes.');
    }
    const isConfirmed =
      yes || (yield* Prompt.Confirm({ message: `Apply these changes to ${repo}?` }));
    if (!isConfirmed) return yield* stopWith('Nothing was set.');
    if (!hasGh) {
      return yield* stopWith(
        "Nothing was set: the GitHub CLI (`gh`) isn't installed and signed in. Run `gh auth login` and try again.",
      );
    }

    const { secrets, isLocalLoginTaken } = yield* gatherCredentials(plan, session);
    yield* Effect.forEach(secrets, ({ name, value }) => setSecret(plan, name, value), {
      concurrency: 1,
      discard: true,
    });
    if (isLocalLoginTaken) {
      yield* Console.log(
        `\nThat login is GitHub Actions' now. Sign in again on this computer before you next use ${agent}: \`${LOGINS[agent].loginCommand}\``,
      );
    }
    yield* runGh(variableArgs(plan)).pipe(
      Effect.mapError(message =>
        userError(`\`gh\` couldn't set ${AGENT_VARIABLE_NAME}: ${message}`),
      ),
    );
    yield* Console.log(`Set the variable ${AGENT_VARIABLE_NAME}=${agent}`);
    // ponytail: a concurrently running rotating workflow holds the old PAT and can write its
    // session back after local `auth` finishes; re-running `auth` once it ends recovers cleanly.
    yield* deleteOldSecrets(plan);
    yield* Console.log(`\n${repo} is ready: CodeTinder runs ${agent} on its next pull request.`);
    if (isLocalLoginTaken) yield* offerLocalLogin(agent, yes);
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
