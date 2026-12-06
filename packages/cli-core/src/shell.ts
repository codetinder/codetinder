import { delimiter } from 'node:path';
import {
  AGENT_NAMES,
  AGENT_PROVIDERS,
  MANAGED_SECRET_NAMES,
  type ProjectConfig,
  pinnedCommand,
  readPins,
} from '@codetinder/core';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';

export type ChildEnv = Readonly<Record<string, string>>;

/**
 * `PATH` without the directories a pull request can put a program in: `npx` adds the
 * checkout's own `node_modules/.bin` ahead of everything, where its `git` or `npx` would be run.
 */
const isAbsoluteSearchDir = (dir: string): boolean =>
  process.platform === 'win32' ? /^(?:[A-Za-z]:[/\\]|\\\\)/.test(dir) : dir.startsWith('/');

const withoutProjectPrograms = (searchPath: string): string =>
  searchPath
    .split(delimiter)
    .filter(dir => isAbsoluteSearchDir(dir) && !/[/\\]node_modules[/\\]\.bin[/\\]?$/.test(dir))
    .join(delimiter);

/** The named variables of our own environment that are set: all a child process ever inherits. */
export const inheritEnv = Effect.fn('shell.inheritEnv')(function* (names: readonly string[]) {
  const entries = yield* Effect.forEach(names, name =>
    Config.NonEmptyString(name).pipe(
      Config.option,
      Effect.orDie,
      Effect.map(
        Option.map(
          value => [name, name === 'PATH' ? withoutProjectPrograms(value) : value] as const,
        ),
      ),
      Effect.map(Option.toArray),
    ),
  );
  return Object.fromEntries(entries.flat()) satisfies ChildEnv;
});

/** Whether `name` is a program of `PATH`, as a child given `inheritEnv` would look for it. */
export const isProgramInstalled = Effect.fn('shell.isProgramInstalled')(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { PATH: searchPath = '' } = yield* inheritEnv(['PATH']);
  const isExecutable = (dir: string) =>
    fs.stat(path.join(dir, name)).pipe(
      Effect.map(({ type, mode }) => type === 'File' && (mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
  const dirs = searchPath.split(delimiter).filter(dir => dir !== '');
  return (yield* Effect.filter(dirs, isExecutable)).length > 0;
});

/** A child's environment: exactly `env`, or, for a tool we trust, ours without some names. */
type ChildEnvironment =
  | { readonly env: ChildEnv }
  | { readonly inheritExcept: readonly string[]; readonly extraEnv?: ChildEnv };

/** CodeTinder's own secret, local credential input env vars, and ambient vendor variables stripped from tools. */
export const CREDENTIAL_ENV_NAMES: readonly string[] = [
  ...MANAGED_SECRET_NAMES,
  ...AGENT_NAMES.flatMap(agent => {
    const { secretName, apiKeySecretName, secretEnvName, apiKeyEnvName } = AGENT_PROVIDERS[agent];
    return [
      secretName,
      apiKeySecretName,
      ...(secretEnvName === undefined ? [apiKeyEnvName] : [secretEnvName, apiKeyEnvName]),
    ];
  }),
];

/** Maps variable names to `undefined` so `extendEnv: true` drops them from a child process. */
export const dropEnv = (names: readonly string[]): Readonly<Record<string, undefined>> =>
  Object.fromEntries(names.map(name => [name, undefined]));

/** Environment overrides for trusted interactive tools: scrubs managed secrets and project `PATH` bins. */
export const cleanToolEnv = Effect.fn('shell.cleanToolEnv')(function* (
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const cleanPath = yield* inheritEnv(['PATH']);
  return { ...dropEnv(CREDENTIAL_ENV_NAMES), ...cleanPath, ...extraEnv };
});

const environmentOptions = (environment: ChildEnvironment) =>
  'env' in environment
    ? { env: environment.env, extendEnv: false }
    : {
        env: { ...dropEnv(environment.inheritExcept), ...environment.extraEnv },
        extendEnv: true,
      };

/** Runs a command (an argument list, never a shell) and collects its output. */
export const runCaptured = Effect.fn('shell.runCaptured')(function* ({
  command,
  args,
  cwd,
  stdin = '',
  canAskInTerminal = false,
  ...environment
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin?: string;
  /** Lets it read the keyboard itself, as `ssh` does for a passphrase: only our own process group may. */
  readonly canAskInTerminal?: boolean;
} & ChildEnvironment) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cleanPath = 'env' in environment ? {} : yield* inheritEnv(['PATH']);
  const spawnEnv =
    'env' in environment
      ? environmentOptions(environment)
      : environmentOptions({
          inheritExcept: environment.inheritExcept,
          extraEnv: { ...cleanPath, ...environment.extraEnv },
        });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, args, {
          cwd,
          ...spawnEnv,
          stdin: stdin === '' ? 'ignore' : Stream.make(stdin).pipe(Stream.encodeText),
          ...(canAskInTerminal ? { detached: false } : {}),
          forceKillAfter: '5 seconds',
        }),
      );
      const [stdout, stderr] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
        ],
        { concurrency: 'unbounded' },
      );
      return { exitCode: Number(yield* handle.exitCode), stdout, stderr };
    }),
  );
});

