import { assert, describe, it } from '@effect/vitest';
import * as ByteSize from 'effect/ByteSize';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as PlatformError from 'effect/PlatformError';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Schema from 'effect/Schema';
import {
  appendSearchDirs,
  CREDENTIAL_ENV_NAMES,
  cleanToolEnv,
  cleanVendorToolEnv,
  developerGit,
  findProgram,
  isProgramInstalled,
  makeProjectSandbox,
  OUTPUT_TAIL,
  parseWindowsPathExtensions,
  prepareSpawnCommand,
  projectCommands,
  runCaptured,
  runProjectCommand,
  vendorCliInstallDirs,
} from './shell';
import { endedProcess, JOB_SECRETS, testLayer } from './testing';

const EnvSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));

const runIn = Effect.fn(function* (command: string, targetFiles?: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const sandbox = yield* makeProjectSandbox(root);
  const result = yield* runProjectCommand({
    sandbox,
    command,
    ...(targetFiles === undefined ? {} : { targetFiles }),
  });
  return { ...result, sandbox };
});

const PRINT_ENV = `node -e 'console.log(JSON.stringify(process.env))'`;

const hostPath = process.env.PATH ?? '';
const isSystemDir = (dir: string) => dir.startsWith('/') && !dir.endsWith('/node_modules/.bin');

