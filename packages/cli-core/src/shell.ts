import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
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

export const DEFAULT_WINDOWS_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'] as const;

const pathDelimiter = (platform: NodeJS.Platform): string => (platform === 'win32' ? ';' : ':');

/**
 * `PATH` without the directories a pull request can put a program in: `npx` adds the
 * checkout's own `node_modules/.bin` ahead of everything, where its `git` or `npx` would be run.
 */
const isAbsoluteSearchDir = (dir: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === 'win32' ? /^(?:[A-Za-z]:[/\\]|\\\\)/.test(dir) : dir.startsWith('/');

const withoutProjectPrograms = (
  searchPath: string,
  platform: NodeJS.Platform = process.platform,
): string => {
  const separator = pathDelimiter(platform);
  return searchPath
    .split(separator)
    .filter(
      dir => isAbsoluteSearchDir(dir, platform) && !/[/\\]node_modules[/\\]\.bin[/\\]?$/.test(dir),
    )
    .join(separator);
};

const readConfigString = (name: string) =>
  Config.NonEmptyString(name).pipe(Config.option, Effect.orDie, Effect.map(Option.getOrUndefined));

const readEnvValue = (
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  isWindows: boolean,
): string | undefined => {
  const rawValue = isWindows
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === name.toUpperCase())?.[1]
    : env[name];
  const trimmed = rawValue?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

export const parseWindowsPathExtensions = (pathExt: string | undefined): readonly string[] => {
  if (pathExt === undefined) return DEFAULT_WINDOWS_PATHEXT;
  const parsed = [
    ...new Set(
      pathExt
        .split(';')
        .map(extension => extension.trim())
        .filter(extension => extension !== '')
        .map(extension => (extension.startsWith('.') ? extension : `.${extension}`).toUpperCase()),
    ),
  ];
  return parsed.length > 0 ? parsed : DEFAULT_WINDOWS_PATHEXT;
};

const programFileCandidates = (
  programName: string,
  platform: NodeJS.Platform,
  pathExtensions: readonly string[],
): readonly string[] => {
  if (platform !== 'win32') return [programName];
  const extensionSet = new Set(pathExtensions);
  const currentExtension = win32.extname(programName).toUpperCase();
  if (currentExtension !== '' && extensionSet.has(currentExtension)) return [programName];
  return pathExtensions.map(extension => `${programName}${extension.toLowerCase()}`);
};

/** Default directories where vendor CLI installers place binaries on each platform. */
export const vendorCliInstallDirs = ({
  platform = process.platform,
  home = homedir(),
  env = {},
}: {
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
} = {}): readonly string[] => {
  if (platform !== 'win32') {
    const resolvedHome = readEnvValue(env, 'HOME', false) ?? home;
    if (resolvedHome === '' || !isAbsoluteSearchDir(resolvedHome, platform)) return [];
    const normalizedHome = resolvedHome === '/' ? '' : resolvedHome.replace(/\/+$/u, '');
    return [`${normalizedHome}/.local/bin`, `${normalizedHome}/.grok/bin`];
  }
  const rawProfile = readEnvValue(env, 'USERPROFILE', true) ?? home;
  const userProfile = rawProfile.replace(/[\\/]+$/u, '');
  const rawLocalAppData =
    readEnvValue(env, 'LOCALAPPDATA', true) ??
    (userProfile === '' ? '' : `${userProfile}\\AppData\\Local`);
  const localAppData = rawLocalAppData.replace(/[\\/]+$/u, '');
  const candidates = [
    ...(userProfile === '' ? [] : [`${userProfile}\\.local\\bin`, `${userProfile}\\.grok\\bin`]),
    ...(localAppData === ''
      ? []
      : [`${localAppData}\\Programs\\OpenAI\\Codex\\bin`, `${localAppData}\\agy\\bin`]),
  ].filter(dir => isAbsoluteSearchDir(dir, platform));
  const seen = new Set<string>();
  return candidates.filter(dir => {
    const normalized = dir.toLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
};

/** Appends missing directories after `searchPath` entries so user-configured binaries always win. */
export const appendSearchDirs = (
  searchPath: string,
  extraDirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string => {
  const isWindows = platform === 'win32';
  const separator = pathDelimiter(platform);
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, '');
    return isWindows ? trimmed.toLowerCase() : trimmed;
  };
  const existingEntries =
    searchPath === '' ? [] : searchPath.split(separator).filter(dir => dir !== '');
  const present = new Set(existingEntries.map(normalize));
  const appended: string[] = [];
  for (const dir of extraDirs) {
    if (dir === '') continue;
    const normalized = normalize(dir);
    if (present.has(normalized)) continue;
    present.add(normalized);
    appended.push(dir);
  }
  return [...existingEntries, ...appended].join(separator);
};

const readSearchPath = Effect.fnUntraced(function* (platform: NodeJS.Platform) {
  const primary = yield* readConfigString('PATH');
  const raw =
    primary === undefined && platform === 'win32' ? yield* readConfigString('Path') : primary;
  return raw === undefined ? '' : withoutProjectPrograms(raw, platform);
});

export const readVendorCliInstallDirs = Effect.fn('shell.readVendorCliInstallDirs')(function* (
  platform: NodeJS.Platform = process.platform,
) {
  if (platform !== 'win32') {
    const homeEnv = yield* readConfigString('HOME');
    return vendorCliInstallDirs({
      platform,
      home: homedir(),
      env: homeEnv === undefined ? {} : { HOME: homeEnv },
    });
  }
  const userProfile = yield* readConfigString('USERPROFILE');
  const localAppData = yield* readConfigString('LOCALAPPDATA');
  return vendorCliInstallDirs({
    platform,
    home: homedir(),
    env: {
      ...(userProfile !== undefined && { USERPROFILE: userProfile }),
      ...(localAppData !== undefined && { LOCALAPPDATA: localAppData }),
    },
  });
});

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

export type FindProgramOptions = {
  readonly extraDirs?: readonly string[];
  readonly includeVendorDirs?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly searchPath?: string;
  readonly pathExt?: string;
};

/** Resolves `programName` on `PATH` (and optional fallback dirs), supporting POSIX execute bits and Windows `PATHEXT`. */
export const findProgram = Effect.fn('shell.findProgram')(function* (
  programName: string,
  {
    extraDirs = [],
    includeVendorDirs = false,
    platform = process.platform,
    searchPath,
    pathExt,
  }: FindProgramOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const isWindows = platform === 'win32';
  const baseSearchPath =
    searchPath === undefined
      ? yield* readSearchPath(platform)
      : withoutProjectPrograms(searchPath, platform);
  const vendorDirs = includeVendorDirs ? yield* readVendorCliInstallDirs(platform) : [];
  const effectivePath = appendSearchDirs(baseSearchPath, [...extraDirs, ...vendorDirs], platform);
  const dirs = effectivePath.split(pathDelimiter(platform)).filter(dir => dir !== '');
  const pathExtensions = isWindows
    ? parseWindowsPathExtensions(pathExt ?? (yield* readConfigString('PATHEXT')))
    : [];
  const candidates = programFileCandidates(programName, platform, pathExtensions);
  const joinPath = isWindows ? win32.join : posix.join;

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const candidatePath = joinPath(dir, candidate);
      const fileInfo = yield* fs.stat(candidatePath).pipe(Effect.option);
      if (Option.isNone(fileInfo)) continue;
      const { type, mode } = fileInfo.value;
      const isExecutable = type === 'File' && (isWindows || (mode & 0o111) !== 0);
      if (isExecutable) return Option.some(candidatePath);
    }
  }
  return Option.none<string>();
});

