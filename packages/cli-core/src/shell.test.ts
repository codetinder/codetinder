import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Schema from 'effect/Schema';
import { makeProjectSandbox, OUTPUT_TAIL, projectCommands, runProjectCommand } from './shell';
import { JOB_SECRETS, testLayer } from './testing';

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

describe('projectCommands', () => {
  const baseConfig = {
    version: 1 as const,
    install: 'pnpm install --frozen-lockfile',
    test: 'pnpm test',
    proposal: 'pull-request' as const,
    tone: 'plain' as const,
  };

  it.live('pins optional format when configured and omits it otherwise', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(`${root}/pnpm-lock.yaml`, '');
      const withoutFormat = yield* projectCommands(root, baseConfig);
      assert.isUndefined(withoutFormat.format);
      const withFormat = yield* projectCommands(root, {
        ...baseConfig,
        format: 'pnpm biome format --write',
      });
      assert.include(withFormat.format ?? '', 'pnpm biome format --write');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );
});