/** How much of a command's output is kept: its end, where a test runner reports. */
export const OUTPUT_TAIL = { lines: 200, characters: 20 * 1024 } as const;

const tailOf = (output: string): string => {
  if (output.length <= OUTPUT_TAIL.characters) {
    return output.trimEnd().split('\n').slice(-OUTPUT_TAIL.lines).join('\n');
  }
  const tail = output.slice(-OUTPUT_TAIL.characters);
  // A cut lands mid-line: start at the next whole one.
  return tail
    .slice(tail.indexOf('\n') + 1)
    .trimEnd()
    .split('\n')
    .slice(-OUTPUT_TAIL.lines)
    .join('\n');
};

/**
 * All the project's own code ever inherits. Install scripts, tests and the project's compiler run
 * whatever the pull request holds, so no credential, GitHub token or OIDC variable may be here.
 */
const PROJECT_ENV_NAMES = ['PATH', 'LANG', 'LC_ALL', 'NODE_ENV', 'PNPM_HOME'] as const;

/**
 * The environment of the project's commands. Target paths (for `format`) reach them as variables,
 * never as shell text: a filename is the pull request's to choose.
 */
export const projectEnv = Effect.fn('shell.projectEnv')(function* ({
  home,
  targetFiles = [],
}: {
  readonly home: string;
  readonly targetFiles?: readonly string[];
}) {
  const [onlyFile, ...otherFiles] = targetFiles;
  return {
    ...(yield* inheritEnv(PROJECT_ENV_NAMES)),
    HOME: home,
    CI: 'true',
    ...(onlyFile !== undefined && otherFiles.length === 0
      ? { CODETINDER_TARGET_FILE: onlyFile }
      : {}),
    ...(targetFiles.length === 0 ? {} : { CODETINDER_TARGET_FILES: JSON.stringify(targetFiles) }),
  } satisfies ChildEnv;
});

/** Where the project's code runs: the checkout, and a throwaway home its tools may write to. */
export type ProjectSandbox = { readonly root: string; readonly home: string };

/** A sandbox over the checkout whose home goes with the scope. */
export const makeProjectSandbox = Effect.fn('shell.makeProjectSandbox')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-project-home-' })
    .pipe(Effect.orDie);
  return { root, home } satisfies ProjectSandbox;
});

export type CommandResult = { readonly exitCode: number; readonly outputTail: string };

/**
 * Runs one of the project's commands from the repo root, streaming its output to our stderr and
 * keeping the end of it.
 */
export const runProjectCommand = Effect.fn('shell.runProjectCommand')(function* ({
  sandbox: { root, home },
  command,
  targetFiles,
}: {
  readonly sandbox: ProjectSandbox;
  readonly command: string;
  readonly targetFiles?: readonly string[];
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const stdio = yield* Stdio.Stdio;
  const env = yield* projectEnv({ home, ...(targetFiles === undefined ? {} : { targetFiles }) });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make('sh', ['-c', command], {
          cwd: root,
          env,
          extendEnv: false,
          stdin: 'ignore',
          forceKillAfter: '5 seconds',
        }),
      );
      const output = yield* Stream.tapSink(handle.all, stdio.stderr({ endOnDone: false })).pipe(
        Stream.decodeText,
        Stream.runFold(
          () => '',
          // Twice the tail, so the last cut still has a whole tail to take.
          (kept: string, chunk) => (kept + chunk).slice(-2 * OUTPUT_TAIL.characters),
        ),
      );
      return {
        exitCode: Number(yield* handle.exitCode),
        outputTail: tailOf(output),
      } satisfies CommandResult;
    }),
  ).pipe(Effect.orDie);
});

