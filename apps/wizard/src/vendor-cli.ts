import { tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  AGY_INSTALLER_POSIX_URL,
  AGY_INSTALLER_WINDOWS_URL,
  CLAUDE_INSTALLER_POSIX_URL,
  CLAUDE_INSTALLER_WINDOWS_URL,
  CODEX_CLI_PACKAGE,
  CREDENTIAL_ENV_NAMES,
  findProgram,
  GROK_CLI_PACKAGE,
  runCaptured,
  userError,
} from '@codetinder/cli-core';
import { AGENT_PROVIDERS, type AgentName } from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import { withSpinner } from './spinner';

/** A program and its arguments, run directly (or wrapped on Windows for `.cmd` shims). */
export type CommandSpec = {
  readonly command: string;
  readonly args: readonly string[];
  /** Where the program was found, for Windows to run a `.cmd` shim safely. */
  readonly resolvedPath?: string;
};

/** One step of a vendor's installer, with what its environment adds to ours (credentials dropped). */
export type InstallStep = CommandSpec & { readonly extraEnv: Readonly<Record<string, string>> };

/** An agent whose subscription login renews itself, so GitHub Actions needs one of its own. */
export type RotatingAgent = Exclude<AgentName, 'claude'>;

/** What the developer picks when an agent's CLI isn't on this computer. */
export type MissingCliChoice = 'temporary' | 'install-claude' | 'paste-token' | 'api-key';

/** How each agent signs in, run by its developer and as a login of CI's own. */
export const VENDOR_LOGINS: Readonly<
  Record<AgentName, CommandSpec & { readonly loginCommand: string }>
> = {
  claude: { loginCommand: 'claude setup-token', command: 'claude', args: ['setup-token'] },
  codex: { loginCommand: 'codex login', command: 'codex', args: ['login'] },
  grok: { loginCommand: 'grok login', command: 'grok', args: ['login'] },
  agy: { loginCommand: 'agy acp --login', command: 'agy', args: ['acp', '--login'] },
};

const NPX_PACKAGES: Readonly<Record<Exclude<RotatingAgent, 'agy'>, string>> = {
  codex: CODEX_CLI_PACKAGE,
  grok: GROK_CLI_PACKAGE,
};

const INSTALL_TIMEOUT = '5 minutes';

/** Placeholder for the folder that only exists while a sign-in runs. */
const TEMPORARY_FOLDER = '<temp-dir>';

const pathOf = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

/** `npx` running a vendor's package from a cache that is deleted with the sign-in's folder. */
export const npxLoginCommand = (
  agent: Exclude<RotatingAgent, 'agy'>,
  npmCache: string,
): CommandSpec => {
  const { command, args } = VENDOR_LOGINS[agent];
  return {
    command: 'npx',
    args: [
      '--yes',
      `--cache=${npmCache}`,
      `--package=${NPX_PACKAGES[agent]}`,
      '--',
      command,
      ...args,
    ],
  };
};

/**
 * Google's installer, putting `agy` in `installDir` with a home of its own there, so neither its
 * staging files nor any shell profile edit reach the developer's real home.
 */
export const agyTemporaryInstall = ({
  installDir,
  platform = process.platform,
}: {
  readonly installDir: string;
  readonly platform?: NodeJS.Platform;
}) => {
  const { join } = pathOf(platform);
  const binDir = join(installDir, 'bin');
  const installHome = join(installDir, 'home');
  if (platform !== 'win32') {
    const script = join(installDir, 'agy-install.sh');
    const extraEnv = { HOME: installHome };
    return {
      directories: [installHome],
      binary: join(binDir, 'agy'),
      steps: [
        {
          command: 'curl',
          args: ['--proto', '=https', '-fsSL', AGY_INSTALLER_POSIX_URL, '-o', script],
          extraEnv,
        },
        { command: 'bash', args: [script, '--dir', binDir], extraEnv },
      ] satisfies readonly InstallStep[],
    };
  }
  const installLocalAppData = join(installDir, 'localappdata');
  const script = join(installDir, 'agy-install.ps1');
  const extraEnv = {
    HOME: installHome,
    USERPROFILE: installHome,
    LOCALAPPDATA: installLocalAppData,
  };
  return {
    directories: [installHome, installLocalAppData],
    binary: join(binDir, 'agy.exe'),
    steps: [
      {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          // The path reaches PowerShell as a variable, never as text it would parse.
          `[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri '${AGY_INSTALLER_WINDOWS_URL}' -OutFile $env:CODETINDER_INSTALL_SCRIPT`,
        ],
        extraEnv: { ...extraEnv, CODETINDER_INSTALL_SCRIPT: script },
      },
      {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '--dir',
          binDir,
          // Keep `agy.exe install` from writing the deleted temp dir to HKCU PATH or shell aliases.
          '--skip-path',
          '--skip-aliases',
        ],
        extraEnv,
      },
    ] satisfies readonly InstallStep[],
  };
};