/** Whether `name` is a program on `PATH` (and optional fallback dirs), excluding checkout bins. */
export const isProgramInstalled = (name: string, options?: FindProgramOptions) =>
  findProgram(name, options).pipe(Effect.map(Option.isSome));

/** A child's environment: exactly `env`, or, for a tool we trust, ours without some names. */
type ChildEnvironment =
  | { readonly env: ChildEnv }
  | { readonly inheritExcept: readonly string[]; readonly extraEnv?: ChildEnv };

const pathEnvOverride = (
  searchPath: string,
  platform: NodeJS.Platform = process.platform,
): Readonly<Record<string, string | undefined>> => {
  if (searchPath === '') return {};
  if (platform === 'win32') return { Path: undefined, path: undefined, PATH: searchPath };
  return { PATH: searchPath };
};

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
  const cleanPath = pathEnvOverride(yield* readSearchPath(process.platform));
  return { ...dropEnv(CREDENTIAL_ENV_NAMES), ...cleanPath, ...extraEnv };
});

/**
 * Scrubbed tool environment with vendor CLI install directories appended to `PATH`, so freshly
 * installed CLIs resolve without restarting the shell and never shadow a user's own binary.
 */
export const cleanVendorToolEnv = Effect.fn('shell.cleanVendorToolEnv')(function* (
  extraEnv: Readonly<Record<string, string>> = {},
  {
    platform = process.platform,
    extraPathDirs = [],
  }: {
    readonly platform?: NodeJS.Platform;
    readonly extraPathDirs?: readonly string[];
  } = {},
) {
  const baseSearchPath = yield* readSearchPath(platform);
  const vendorDirs = yield* readVendorCliInstallDirs(platform);
  const effectivePath = appendSearchDirs(
    baseSearchPath,
    [...extraPathDirs, ...vendorDirs],
    platform,
  );
  return {
    ...dropEnv(CREDENTIAL_ENV_NAMES),
    ...pathEnvOverride(effectivePath, platform),
    ...extraEnv,
  };
});

