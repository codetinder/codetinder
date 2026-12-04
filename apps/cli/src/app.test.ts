import { assert, describe, it } from '@effect/vitest';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import packageJson from '../package.json' with { type: 'json' };
import { CliLayer, cli } from './app';
import { consoleText, testLayer } from './test-support';

const runCli = (args: readonly string[], env: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const exit = yield* Command.runWith(cli, { version: packageJson.version })(args).pipe(
      Effect.provide(CliLayer),
      Effect.exit,
    );
    return { exit, output: yield* consoleText };
  }).pipe(Effect.provide(testLayer(env)));

describe('codetinder CLI', () => {
  it.effect('prints the package version for --version', () =>
    Effect.gen(function* () {
      const { output } = yield* runCli(['--version']);
      assert.include(output, packageJson.version);
    }),
  );

  it.effect('lists its commands in --help, and only its own global flags', () =>
    Effect.gen(function* () {
      const { output } = yield* runCli(['--help']);
      assert.include(output, 'https://codetinder.dev');
      for (const command of ['setup', 'auth', 'prepare', 'generate', 'learn']) {
        assert.match(output, new RegExp(`^\\s+${command}\\s`, 'm'));
      }
      assert.notInclude(output, '--completions');
      assert.notInclude(output, '--log-level');
    }),
  );

  it.effect('explains each command without a job, a repository or a credential', () =>
    Effect.gen(function* () {
      const flagsOf = {
        setup: [
          '--repo',
          '--remote',
          '--uninstall',
          '--rotate-key',
          '--skip-auth',
          '--yes',
          '--dry-run',
        ],
        prepare: [],
        auth: ['--repo', '--agent', '--mode', '--public-key', '--yes', '--dry-run'],
        generate: ['--pr', '--head-sha', '--event', '--comment-id'],
        learn: ['--round', '--ask'],
      };
      yield* Effect.forEach(Object.entries(flagsOf), ([command, flags]) =>
        Effect.gen(function* () {
          const { exit, output } = yield* runCli([command, '--help']);
          assert.strictEqual(exit._tag, 'Success');
          for (const flag of flags) assert.include(output, flag);
        }),
      );
    }),
  );

  it.effect('says where the credential and its key go before any of it is asked for', () =>
    Effect.gen(function* () {
      const { output } = yield* runCli(['auth', '--help']);
      const words = output.replaceAll(/\s+/g, ' ');
      assert.include(words, 'codetinder.dev stores only the ciphertext');
      assert.include(words, 'CODETINDER_REPO_PRIVATE_KEY');
      assert.notInclude(words, '--session');
    }),
  );

  it.effect('requires a round and an ask to learn from, of the right shape', () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* runCli(['learn'])).exit._tag, 'Failure');
      assert.strictEqual(
        (yield* runCli(['learn', '--round', '$(id)', '--ask', 'x'])).exit._tag,
        'Failure',
      );
    }),
  );

  it.effect('fails with one plain line outside a GitHub Actions job', () =>
    Effect.gen(function* () {
      const { exit } = yield* runCli(['generate'], { GITHUB_EVENT_NAME: '' });
      assert.strictEqual(exit._tag, 'Failure');
      assert.include(JSON.stringify(exit), 'name the pull request with --pr');
    }),
  );
});
