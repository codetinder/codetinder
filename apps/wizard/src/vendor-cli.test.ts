import { CREDENTIAL_ENV_NAMES } from '@codetinder/cli-core';
import {
  consoleText,
  endedProcess,
  testLayer,
  typingTerminal,
  withEnv,
} from '@codetinder/cli-core/testing';
import { AGENT_NAMES } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import type * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as PlatformError from 'effect/PlatformError';
import type * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as TestClock from 'effect/testing/TestClock';
import { type Ran, recordCommand } from './test-support';
import {
  agyTemporaryInstall,
  claudeInstallCommand,
  downloadTemporaryAgy,
  installClaudeCode,
  missingCliDetails,
  npxLoginCommand,
} from './vendor-cli';

const POSIX_PLATFORMS = ['darwin', 'linux'] as const;

describe('temporary and permanent installs', () => {
  it('runs Codex and Grok through npx from a cache of the sign-in, Grok pinned', () => {
    assert.deepStrictEqual(npxLoginCommand('grok', '/tmp/login/npm-cache'), {
      command: 'npx',
      args: [
        '--yes',
        '--cache=/tmp/login/npm-cache',
        '--package=@xai-official/grok@1.0.100',
        '--',
        'grok',
        'login',
      ],
    });
    assert.deepStrictEqual(npxLoginCommand('codex', '/tmp/login/npm-cache').args, [
      '--yes',
      '--cache=/tmp/login/npm-cache',
      '--package=@openai/codex',
      '--',
      'codex',
      'login',
    ]);
  });

  it('downloads Antigravity with a home of its own inside the temporary folder on macOS and Linux', () => {
    for (const platform of POSIX_PLATFORMS) {
      const home = { HOME: '/tmp/login/agy-install/home' };
      assert.deepStrictEqual(
        agyTemporaryInstall({ installDir: '/tmp/login/agy-install', platform }),
        {
          directories: ['/tmp/login/agy-install/home'],
          binary: '/tmp/login/agy-install/bin/agy',
          steps: [
            {
              command: 'curl',
              args: [
                '--proto',
                '=https',
                '-fsSL',
                'https://antigravity.google/cli/install.sh',
                '-o',
                '/tmp/login/agy-install/agy-install.sh',
              ],
              extraEnv: home,
            },
            {
              command: 'bash',
              args: [
                '/tmp/login/agy-install/agy-install.sh',
                '--dir',
                '/tmp/login/agy-install/bin',
              ],
              extraEnv: home,
            },
          ],
        },
      );
    }
  });

  it('downloads Antigravity on Windows with its profile and local app data inside the temporary folder', () => {
    const installDir = String.raw`C:\Temp\login\agy-install`;
    const isolated = {
      HOME: String.raw`C:\Temp\login\agy-install\home`,
      USERPROFILE: String.raw`C:\Temp\login\agy-install\home`,
      LOCALAPPDATA: String.raw`C:\Temp\login\agy-install\localappdata`,
    };
    const script = String.raw`C:\Temp\login\agy-install\agy-install.ps1`;
    assert.deepStrictEqual(agyTemporaryInstall({ installDir, platform: 'win32' }), {
      directories: [isolated.HOME, isolated.LOCALAPPDATA],
      binary: String.raw`C:\Temp\login\agy-install\bin\agy.exe`,
      steps: [
        {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri 'https://antigravity.google/cli/install.ps1' -OutFile $env:CODETINDER_INSTALL_SCRIPT",
          ],
          extraEnv: { ...isolated, CODETINDER_INSTALL_SCRIPT: script },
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
            String.raw`C:\Temp\login\agy-install\bin`,
            '--skip-path',
            '--skip-aliases',
          ],
          extraEnv: isolated,
        },
      ],
    });
  });

  it("runs Anthropic's installer in the developer's own home on every platform", () => {
    for (const platform of POSIX_PLATFORMS) {
      assert.deepStrictEqual(claudeInstallCommand(platform), {
        command: 'bash',
        args: ['-o', 'pipefail', '-c', 'curl -fsSL https://claude.ai/install.sh | bash'],
        extraEnv: {},
      });
    }
    assert.deepStrictEqual(claudeInstallCommand('win32'), {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        'irm https://claude.ai/install.ps1 | iex',
      ],
      extraEnv: {},
    });
  });
});

describe('the details of a missing CLI', () => {
  it('name the exact commands and where they leave things, on each platform', () => {
    const expected = {
      claude: {
        posix: [
          'bash -o pipefail -c "curl -fsSL https://claude.ai/install.sh | bash"',
          '~/.local/bin',
          'no sudo',
        ],
        win32: [
          'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"',
          String.raw`%USERPROFILE%\.local\bin`,
          'no administrator rights',
        ],
      },
      codex: {
        posix: [
          'npx --yes --cache=<temp-dir>/npm-cache --package=@openai/codex -- codex login',
          'deletes the folder',
        ],
        win32: [
          String.raw`npx --yes --cache=<temp-dir>\npm-cache --package=@openai/codex -- codex login`,
          'deletes the folder',
        ],
      },
      grok: {
        posix: ['--package=@xai-official/grok@1.0.100 -- grok login', 'deletes the folder'],
        win32: ['--package=@xai-official/grok@1.0.100 -- grok login', 'deletes the folder'],
      },
      agy: {
        posix: [
          'curl --proto =https -fsSL https://antigravity.google/cli/install.sh -o <temp-dir>/agy-install/agy-install.sh',
          'bash <temp-dir>/agy-install/agy-install.sh --dir <temp-dir>/agy-install/bin',
          '<temp-dir>/agy-install/bin/agy acp --login',
          'no sudo',
          'deletes the folder',
        ],
        win32: [
          '-OutFile $env:CODETINDER_INSTALL_SCRIPT',
          String.raw`CODETINDER_INSTALL_SCRIPT is <temp-dir>\agy-install\agy-install.ps1`,
          String.raw`-ExecutionPolicy Bypass -File <temp-dir>\agy-install\agy-install.ps1 --dir <temp-dir>\agy-install\bin --skip-path --skip-aliases`,
          String.raw`<temp-dir>\agy-install\bin\agy.exe acp --login`,
          'no administrator rights',
          'deletes the folder',
        ],
      },
    } as const;
    for (const agent of AGENT_NAMES) {
      for (const platform of [...POSIX_PLATFORMS, 'win32'] as const) {
        const details = missingCliDetails(agent, platform);
        for (const text of expected[agent][platform === 'win32' ? 'win32' : 'posix']) {
          assert.include(details, text, `${agent} on ${platform}`);
        }
        assert.notInclude(details, '—');
        assert.include(details, 'without your CodeTinder credentials or agent API keys');
      }
    }
  });
});