/** Runs one of the project's own binaries, such as its compiler, with the project's environment. */
export const runProjectBinary = Effect.fn('shell.runProjectBinary')(function* ({
  sandbox: { root, home },
  command,
  args,
}: {
  readonly sandbox: ProjectSandbox;
  readonly command: string;
  readonly args: readonly string[];
}) {
  const { exitCode, stdout, stderr } = yield* runCaptured({
    command,
    args,
    cwd: root,
    env: yield* projectEnv({ home }),
  }).pipe(Effect.orDie);
  return { exitCode, output: `${stdout}${stderr}` };
});

/**
 * The install command, optional test and format commands, and a `pin` helper, run on the Node and
 * package manager the repo's root pins.
 */
export const projectCommands = Effect.fn('shell.projectCommands')(function* (
  root: string,
  config: ProjectConfig,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fileNames = yield* fs.readDirectory(root).pipe(Effect.orDie);
  const readIfPresent = (file: string) =>
    fs.readFileString(path.join(root, file)).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  const nodeVersionFile = ['.nvmrc', '.node-version'].find(file => fileNames.includes(file));
  const packageJson = yield* readIfPresent('package.json');
  const nodeVersion =
    nodeVersionFile === undefined ? undefined : yield* readIfPresent(nodeVersionFile);
  const pins = readPins({
    fileNames,
    ...(packageJson === undefined ? {} : { packageJson }),
    ...(nodeVersion === undefined ? {} : { nodeVersionFile: nodeVersion }),
  });
  const pin = (command: string) => pinnedCommand(command, pins);
  return {
    install: pin(config.install),
    ...(config.test !== undefined && { test: pin(config.test) }),
    ...(config.format !== undefined && { format: pin(config.format) }),
    pin,
  };
});

export class GitFailedError extends Schema.TaggedError<GitFailedError>()('GitFailedError', {
  message: Schema.String,
}) {}

/** Runs git in the checkout (an argument list, never a shell) and returns its stdout. */
export const git = Effect.fn('shell.git')(function* (
  root: string,
  args: readonly string[],
  stdin?: string,
) {
  const { exitCode, stdout, stderr } = yield* runCaptured({
    command: 'git',
    // The checkout's hooks could run anything.
    args: ['-c', 'core.hooksPath=/dev/null', ...args],
    cwd: root,
    env: {
      ...(yield* inheritEnv(['PATH', 'HOME', 'LANG', 'LC_ALL'])),
      GIT_TERMINAL_PROMPT: '0',
    },
    ...(stdin === undefined ? {} : { stdin }),
  }).pipe(Effect.orDie);
  if (exitCode !== 0) {
    return yield* new GitFailedError({
      message: `git ${args[0]} failed: ${stderr.trim().split('\n').at(-1) ?? `exit ${exitCode}`}`,
    });
  }
  return stdout;
});

/** What points git at another repository than its directory's, as it does in a hook. */
const GIT_REPOSITORY_ENV_NAMES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

/**
 * Runs the developer's own git: with their SSH agent, credential helper and configuration, and no
 * credential of CodeTinder's. With a terminal, it may ask there for a passphrase or a login.
 */
export const developerGit = Effect.fn('shell.developerGit')(function* (
  cwd: string,
  args: readonly string[],
) {
  const stdio = yield* Stdio.Stdio;
  const isInteractive = yield* stdio.stdinIsTerminal;
  const { exitCode, stdout, stderr } = yield* runCaptured({
    command: 'git',
    args,
    cwd,
    inheritExcept: [...CREDENTIAL_ENV_NAMES, ...GIT_REPOSITORY_ENV_NAMES],
    extraEnv: {
      // No file CodeTinder reads or writes is in Git LFS.
      GIT_LFS_SKIP_SMUDGE: '1',
      ...(isInteractive ? {} : { GIT_TERMINAL_PROMPT: '0' }),
    },
    canAskInTerminal: isInteractive,
  }).pipe(Effect.mapError(() => new GitFailedError({ message: "couldn't run `git`" })));
  if (exitCode === 0) return stdout;
  // A remote's URL can hold a token.
  const complaint = stderr.trim().replaceAll(/:\/\/[^@/\s]+@/g, '://');
  return yield* new GitFailedError({
    message: complaint === '' ? `git ${args[0]} exited with ${exitCode}` : complaint,
  });
});
