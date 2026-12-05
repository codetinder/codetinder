import { consoleText, testLayer, typingTerminal } from '@codetinder/cli-core/testing';
import { WIZARD_COMMAND } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Stdio from 'effect/Stdio';
import packageJson from '../package.json' with { type: 'json' };
import { WizardLayer, wizard } from './app';

const run = Effect.fn(function* (
  args: readonly string[],
  { isStdinTerminal = true, isStdoutTerminal = true } = {},
) {
  const { layer: terminalLayer, screen } = yield* typingTerminal([]);
  const exit = yield* Command.runWith(wizard, { version: packageJson.version })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        WizardLayer,
        terminalLayer,
        Stdio.layerTest({
          stdinIsTerminal: Effect.succeed(isStdinTerminal),
          stdoutIsTerminal: Effect.succeed(isStdoutTerminal),
        }),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die('nothing should run')),
        ),
      ),
    ),
    Effect.exit,
  );
  return { exit, failure: JSON.stringify(exit), output: yield* consoleText, screen };
}, Effect.provide(testLayer()));

describe('the codetinder-wizard command', () => {
  it.effect('prints the package version', () =>
    Effect.gen(function* () {
      const { exit, output } = yield* run(['--version']);
      assert.strictEqual(exit._tag, 'Success');
      assert.include(output, packageJson.version);
    }),
  );

  it.effect('has a --help without a single subcommand, and no flag but the two', () =>
    Effect.gen(function* () {
      const { exit, output } = yield* run(['--help'], { isStdinTerminal: false });
      assert.strictEqual(exit._tag, 'Success');
      assert.include(output.replaceAll(/\s+/g, ' '), WIZARD_COMMAND);
      assert.include(output, 'https://codetinder.dev');
      assert.notMatch(output, /subcommand/i);
      assert.deepStrictEqual([...new Set(output.match(/(?<![\w-])--[a-z-]+/g))].toSorted(), [
        '--help',
        '--version',
      ]);
      assert.notInclude(output, '—');
    }),
  );

  for (const arg of [
    'setup',
    'auth',
    '--yes',
    '--repo=ada/engine',
    '--completions',
    '--log-level',
  ]) {
    it.effect(`takes no \`${arg}\``, () =>
      Effect.gen(function* () {
        const { exit } = yield* run([arg]);
        assert.strictEqual(exit._tag, 'Failure');
      }),
    );
  }

  for (const world of [{ isStdinTerminal: false }, { isStdoutTerminal: false }]) {
    it.effect(`says it needs a terminal, with ${JSON.stringify(world)}`, () =>
      Effect.gen(function* () {
        const { exit, failure, screen } = yield* run([], world);
        assert.strictEqual(exit._tag, 'Failure');
        assert.include(
          failure,
          `CodeTinder's setup wizard needs an interactive terminal. Run \`${WIZARD_COMMAND}\` in a terminal.`,
        );
        assert.deepStrictEqual(screen, []);
      }),
    );
  }
});
