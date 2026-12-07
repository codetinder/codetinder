import { consoleText, testLayer, typingTerminal } from '@codetinder/cli-core/testing';
import {
  CODETINDER_INSTALL_GUIDE_URL,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
  WIZARD_INIT_COMMAND,
  WIZARD_STATUS_COMMAND,
} from '@codetinder/core';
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

  // An agent that runs the bare command learns the commands it can run instead.
  for (const world of [{ isStdinTerminal: false }, { isStdoutTerminal: false }]) {
    it.effect(
      `says it needs a terminal and names the agent commands, with ${JSON.stringify(world)}`,
      () =>
        Effect.gen(function* () {
          const { exit, failure, screen } = yield* run([], world);
          assert.strictEqual(exit._tag, 'Failure');
          for (const text of [
            `Run \`${WIZARD_COMMAND}\` in a terminal.`,
            `${WIZARD_STATUS_COMMAND} [--json]`,
            `${WIZARD_INIT_COMMAND} [--install <cmd>] [--test <cmd>] [--proposal pull-request|push] [--tone mischievous|plain] [--no-key] [--force] [--json]`,
            WIZARD_CONNECT_AGENT_COMMAND,
            CODETINDER_INSTALL_GUIDE_URL,
          ]) {
            assert.include(failure, text);
          }
          assert.deepStrictEqual(screen, []);
        }),
    );
  }

  for (const args of [
    ['init', '--proposal', 'merge-request'],
    ['init', '--tone', 'rude'],
    ['init', '--repo', 'not a repo'],
    ['init', '--install', '  '],
    ['connect-agent', '--public-key', 'v1.short'],
  ]) {
    it.effect(`rejects \`${args.join(' ')}\` before running anything`, () =>
      Effect.gen(function* () {
        const { exit, failure } = yield* run(args);
        assert.strictEqual(exit._tag, 'Failure');
        assert.notInclude(failure, 'nothing should run');
      }),
    );
  }
});