describe('runProjectCommand', () => {
  it.live("gives the project's code no credential, token or host home", () =>
    Effect.gen(function* () {
      const { outputTail, sandbox } = yield* runIn(PRINT_ENV);
      const env = yield* Schema.decodeEffect(EnvSchema)(outputTail);
      const shellOwn = ['PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING'];
      assert.deepStrictEqual(
        Object.keys(env)
          .filter(name => !shellOwn.includes(name))
          .toSorted(),
        ['CI', 'HOME', 'LANG', 'NODE_ENV', 'PATH', 'PNPM_HOME'],
      );
      assert.strictEqual(env.CI, 'true');
      assert.strictEqual(env.HOME, sandbox.home);
      for (const secret of Object.values(JOB_SECRETS)) assert.notInclude(outputTail, secret);
    }).pipe(
      Effect.scoped,
      Effect.provide(testLayer({ HOME: '/host/home', NODE_ENV: 'test', PNPM_HOME: '/pnpm' })),
    ),
  );

  it.live('names the files under test as variables, whatever they are called', () =>
    Effect.gen(function* () {
      const file = 'src/$(touch pwned)/"; touch pwned; a b.ts';
      const one = yield* runIn(
        `printf '%s\\n%s' "$CODETINDER_TARGET_FILE" "$CODETINDER_TARGET_FILES"`,
        [file],
      );
      assert.strictEqual(one.outputTail, `${file}\n${JSON.stringify([file])}`);

      const two = yield* runIn(
        `printf '%s|%s' "\${CODETINDER_TARGET_FILE-unset}" "$CODETINDER_TARGET_FILES"`,
        [file, 'b.ts'],
      );
      assert.strictEqual(two.outputTail, `unset|${JSON.stringify([file, 'b.ts'])}`);

      const none = yield* runIn(
        `printf '%s|%s' "\${CODETINDER_TARGET_FILE-unset}" "\${CODETINDER_TARGET_FILES-unset}"`,
      );
      assert.strictEqual(none.outputTail, 'unset|unset');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live("runs no program from the checkout's own node_modules", () =>
    Effect.gen(function* () {
      const { outputTail } = yield* runIn('echo "$PATH"');
      assert.strictEqual(outputTail, hostPath.split(':').filter(isSystemDir).join(':'));
      assert.notInclude(outputTail, '/checkout/node_modules/.bin');
    }).pipe(
      Effect.scoped,
      Effect.provide(
        testLayer({ PATH: `/checkout/node_modules/.bin:node_modules/.bin:.:${hostPath}` }),
      ),
    ),
  );

  it.live('keeps the exit code and the whole lines at the end of the output', () =>
    Effect.gen(function* () {
      const { exitCode, outputTail } = yield* runIn(
        `node -e 'for (let i = 0; i < 20000; i++) console.log("line " + i)'; echo last >&2; exit 3`,
      );
      assert.strictEqual(exitCode, 3);
      const lines = outputTail.split('\n');
      assert.strictEqual(lines.length, OUTPUT_TAIL.lines);
      assert.isTrue(lines.every(line => /^(?:line \d+|last)$/.test(line)));
      assert.include(lines, 'line 19999');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});

describe('cleanToolEnv', () => {
  it.effect('drops every credential env var and strips project node_modules/.bin from PATH', () =>
    Effect.gen(function* () {
      const env = yield* cleanToolEnv({ CUSTOM_FLAG: '1' });
      for (const name of CREDENTIAL_ENV_NAMES) {
        assert.isTrue(Object.hasOwn(env, name));
        assert.isUndefined(env[name]);
      }
      assert.strictEqual(env.PATH, hostPath.split(':').filter(isSystemDir).join(':'));
      assert.strictEqual(env.CUSTOM_FLAG, '1');
    }).pipe(
      Effect.provide(
        testLayer({ PATH: `/checkout/node_modules/.bin:node_modules/.bin:.:${hostPath}` }),
      ),
    ),
  );
});

describe('developerGit', () => {
  it.effect(
    'drops credential and repository-override env vars and redacts URL credentials in stderr',
    () =>
      Effect.gen(function* () {
        const seenEnv: (Readonly<Record<string, string | undefined>> | undefined)[] = [];
        const spawner = ChildProcessSpawner.make(command => {
          if (ChildProcess.isStandardCommand(command)) seenEnv.push(command.options.env);
          return Effect.succeed(
            endedProcess({
              exitCode: 128,
              stderr: `fatal: repository '${['https://', 'x-access-token', ':tok@github.com/acme/app.git/'].join('')}' not found\n`,
            }),
          );
        });
        const error = yield* developerGit('/tmp', ['fetch', 'origin']).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.flip,
        );
        assert.strictEqual(error._tag, 'GitFailedError');
        assert.strictEqual(
          error.message,
          "fatal: repository 'https://github.com/acme/app.git/' not found",
        );
        const childEnv = seenEnv[0];
        assert.isDefined(childEnv);
        for (const name of [...CREDENTIAL_ENV_NAMES, 'GIT_DIR', 'GIT_WORK_TREE']) {
          assert.isTrue(Object.hasOwn(childEnv, name));
          assert.isUndefined(childEnv[name]);
        }
        assert.strictEqual(childEnv.GIT_LFS_SKIP_SMUDGE, '1');
        assert.strictEqual(childEnv.GIT_TERMINAL_PROMPT, '0');
      }).pipe(Effect.provide(testLayer())),
  );
});

describe('projectCommands', () => {
  const baseConfig = {
    version: 1 as const,
    install: 'pnpm install --frozen-lockfile',
    test: 'pnpm test',
    proposal: 'pull-request' as const,
    tone: 'plain' as const,
  };

  it.live('omits optional test and format when absent and pins ad-hoc commands via pin()', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${root}/pnpm-lock.yaml`, '');
      yield* fs.writeFileString(
        `${root}/package.json`,
        JSON.stringify({ packageManager: 'pnpm@12.4.1' }),
      );
      const { test: _test, ...withoutTestConfig } = baseConfig;
      const minimal = yield* projectCommands(root, withoutTestConfig);
      assert.isUndefined(minimal.test);
      assert.isUndefined(minimal.format);
      const pinnedAdHoc = minimal.pin('pnpm test src/foo.test.ts');
      assert.include(pinnedAdHoc, 'pnpm@12.4.1');
      assert.include(pinnedAdHoc, 'pnpm test src/foo.test.ts');

      const withBoth = yield* projectCommands(root, {
        ...baseConfig,
        format: 'pnpm biome format --write',
      });
      assert.include(withBoth.test ?? '', 'pnpm test');
      assert.include(withBoth.format ?? '', 'pnpm biome format --write');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});

const fakeWindowsFs = (files: ReadonlySet<string>) => {
  const normalizedFiles = new Set([...files].map(file => file.toLowerCase()));
  return Layer.succeed(
    FileSystem.FileSystem,
    FileSystem.makeNoop({
      stat: filePath => {
        if (!normalizedFiles.has(filePath.toLowerCase())) {
          return Effect.fail(
            PlatformError.systemError({
              _tag: 'NotFound',
              module: 'FileSystem',
              method: 'stat',
              pathOrDescriptor: filePath,
            }),
          );
        }
        return Effect.succeed({
          type: 'File',
          mtime: Option.none(),
          atime: Option.none(),
          birthtime: Option.none(),
          dev: 0,
          ino: Option.none(),
          mode: 0,
          nlink: Option.none(),
          uid: Option.none(),
          gid: Option.none(),
          rdev: Option.none(),
          size: ByteSize.bytes(0),
          blksize: Option.none(),
          blocks: Option.none(),
        });
      },
    }),
  );
};

describe('vendorCliInstallDirs and appendSearchDirs', () => {
  it('computes POSIX and Windows vendor install directories with env overrides', () => {
    assert.deepStrictEqual(
      vendorCliInstallDirs({ platform: 'linux', home: '/fallback', env: { HOME: '/host/home/' } }),
      ['/host/home/.local/bin', '/host/home/.grok/bin'],
    );
    assert.deepStrictEqual(
      vendorCliInstallDirs({
        platform: 'linux',
        home: '/fallback',
        env: { HOME: 'relative/home' },
      }),
      [],
    );
    assert.deepStrictEqual(
      vendorCliInstallDirs({
        platform: 'win32',
        home: 'C:\\Profile\\fallback',
        env: { userprofile: 'C:\\Profile\\dev\\', LocalAppData: 'D:\\Local\\' },
      }),
      [
        'C:\\Profile\\dev\\.local\\bin',
        'C:\\Profile\\dev\\.grok\\bin',
        'D:\\Local\\Programs\\OpenAI\\Codex\\bin',
        'D:\\Local\\agy\\bin',
      ],
    );
    assert.deepStrictEqual(
      vendorCliInstallDirs({ platform: 'win32', home: 'C:\\Profile\\dev', env: {} }),
      [
        'C:\\Profile\\dev\\.local\\bin',
        'C:\\Profile\\dev\\.grok\\bin',
        'C:\\Profile\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
        'C:\\Profile\\dev\\AppData\\Local\\agy\\bin',
      ],
    );
  });

  it('appends missing dirs after existing entries without duplicating normalized paths', () => {
    assert.strictEqual(
      appendSearchDirs(
        '/usr/bin:/host/home/.local/bin/',
        ['/host/home/.local/bin', '/opt/bin'],
        'linux',
      ),
      '/usr/bin:/host/home/.local/bin/:/opt/bin',
    );
    assert.strictEqual(
      appendSearchDirs(
        'C:\\Tools;c:\\profile\\dev\\.local\\bin\\',
        [
          'C:\\Profile\\dev\\.local\\bin',
          'D:\\Local\\Programs\\OpenAI\\Codex\\bin',
          'D:\\Local\\agy\\bin',
          'd:\\local\\agy\\bin',
        ],
        'win32',
      ),
      'C:\\Tools;c:\\profile\\dev\\.local\\bin\\;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin',
    );
  });

  it('parses Windows PATHEXT with fallback defaults', () => {
    assert.deepStrictEqual(parseWindowsPathExtensions(undefined), ['.COM', '.EXE', '.BAT', '.CMD']);
    assert.deepStrictEqual(parseWindowsPathExtensions(' ; '), ['.COM', '.EXE', '.BAT', '.CMD']);
    assert.deepStrictEqual(parseWindowsPathExtensions('.cmd;exe;.CMD'), ['.CMD', '.EXE']);
  });
});

describe('findProgram and isProgramInstalled', () => {
  it.live(
    'probes POSIX execute bits, ignores node_modules/.bin, and appends vendor dirs last',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const userBin = `${root}/user-bin`;
        const projectBin = `${root}/repo/node_modules/.bin`;
        const home = `${root}/home`;
        const vendorBin = `${home}/.local/bin`;
        yield* Effect.forEach([userBin, projectBin, vendorBin], dir =>
          fs.makeDirectory(dir, { recursive: true }),
        );
        yield* fs.writeFileString(`${userBin}/non-exec`, '#!/bin/sh\n', { mode: 0o644 });
        yield* fs.writeFileString(`${projectBin}/claude`, '#!/bin/sh\n', { mode: 0o755 });
        yield* fs.writeFileString(`${vendorBin}/claude`, '#!/bin/sh\n', { mode: 0o755 });
        yield* fs.writeFileString(`${userBin}/codex`, '#!/bin/sh\n', { mode: 0o755 });
        yield* fs.writeFileString(`${vendorBin}/codex`, '#!/bin/sh\n', { mode: 0o755 });

        const envLayer = testLayer({ PATH: `${projectBin}:${userBin}`, HOME: home });
        yield* Effect.gen(function* () {
          assert.isFalse(yield* isProgramInstalled('non-exec'));
          // Project node_modules/.bin is stripped, and vendor dirs are off by default.
          assert.isFalse(yield* isProgramInstalled('claude'));
          assert.deepStrictEqual(
            yield* findProgram('claude', { includeVendorDirs: true }),
            Option.some(`${vendorBin}/claude`),
          );
          // User PATH entry always beats the appended vendor directory.
          assert.deepStrictEqual(
            yield* findProgram('codex', { includeVendorDirs: true }),
            Option.some(`${userBin}/codex`),
          );
        }).pipe(Effect.provide(envLayer));
      }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.effect('resolves Windows .exe/.cmd via PATHEXT and vendor dirs without POSIX mode bits', () =>
    Effect.gen(function* () {
      const winFs = fakeWindowsFs(
        new Set([
          'C:\\Tools\\codex',
          'C:\\Tools\\codex.cmd',
          'C:\\Profile\\dev\\.local\\bin\\claude.exe',
          'D:\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe',
          'D:\\Local\\agy\\bin\\agy.exe',
          'C:\\Repo\\node_modules\\.bin\\grok.cmd',
        ]),
      );
      const envLayer = Layer.mergeAll(
        Layer.succeed(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            Path: 'C:\\Repo\\node_modules\\.bin;C:\\Tools',
            USERPROFILE: 'C:\\Profile\\dev',
            LOCALAPPDATA: 'D:\\Local',
            PATHEXT: '.EXE;.CMD',
          }),
        ),
        winFs,
      );
      yield* Effect.gen(function* () {
        // User PATH (codex.cmd) beats vendor dir (codex.exe), and bare `codex` bash shim is skipped.
        assert.deepStrictEqual(
          yield* findProgram('codex', { platform: 'win32', includeVendorDirs: true }),
          Option.some('C:\\Tools\\codex.cmd'),
        );
        // Vendor dirs locate claude.exe and agy.exe when absent from PATH.
        assert.deepStrictEqual(
          yield* findProgram('claude', { platform: 'win32', includeVendorDirs: true }),
          Option.some('C:\\Profile\\dev\\.local\\bin\\claude.exe'),
        );
        assert.deepStrictEqual(
          yield* findProgram('claude.exe', { platform: 'win32', includeVendorDirs: true }),
          Option.some('C:\\Profile\\dev\\.local\\bin\\claude.exe'),
        );
        assert.deepStrictEqual(
          yield* findProgram('agy', { platform: 'win32', includeVendorDirs: true }),
          Option.some('D:\\Local\\agy\\bin\\agy.exe'),
        );
        // Checkout node_modules/.bin is stripped on Windows too.
        assert.isFalse(
          yield* isProgramInstalled('grok', { platform: 'win32', includeVendorDirs: true }),
        );
        // Without vendor dirs, claude is absent.
        assert.isFalse(yield* isProgramInstalled('claude', { platform: 'win32' }));
      }).pipe(Effect.provide(envLayer));
    }),
  );
});

describe('cleanVendorToolEnv', () => {
  it.effect('scrubs credentials, strips project bins, and appends vendor install dirs', () =>
    Effect.gen(function* () {
      const posixEnv = yield* cleanVendorToolEnv({ EXTRA_FLAG: '1' }, { platform: 'linux' }).pipe(
        Effect.provide(
          testLayer({ PATH: '/repo/node_modules/.bin:/usr/bin:/bin', HOME: '/host/home' }),
        ),
      );
      for (const name of CREDENTIAL_ENV_NAMES) {
        assert.isTrue(Object.hasOwn(posixEnv, name));
        assert.isUndefined(posixEnv[name]);
      }
      assert.strictEqual(posixEnv.PATH, '/usr/bin:/bin:/host/home/.local/bin:/host/home/.grok/bin');
      assert.strictEqual(posixEnv.EXTRA_FLAG, '1');

      const winEnv = yield* cleanVendorToolEnv({}, { platform: 'win32' }).pipe(
        Effect.provide(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              Path: 'C:\\repo\\node_modules\\.bin;C:\\Windows\\System32',
              USERPROFILE: 'C:\\Profile\\dev',
              LOCALAPPDATA: 'D:\\Local',
            }),
          ),
        ),
      );
      assert.strictEqual(
        winEnv.PATH,
        'C:\\Windows\\System32;C:\\Profile\\dev\\.local\\bin;C:\\Profile\\dev\\.grok\\bin;D:\\Local\\Programs\\OpenAI\\Codex\\bin;D:\\Local\\agy\\bin',
      );
      assert.isTrue(Object.hasOwn(winEnv, 'Path'));
      assert.isUndefined(winEnv.Path);
    }),
  );

  it.effect('strips checkout node_modules/.bin in runCaptured on Windows when env uses Path', () =>
    Effect.gen(function* () {
      const seenEnv: (Readonly<Record<string, string | undefined>> | undefined)[] = [];
      const spawner = ChildProcessSpawner.make(command => {
        if (ChildProcess.isStandardCommand(command)) seenEnv.push(command.options.env);
        return Effect.succeed(endedProcess({}));
      });
      yield* runCaptured({
        command: 'powershell.exe',
        args: ['-Command', 'exit 0'],
        cwd: 'C:\\Temp',
        platform: 'win32',
        inheritExcept: CREDENTIAL_ENV_NAMES,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({
                Path: 'C:\\repo\\node_modules\\.bin;C:\\Windows\\System32',
              }),
            ),
          ),
        ),
      );
      const childEnv = seenEnv[0];
      assert.isDefined(childEnv);
      assert.strictEqual(childEnv.PATH, 'C:\\Windows\\System32');
      assert.isTrue(Object.hasOwn(childEnv, 'Path'));
      assert.isUndefined(childEnv.Path);
    }),
  );
});

describe('prepareSpawnCommand', () => {
  it('passes POSIX and Windows .exe commands directly and escapes Windows .cmd shims', () => {
    assert.deepStrictEqual(
      prepareSpawnCommand({ command: 'npx', args: ['--yes', 'codex'], platform: 'linux' }),
      { command: 'npx', args: ['--yes', 'codex'], shell: false },
    );
    assert.deepStrictEqual(
      prepareSpawnCommand({
        command: 'claude',
        args: ['setup-token'],
        resolvedPath: 'C:\\Profile\\dev\\.local\\bin\\claude.exe',
        platform: 'win32',
      }),
      {
        command: 'C:\\Profile\\dev\\.local\\bin\\claude.exe',
        args: ['setup-token'],
        shell: false,
      },
    );
    const wrapped = prepareSpawnCommand({
      command: 'npx',
      args: [
        '--yes',
        '--cache=C:\\Temp Dir\\npm',
        '--package=@openai/codex',
        '--',
        'codex',
        'login',
      ],
      resolvedPath: 'C:\\Program Files\\nodejs\\npx.cmd',
      platform: 'win32',
    });
    assert.isTrue(wrapped.shell);
    assert.deepStrictEqual(wrapped.args, []);
    assert.include(wrapped.command, 'npx.cmd');
    assert.include(wrapped.command, 'Temp^ Dir');
    assert.include(wrapped.command, '@openai/codex');
  });
});
