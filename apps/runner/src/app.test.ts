import { readFileSync } from 'node:fs';
import { assert, describe, it } from '@effect/vitest';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { parse } from 'yaml';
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

describe('codetinder-runner CLI', () => {
  it.effect('prints the package version for --version', () =>
    Effect.gen(function* () {
      const { output } = yield* runCli(['--version']);
      assert.include(output, packageJson.version);
    }),
  );

  it.effect('lists only the CI commands in --help, and only its own global flags', () =>
    Effect.gen(function* () {
      const { output } = yield* runCli(['--help']);
      assert.include(output, 'codetinder-runner');
      assert.include(output, 'https://codetinder.dev');
      for (const command of ['prepare', 'generate', 'learn']) {
        assert.match(output, new RegExp(`^\\s+${command}\\s`, 'm'));
      }
      for (const command of ['setup', 'auth']) {
        assert.notMatch(output, new RegExp(`^\\s+${command}\\s`, 'm'));
      }
      assert.notInclude(output, '--completions');
      assert.notInclude(output, '--log-level');
    }),
  );

  it.effect('explains each command without a job, a repository or a credential', () =>
    Effect.gen(function* () {
      const flagsOf = {
        prepare: [],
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

const ActionSchema = Schema.Struct({
  runs: Schema.Struct({
    using: Schema.String,
    steps: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        run: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});

describe('the composite GitHub Action', () => {
  const readAction = () =>
    Schema.decodeUnknownSync(ActionSchema)(
      parse(readFileSync(new URL('../../../action.yml', import.meta.url), 'utf8')),
    ).runs;

  const stepNamed = (name: string) => {
    const step = readAction().steps.find(candidate => candidate.name === name);
    if (step === undefined) throw new Error(`action.yml has no step named ${name}`);
    return step;
  };

  it('is a composite action', () => {
    assert.strictEqual(readAction().using, 'composite');
  });

  it("installs this package's version, with the repository's npm settings and scripts off", () => {
    const { env, run = '' } = stepNamed('Install CodeTinder runner');
    assert.strictEqual(env?.NPM_CONFIG_USERCONFIG, '/dev/null');
    assert.strictEqual(env?.RUNNER_VERSION, packageJson.version);
    assert.include(run, '--ignore-scripts');
  });

  it('prepares the agent without the private key', () => {
    const { env, run } = stepNamed('Prepare coding agent');
    const text = JSON.stringify({ env, run });
    assert.include(run, 'codetinder-runner');
    assert.notInclude(text, 'CODETINDER_REPO_PRIVATE_KEY');
    assert.notInclude(text, 'inputs.repo-private-key');
  });

  it('hands the private key to the runner as a variable, never as shell text', () => {
    const { env, run = '' } = stepNamed('Run CodeTinder');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, verbatim.
    assert.strictEqual(env?.CODETINDER_REPO_PRIVATE_KEY, '${{ inputs.repo-private-key }}');
    assert.notInclude(run, 'repo-private-key');
    assert.notInclude(run, 'CODETINDER_REPO_PRIVATE_KEY');
    assert.notInclude(run, '${{');
    assert.include(run, '/node_modules/.bin/codetinder-runner"');
    assert.match(run, /"\$RUNNER" learn /);
    assert.match(run, /"\$RUNNER" generate/);
  });
});