/** A process that never ends, as a stalled download is. */
const hangingProcess = () =>
  ChildProcessSpawner.makeHandle({
    ...endedProcess({}),
    exitCode: Effect.never,
    exitStatus: Effect.never,
  });

/**
 * Runs `effect` with each command recorded and answered by `answer`, in a home of the test's own,
 * and with the clock moved on by `elapsed` while it runs.
 */
const withRecordedCommands = Effect.fn(function* <A, E, R>(
  effect: (home: string) => Effect.Effect<A, E, R>,
  answer: (
    command: ChildProcess.StandardCommand,
    home: string,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
  elapsed?: Duration.Input,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const machine = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-machine-' });
  const home = path.join(machine, 'home');
  const ran: Ran[] = [];
  const spawn = Effect.fn(function* (command: ChildProcess.Command) {
    if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
    ran.push(yield* recordCommand(command));
    return yield* answer(command, home);
  });
  const { layer: terminalLayer } = yield* typingTerminal([]);
  const fiber = yield* effect(home).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
        terminalLayer,
        withEnv({ PATH: path.join(machine, 'bin'), HOME: home, OPENAI_API_KEY: 'api-key-secret' }),
      ),
    ),
    Effect.exit,
    Effect.forkChild,
  );
  if (elapsed !== undefined) yield* TestClock.adjust(elapsed);
  const exit = yield* Fiber.join(fiber);
  return { exit, failure: JSON.stringify(exit), ran, home, output: yield* consoleText };
}, Effect.provide(testLayer()));

describe('installing', () => {
  it.effect('fails plainly when a step exits non-zero, cannot start, or stalls', () =>
    Effect.gen(function* () {
      for (const [answer, says, elapsed] of [
        [
          () => Effect.succeed(endedProcess({ exitCode: 22, stderr: 'curl: (22) 404\n' })),
          "Couldn't install Claude Code: `bash` exited with 22 (curl: (22) 404). Nothing was set.",
        ],
        [
          () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: 'NotFound',
                module: 'ChildProcess',
                method: 'spawn',
              }),
            ),
          "Couldn't install Claude Code: `bash` couldn't start. Nothing was set.",
        ],
        [
          () => Effect.succeed(hangingProcess()),
          "Couldn't install Claude Code: it took longer than 5 minutes. Nothing was set.",
          '5 minutes',
        ],
      ] as const) {
        const { failure, ran, output } = yield* withRecordedCommands(
          () => installClaudeCode('linux'),
          answer,
          elapsed,
        );
        assert.include(failure, says);
        assert.include(output, 'Installing Claude Code...');
        assert.lengthOf(ran, 1);
        assert.notInclude(failure, 'api-key-secret');
      }
    }),
  );

  it.effect('returns the installed `claude` from ~/.local/bin, its installer scrubbed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { exit, ran } = yield* withRecordedCommands(
        () => installClaudeCode('linux'),
        () => Effect.succeed(endedProcess({})),
      );
      assert.include(JSON.stringify(exit), "`claude` wasn't found in ~/.local/bin or your PATH");
      for (const name of CREDENTIAL_ENV_NAMES) assert.isUndefined(ran[0]?.env[name]);

      const installed = yield* withRecordedCommands(
        () => installClaudeCode('linux'),
        (_command, installHome) =>
          Effect.gen(function* () {
            const vendorBin = `${installHome}/.local/bin`;
            yield* fs.makeDirectory(vendorBin, { recursive: true });
            yield* fs.writeFileString(`${vendorBin}/claude`, '#!/bin/sh\n', { mode: 0o755 });
            return endedProcess({});
          }).pipe(Effect.orDie),
      );
      assert.deepStrictEqual(installed.exit, Exit.succeed(`${installed.home}/.local/bin/claude`));
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect('stops a temporary Antigravity download at the first failing step', () =>
    Effect.gen(function* () {
      const { failure, ran } = yield* withRecordedCommands(
        home => downloadTemporaryAgy(`${home}/agy-install`, 'linux'),
        ({ command }) =>
          Effect.succeed(
            endedProcess(command === 'curl' ? { exitCode: 6, stderr: 'curl: (6) no host\n' } : {}),
          ),
      );
      assert.include(
        failure,
        "Couldn't download a temporary copy of Antigravity: `curl` exited with 6 (curl: (6) no host). Nothing was set.",
      );
      assert.deepStrictEqual(
        ran.map(({ line }) => line.split(' ')[0]),
        ['curl'],
      );
    }),
  );
});