/** Anthropic's official installer, for the developer's own user and their real home. */
export const claudeInstallCommand = (platform: NodeJS.Platform = process.platform): InstallStep =>
  platform === 'win32'
    ? {
        command: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `irm ${CLAUDE_INSTALLER_WINDOWS_URL} | iex`,
        ],
        extraEnv: {},
      }
    : {
        command: 'bash',
        args: ['-o', 'pipefail', '-c', `curl -fsSL ${CLAUDE_INSTALLER_POSIX_URL} | bash`],
        extraEnv: {},
      };

const CLAUDE_INSTALL_DIRS: Readonly<Record<'posix' | 'win32', string>> = {
  posix: '~/.local/bin',
  win32: String.raw`%USERPROFILE%\.local\bin`,
};

const claudeInstallDir = (platform: NodeJS.Platform) =>
  CLAUDE_INSTALL_DIRS[platform === 'win32' ? 'win32' : 'posix'];

/** A command as it would be typed, quoting the arguments a shell would split. */
const formatCommand = ({ command, args }: CommandSpec): string =>
  [command, ...args]
    .map(argument => (/[\s|;&]/.test(argument) ? `"${argument}"` : argument))
    .join(' ');

const indented = (lines: readonly string[]) => lines.map(line => `  ${line}`).join('\n');

/** The exact commands behind a missing CLI's recovery on `platform`, and where they leave things. */
export const missingCliDetails = (
  agent: AgentName,
  platform: NodeJS.Platform = process.platform,
): string => {
  const { join } = pathOf(platform);
  const { shortName } = AGENT_PROVIDERS[agent];
  const noAdmin = platform === 'win32' ? 'administrator rights' : 'sudo';
  if (agent === 'claude') {
    return [
      "CodeTinder runs Anthropic's official installer:",
      '',
      indented([formatCommand(claudeInstallCommand(platform))]),
      '',
      `It installs Claude Code in ${claudeInstallDir(platform)} for your user only, needs no ${noAdmin}, and runs without your CodeTinder credentials or agent API keys in its environment. Then CodeTinder runs \`claude setup-token\` to sign you in.`,
    ].join('\n');
  }
  if (agent === 'agy') {
    const installDir = join(TEMPORARY_FOLDER, 'agy-install');
    const { steps, binary } = agyTemporaryInstall({ installDir, platform });
    const scriptNote =
      platform === 'win32'
        ? [
            '',
            `CODETINDER_INSTALL_SCRIPT is ${join(installDir, 'agy-install.ps1')}, where the installer is saved.`,
          ]
        : [];
    return [
      'CodeTinder runs:',
      '',
      indented([
        ...steps.map(formatCommand),
        formatCommand({ command: binary, args: VENDOR_LOGINS.agy.args }),
      ]),
      ...scriptNote,
      '',
      `Google's installer puts ${shortName} in a temporary folder with a home of its own, so your settings stay untouched. It needs no ${noAdmin} and runs without your CodeTinder credentials or agent API keys in its environment. CodeTinder deletes the folder, the download and its sign-in files once your login is encrypted.`,
    ].join('\n');
  }
  return [
    'CodeTinder runs:',
    '',
    indented([formatCommand(npxLoginCommand(agent, join(TEMPORARY_FOLDER, 'npm-cache')))]),
    '',
    `npx downloads ${shortName} into a temporary folder and runs it without your CodeTinder credentials or agent API keys in its environment. Nothing is installed. CodeTinder deletes the folder, the download and its sign-in files once your login is encrypted.`,
  ].join('\n');
};

type RecoveryPrompt = {
  readonly intro: string;
  /** The recommended choice first; "Show details" goes after it. */
  readonly choices: readonly [
    { readonly title: string; readonly value: MissingCliChoice },
    ...{ readonly title: string; readonly value: MissingCliChoice }[],
  ];
};

const recoveryPrompt = (agent: AgentName): RecoveryPrompt => {
  const apiKey = { title: 'Use an API key instead', value: 'api-key' } as const;
  if (agent === 'claude') {
    return {
      intro:
        "Claude Code isn't installed on this computer yet. CodeTinder can install it using Anthropic's official installer and sign you in.",
      choices: [
        { title: 'Install Claude Code and sign in', value: 'install-claude' },
        { title: 'Paste a token I already have', value: 'paste-token' },
        apiKey,
      ],
    };
  }
  const { shortName } = AGENT_PROVIDERS[agent];
  return {
    intro: `${shortName} isn't installed on this computer. CodeTinder can run a temporary copy just for this sign-in and delete it afterwards.`,
    choices: [{ title: 'Continue', value: 'temporary' }, apiKey],
  };
};

/**
 * What to do about an agent CLI that isn't installed, asked in plain words; the commands behind it
 * only when the developer asks. Nothing runs here.
 */
export const chooseMissingCliSetup = Effect.fn('vendorCli.chooseMissingCliSetup')(function* (
  agent: AgentName,
  platform: NodeJS.Platform = process.platform,
) {
  const {
    intro,
    choices: [recommended, ...others],
  } = recoveryPrompt(agent);
  const message = 'How do you want to continue?';
  yield* Console.log(`\n${intro}\n`);
  const firstChoice = yield* Prompt.Select<MissingCliChoice | 'details'>({
    message,
    choices: [recommended, { title: 'Show details', value: 'details' }, ...others],
  });
  if (firstChoice !== 'details') return firstChoice;
  yield* Console.log(`\n${missingCliDetails(agent, platform)}\n`);
  return yield* Prompt.Select<MissingCliChoice>({ message, choices: [recommended, ...others] });
});

