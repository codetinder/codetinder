import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Schema from 'effect/Schema';
import {
  CREDENTIAL_ENV_NAMES,
  cleanToolEnv,
  developerGit,
  makeProjectSandbox,
  OUTPUT_TAIL,
  projectCommands,
  runProjectCommand,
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
