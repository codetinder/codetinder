import { deriveRepoPublicKey, generateRepoKeyPair } from '@codetinder/cli-core';
import { REPO_PRIVATE_KEY, testLayer } from '@codetinder/cli-core/testing';
import { PROJECT_CONFIG_PATH, WIZARD_CONNECT_AGENT_COMMAND } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import {
  assertConnected,
  CONNECT,
  configWith,
  FILES,
  readyFiles,
  runWizardIn,
} from './test-support';

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runWizardIn>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

const LOCAL_SOURCE = `local ${PROJECT_CONFIG_PATH}`;

describe('connect-agent', () => {
  test('is for a person at a terminal, never an agent without one', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: yield* readyFiles,
        args: ['connect-agent'],
        isTerminal: false,
        typed: CONNECT,
      });
      assert.strictEqual(outcome.exit._tag, 'Failure');
      assert.include(outcome.failure, WIZARD_CONNECT_AGENT_COMMAND);
      assert.deepStrictEqual(outcome.requests, []);
    }));

  test('encrypts with a key passed by --public-key', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const outcome = yield* runWizardIn({
        files: FILES,
        args: ['connect-agent', '--public-key', publicKey],
        typed: CONNECT,
      });
      yield* assertConnected(outcome, { privateKey: REPO_PRIVATE_KEY });
      assert.include(outcome.output, `Public key:  ${publicKey} (passed via --public-key)`);
    }));

  test("takes the default branch's key, else the working tree's before setup is merged", () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const merged = yield* runWizardIn({
        files: yield* readyFiles,
        args: ['connect-agent'],
        typed: CONNECT,
      });
      yield* assertConnected(merged, { privateKey: REPO_PRIVATE_KEY });
      assert.include(merged.output, `Public key:  ${publicKey} (origin/main)`);

      const notMerged = yield* runWizardIn({
        files: FILES,
        uncommitted: { [PROJECT_CONFIG_PATH]: configWith({ publicKey }) },
        args: ['connect-agent'],
        typed: CONNECT,
      });
      yield* assertConnected(notMerged, { privateKey: REPO_PRIVATE_KEY });
      assert.include(notMerged.output, `Public key:  ${publicKey} (${LOCAL_SOURCE})`);
    }));

  test('asks which key to use when the default branch and the working tree differ', () =>
    Effect.gen(function* () {
      const local = yield* generateRepoKeyPair();
      const world = {
        files: yield* readyFiles,
        uncommitted: { [PROJECT_CONFIG_PATH]: configWith({ publicKey: local.publicKey }) },
        args: ['connect-agent'],
      };
      const remote = yield* runWizardIn({ ...world, typed: ['', ...CONNECT] });
      assert.include(remote.output, 'origin/main and your working tree have different keys');
      yield* assertConnected(remote, { privateKey: REPO_PRIVATE_KEY });

      const chosenLocal = yield* runWizardIn({ ...world, typed: ['down', '', ...CONNECT] });
      yield* assertConnected(chosenLocal, { privateKey: Redacted.value(local.privateKey) });
      assert.include(chosenLocal.output, `(${LOCAL_SOURCE})`);
    }));

  test('asks for the key when neither the default branch nor the working tree has one', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const outcome = yield* runWizardIn({
        files: FILES,
        args: ['connect-agent'],
        typed: [publicKey, ...CONNECT],
      });
      yield* assertConnected(outcome, { privateKey: REPO_PRIVATE_KEY });
      assert.include(outcome.output, `Public key:  ${publicKey} (pasted)`);
    }));

  test('refuses --remote and --repo when they name different GitHub repositories', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: yield* readyFiles,
        args: ['connect-agent', '--remote', 'origin', '--repo', 'lin/kernel'],
        typed: CONNECT,
      });
      assert.strictEqual(outcome.exit._tag, 'Failure');
      assert.include(outcome.failure, 'leads to ada/engine, not lin/kernel');
      assert.deepStrictEqual(outcome.requests, []);
    }));
});