/** Runs an installer's steps in order under a spinner, its environment without our credentials. */
const runInstaller = Effect.fn('vendorCli.runInstaller')(function* ({
  message,
  steps,
  cwd,
  failure,
  platform,
}: {
  readonly message: string;
  readonly steps: readonly InstallStep[];
  readonly cwd: string;
  /** How a failure starts, for the developer to read. */
  readonly failure: string;
  readonly platform: NodeJS.Platform;
}) {
  const runStep = Effect.fnUntraced(function* ({ command, args, extraEnv }: InstallStep) {
    const { exitCode, stderr } = yield* runCaptured({
      command,
      args,
      cwd,
      platform,
      inheritExcept: CREDENTIAL_ENV_NAMES,
      extraEnv,
    }).pipe(
      Effect.mapError(() =>
        userError(`${failure}: \`${command}\` couldn't start. Nothing was set.`),
      ),
    );
    if (exitCode === 0) return;
    const lastLine = stderr.trim().split('\n').at(-1) ?? '';
    return yield* userError(
      `${failure}: \`${command}\` exited with ${exitCode}${lastLine === '' ? '' : ` (${lastLine})`}. Nothing was set.`,
    );
  });
  yield* withSpinner(
    message,
    Effect.forEach(steps, runStep, { discard: true }).pipe(
      Effect.timeoutOrElse({
        duration: INSTALL_TIMEOUT,
        orElse: () =>
          userError(`${failure}: it took longer than ${INSTALL_TIMEOUT}. Nothing was set.`),
      }),
    ),
  );
});

/** Downloads `agy` into `installDir`, which goes with the sign-in's folder; returns the binary. */
export const downloadTemporaryAgy = Effect.fn('vendorCli.downloadTemporaryAgy')(function* (
  installDir: string,
  platform: NodeJS.Platform = process.platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const { directories, steps, binary } = agyTemporaryInstall({ installDir, platform });
  yield* Effect.forEach(
    [installDir, ...directories],
    directory => fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
    { discard: true },
  ).pipe(Effect.orDie);
  const failure = "Couldn't download a temporary copy of Antigravity";
  yield* runInstaller({
    message: 'Downloading a temporary copy of Antigravity...',
    steps,
    cwd: installDir,
    failure,
    platform,
  });
  if (!(yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* userError(
      `${failure}: its installer didn't create \`${pathOf(platform).basename(binary)}\`. Nothing was set.`,
    );
  }
  return binary;
});

/**
 * The program a temporary sign-in runs, ready inside `root`: `npx` from a cache there, or `agy`
 * downloaded there. All of it goes when `root` does.
 */
export const prepareTemporaryLogin = Effect.fn('vendorCli.prepareTemporaryLogin')(function* (
  agent: RotatingAgent,
  root: string,
  platform: NodeJS.Platform = process.platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const { join } = pathOf(platform);
  if (agent === 'agy') {
    const binary = yield* downloadTemporaryAgy(join(root, 'agy-install'), platform);
    const agyStep: InstallStep = { command: binary, args: VENDOR_LOGINS.agy.args, extraEnv: {} };
    return agyStep;
  }
  const npmCache = join(root, 'npm-cache');
  const npmLogs = join(root, 'npm-logs');
  yield* Effect.forEach(
    [npmCache, npmLogs],
    directory => fs.makeDirectory(directory, { mode: 0o700 }),
    { discard: true },
  ).pipe(Effect.orDie);
  // Stop npm from walking up into a shared parent dir (like /tmp/node_modules) when resolving `--package`.
  yield* fs.writeFileString(join(root, 'package.json'), '{}\n', { mode: 0o600 }).pipe(Effect.orDie);
  const npx = yield* findProgram('npx', { includeVendorDirs: true, platform });
  const npxStep: InstallStep = {
    ...npxLoginCommand(agent, npmCache),
    ...(Option.isSome(npx) && { resolvedPath: npx.value }),
    extraEnv: { NPM_CONFIG_LOGS_DIR: npmLogs },
  };
  return npxStep;
});

/** Installs Claude Code with Anthropic's installer and returns where `claude` now is. */
export const installClaudeCode = Effect.fn('vendorCli.installClaudeCode')(function* (
  platform: NodeJS.Platform = process.platform,
) {
  yield* runInstaller({
    message: 'Installing Claude Code...',
    steps: [claudeInstallCommand(platform)],
    cwd: tmpdir(),
    failure: "Couldn't install Claude Code",
    platform,
  });
  const installed = yield* findProgram('claude', { includeVendorDirs: true, platform });
  if (Option.isNone(installed)) {
    return yield* userError(
      `Claude Code's installer finished, but \`claude\` wasn't found in ${claudeInstallDir(platform)} or your PATH. Nothing was set.`,
    );
  }
  return installed.value;
});
