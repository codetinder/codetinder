import { RepoSegmentSchema } from '@codetinder/api/github';
import {
  AGENT_NAMES,
  AGENT_PROVIDERS,
  AGENT_VARIABLE_NAME,
  type AgentName,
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

/** What the run will set, named but never valued, so it can be shown whole before anything runs. */
export type AuthPlan = {
  readonly repo: string;
  readonly agent: AgentName;
  readonly mode: AuthMode;
  readonly secretNames: readonly string[];
};

export const makeAuthPlan = ({
  repo,
  agent,
  mode,
}: Pick<AuthPlan, 'repo' | 'agent' | 'mode'>): AuthPlan => {
  const { secretName, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
  const secretNames = (() => {
    if (mode === 'api-key') return [apiKeySecretName];
    return isRotating ? [ROTATING_SECRETS_PAT_NAME, secretName] : [secretName];
  })();
  return { repo, agent, mode, secretNames };
};

const secretArgs = ({ repo }: AuthPlan, name: string) => ['secret', 'set', name, '--repo', repo];

const variableArgs = ({ repo, agent }: AuthPlan) => [
  'variable',
  'set',
  AGENT_VARIABLE_NAME,
  '--body',
  agent,
  '--repo',
  repo,
];

/** The run in full, for the developer to approve: the names and the commands, never a value. */
export const describePlan = (plan: AuthPlan): string => {
  const { repo, agent, mode, secretNames } = plan;
  const { label, secretName } = AGENT_PROVIDERS[agent];
  const commands = [...secretNames.map(name => secretArgs(plan, name)), variableArgs(plan)];
  return `
Repository:  ${repo}
Agent:       ${label}, by ${mode === 'api-key' ? 'API key' : 'subscription'}

This sets these GitHub Actions secrets:
${secretNames.map(name => `  ${name}`).join('\n')}

and this GitHub Actions variable:
  ${AGENT_VARIABLE_NAME}=${agent}

by running these commands, each secret's value piped in over stdin:
${commands.map(args => `  gh ${args.join(' ')}`).join('\n')}
${mode === 'api-key' ? `\nIf ${repo} already has the secret ${secretName}, delete it: CodeTinder uses a subscription before an API key.\n` : ''}`;
};

/** The same by hand, in the repository's settings. */
export const describeManualSetup = ({ repo, agent, mode, secretNames }: AuthPlan): string => {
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
  return `To set this up by hand, open the repository's Settings → Secrets and variables → Actions:

1. Add ${secretNames.length === 1 ? 'this repository secret' : 'these repository secrets'} at https://github.com/${repo}/settings/secrets/actions
${secretNames.map(name => `   - ${name}: ${howToGet(name)}`).join('\n')}
2. Add this repository variable at https://github.com/${repo}/settings/variables/actions
   - ${AGENT_VARIABLE_NAME}: ${agent}`;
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

/** A secret's value from the environment variable of its name, else from a hidden prompt. */
const readValue = Effect.fn('auth.readValue')(function* (name: string, message: string) {
  const fromEnv = yield* Config.Redacted(name).pipe(Config.option, Effect.orDie);
  if (Option.isSome(fromEnv) && Redacted.value(fromEnv.value).trim() !== '') {
    yield* Console.log(`Using ${name} from your environment.`);
    return Redacted.make(Redacted.value(fromEnv.value).trim());
  }
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) return yield* Prompt.Password({ message, validate: notEmpty });
  const piped = yield* stdio.stdin.pipe(Stream.decodeText, Stream.mkString, Effect.orDie);
  if (piped.trim() === '') {
    return yield* userError(`Set ${name} in the environment, or pipe its value in.`);
  }
  return Redacted.make(piped.trim());
});

/** The Claude token: minted by `claude setup-token` right here, or one the developer has. */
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
    if (shouldMint) yield* runLogin('claude');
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

/** Every variable a credential may have come in by, so none is passed on to `gh`. */
const CREDENTIAL_NAMES = [
  ...AGENT_NAMES.flatMap(agent => {
    const { secretName, apiKeySecretName } = AGENT_PROVIDERS[agent];
    return [secretName, apiKeySecretName];
  }),
  ROTATING_SECRETS_PAT_NAME,
];

const runGh = Effect.fn('auth.runGh')(function* (args: readonly string[], stdin?: string) {
  const { exitCode, stderr } = yield* runCaptured({
    command: 'gh',
    args,
    cwd: '.',
    // gh needs its own login, proxy and config variables, whatever they are.
    inheritExcept: CREDENTIAL_NAMES,
    ...(stdin === undefined ? {} : { stdin }),
  }).pipe(Effect.mapError(() => '`gh` is not installed'));
  if (exitCode === 0) return;
  return yield* Effect.fail(stderr.trim().split('\n').at(-1) ?? `exit ${exitCode}`);
});

const isGhReady = runGh(['auth', 'status', '--hostname', 'github.com']).pipe(Effect.isSuccess);

const chooseAgent = (given: Option.Option<AgentName>) =>
  Option.match(given, {
    onSome: Effect.succeed,
    onNone: () =>
      Prompt.Select<AgentName>({
        message: 'Which agent should CodeTinder run?',
        choices: AGENT_NAMES.map(agent => ({ title: AGENT_PROVIDERS[agent].label, value: agent })),
      }),
  });

const chooseMode = (agent: AgentName, given: Option.Option<AuthMode>) => {
  const { isRotating } = AGENT_PROVIDERS[agent];
  return Option.match(given, {
    onSome: Effect.succeed,
    onNone: () =>
      Prompt.Select<AuthMode>({
        message: 'How does it sign in?',
        choices: [
          {
            title: isRotating
              ? 'My subscription (needs a GitHub token too, to store each renewed login)'
              : 'My subscription',
            value: 'subscription',
          },
          { title: 'An API key', value: 'api-key' },
        ],
      }),
  });
};

/** Stores a rotating login and the GitHub token that lets the workflow store each renewed one. */
const uploadRotatingSession = Effect.fn('auth.uploadRotatingSession')(function* (
  plan: AuthPlan,
  givenSession: Option.Option<SessionSource>,
  isConfirmed: boolean,
) {
  const { agent, repo } = plan;
  const { secretName } = AGENT_PROVIDERS[agent];
  const { loginCommand } = LOGINS[agent];
  const source = yield* chooseSession(agent, givenSession);
  yield* Console.log(
    `A workflow can't store a secret with its own token, so it needs a fine-grained one that can do nothing else: ${PAT_RECIPE(repo)}`,
  );
  const pat = yield* readValue(
    ROTATING_SECRETS_PAT_NAME,
    'Paste the GitHub token (it stays hidden)',
  );
  yield* setSecret(plan, ROTATING_SECRETS_PAT_NAME, pat);

  if (source === 'fresh') {
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* setSecret(plan, secretName, yield* freshSession(agent));
      }),
    );
    return yield* Console.log('Deleted the temporary login from this computer.');
  }

  yield* setSecret(plan, secretName, yield* existingSession(agent));
  yield* Console.log(
    `\nThat login is GitHub Actions' now. Sign in again on this computer before you next use ${agent}: \`${loginCommand}\``,
  );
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
 * and which agent as a variable. Nothing runs until the developer has seen it all and said yes.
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
    const agent = yield* chooseAgent(givenAgent);
    const mode = yield* chooseMode(agent, givenMode);
    const plan = makeAuthPlan({ repo, agent, mode });
    yield* Console.log(describePlan(plan));

    const stopWith = (reason: string) => Console.log(`${reason}\n\n${describeManualSetup(plan)}`);
    if (dryRun) return yield* stopWith('Dry run: nothing was set.');
    if (!yes && !isInteractive) {
      return yield* stopWith('Nothing was set: without a terminal to confirm in, pass --yes.');
    }
    const isConfirmed = yes || (yield* Prompt.Confirm({ message: `Set these on ${repo}?` }));
    if (!isConfirmed) return yield* stopWith('Nothing was set.');
    if (!(yield* isGhReady)) {
      return yield* stopWith(
        "Nothing was set: the GitHub CLI (`gh`) isn't installed and signed in. Run `gh auth login` and try again.",
      );
    }

    const { label, secretName, apiKeySecretName, isRotating } = AGENT_PROVIDERS[agent];
    if (mode === 'api-key') {
      const key = yield* readValue(
        apiKeySecretName,
        `Paste the API key for ${label} (it stays hidden)`,
      );
      yield* setSecret(plan, apiKeySecretName, key);
    } else if (isRotating) {
      yield* uploadRotatingSession(plan, session, yes);
    } else {
      yield* setSecret(plan, secretName, yield* readClaudeToken());
    }
    yield* runGh(variableArgs(plan)).pipe(
      Effect.mapError(message =>
        userError(`\`gh\` couldn't set ${AGENT_VARIABLE_NAME}: ${message}`),
      ),
    );
    yield* Console.log(`Set the variable ${AGENT_VARIABLE_NAME}=${agent}`);
    yield* Console.log(`\n${repo} is ready: CodeTinder runs ${agent} on its next pull request.`);
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