const WINDOWS_SHELL_META_CHARS = /([()\]%!^"`<>&|;, *?[])/g;

// Escape dynamic arguments for both cmd.exe and the target's CommandLineToArgvW parsing.
const escapeWindowsShellArg = (argument: string): string => {
  const withEscapedQuotes = argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${withEscapedQuotes}"`.replace(WINDOWS_SHELL_META_CHARS, '^$1');
};

/**
 * Prepares a command for `ChildProcess.make`, wrapping Windows `.cmd`/`.bat` shims in a single
 * escaped `shell: true` command string to avoid Node `EINVAL` and `DEP0190`.
 */
export const prepareSpawnCommand = ({
  command,
  args,
  resolvedPath,
  platform = process.platform,
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly resolvedPath?: string;
  readonly platform?: NodeJS.Platform;
}): { readonly command: string; readonly args: readonly string[]; readonly shell: boolean } => {
  if (platform !== 'win32') return { command, args, shell: false };
  const target = resolvedPath ?? command;
  const extension = win32.extname(target).toLowerCase();
  const needsWindowsShell =
    extension === '.cmd' ||
    extension === '.bat' ||
    (resolvedPath === undefined && target.toLowerCase() === 'npx');
  if (!needsWindowsShell) return { command: target, args, shell: false };
  return {
    command: [target, ...args].map(escapeWindowsShellArg).join(' '),
    args: [],
    shell: true,
  };
};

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
  platform = process.platform,
  ...environment
}: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly stdin?: string;
  /** Lets it read the keyboard itself, as `ssh` does for a passphrase: only our own process group may. */
  readonly canAskInTerminal?: boolean;
  readonly platform?: NodeJS.Platform;
} & ChildEnvironment) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cleanPath =
    'env' in environment ? {} : pathEnvOverride(yield* readSearchPath(platform), platform);
  const spawnEnv =
    'env' in environment
      ? environmentOptions(environment)
      : {
          env: { ...dropEnv(environment.inheritExcept), ...cleanPath, ...environment.extraEnv },
          extendEnv: true,
        };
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
