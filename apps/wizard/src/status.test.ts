import { deriveRepoPublicKey, generateRepoKeyPair } from '@codetinder/cli-core';
import { REPO_PRIVATE_KEY, testLayer } from '@codetinder/cli-core/testing';
import {
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  renderGitHubWorkflow,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import type { StatusReport } from './status';
import { configWith, FILES, readyFiles, runWizardIn, type World } from './test-support';

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runWizardIn>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

/** `status --json` as an agent runs it: no terminal, and nothing changed or sent anywhere. */
const statusOf = Effect.fn(function* (
  world: Omit<World, 'typed' | 'args' | 'isTerminal'>,
  args: readonly string[] = [],
) {
  const outcome = yield* runWizardIn({
    ...world,
    args: ['status', '--json', ...args],
    isTerminal: false,
    typed: [],
  });
  assert.strictEqual(outcome.exit._tag, 'Success', outcome.failure);
  assert.deepStrictEqual(outcome.workingTreeChanges, {});
  assert.deepStrictEqual(outcome.branchNames, ['main']);
  assert.isFalse(outcome.hasCloned);
  assert.isFalse(outcome.ran.some(({ line }) => /^gh (?!auth status)/.test(line)));
  assert.isFalse(outcome.ran.some(({ line }) => line.startsWith('git fetch')));
  const report: StatusReport = JSON.parse(outcome.logged);
  return { report, output: outcome.output };
});

describe('status', () => {
  test('reports a repository without CodeTinder, as JSON or as text', () =>
    Effect.gen(function* () {
      const { report } = yield* statusOf({ files: FILES });
      assert.deepStrictEqual(report, {
        isGitRepository: true,
        remotes: { github: [{ name: 'origin', repo: 'ada/engine' }], other: [] },
        remote: { name: 'origin', repo: 'ada/engine' },
        defaultBranch: {
          state: 'Fresh',
          refLabel: 'origin/main',
          hasWorkflow: false,
          hasPublicKey: false,
        },
        workingTree: {
          workflow: { path: CODETINDER_WORKFLOW_PATH, kind: 'missing' },
          config: { path: PROJECT_CONFIG_PATH, kind: 'missing' },
          principles: { path: PRINCIPLES_PATH, kind: 'missing' },
          guessedInstall: 'pnpm install --frozen-lockfile',
          agentInstructions: [
            { path: 'CLAUDE.md', kind: 'file', mentionsPrinciples: false, hasMarkers: false },
          ],
        },
        gh: { isReady: true },
      });

      const text = yield* runWizardIn({ files: FILES, args: ['status'], typed: [] });
      assert.strictEqual(text.exit._tag, 'Success');
      for (const line of [
        'Git remote:      origin (ada/engine)',
        "Default branch:  origin/main doesn't have CodeTinder yet",
        `no pointer to ${PRINCIPLES_PATH} yet`,
        'npx @codetinder/wizard@latest init',
      ]) {
        assert.include(text.output, line);
      }
    }));

  test('tells the default branch from the working tree, and finds the pointers agents read', () =>
    Effect.gen(function* () {
      const remoteKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const { publicKey: localKey } = yield* generateRepoKeyPair();
      const { report } = yield* statusOf({
        files: {
          ...(yield* readyFiles),
          [CODETINDER_WORKFLOW_PATH]: renderGitHubWorkflow(),
          'AGENTS.md': `Read ${PRINCIPLES_PATH} first.\n`,
        },
        symlinks: { 'CLAUDE.md': 'AGENTS.md' },
        uncommitted: { [PROJECT_CONFIG_PATH]: configWith({ publicKey: localKey }) },
        isGhReady: false,
      });
      assert.deepStrictEqual(report.defaultBranch, {
        state: 'Ready',
        refLabel: 'origin/main',
        hasWorkflow: true,
        hasPublicKey: true,
        publicKey: remoteKey,
      });
      assert.deepStrictEqual(report.workingTree?.workflow, {
        path: CODETINDER_WORKFLOW_PATH,
        kind: 'file',
        isCurrent: true,
      });
      assert.deepStrictEqual(report.workingTree?.config, {
        path: PROJECT_CONFIG_PATH,
        kind: 'file',
        isValid: true,
        publicKey: localKey,
      });
      assert.deepStrictEqual(report.workingTree?.agentInstructions, [
        { path: 'AGENTS.md', kind: 'file', mentionsPrinciples: true, hasMarkers: false },
        { path: 'CLAUDE.md', kind: 'symlink' },
      ]);
      assert.deepStrictEqual(report.gh, { isReady: false });
    }));

  test('never reads through a symlink, and never prints a remote URL', () =>
    Effect.gen(function* () {
      const { publicKey } = yield* generateRepoKeyPair();
      const tokenUrl = ['https://', 'ada', ':secret-token@github.com/ada/engine.git'].join('');
      const { report, output } = yield* statusOf({
        files: { ...FILES, 'elsewhere/config.json': configWith({ publicKey }) },
        symlinks: { '.codetinder': 'elsewhere' },
        remotes: { origin: tokenUrl },
      });
      assert.deepStrictEqual(report.workingTree?.config, {
        path: PROJECT_CONFIG_PATH,
        kind: 'symlink',
      });
      assert.notInclude(output, publicKey);
      assert.notInclude(output, 'secret-token');
    }));

  test('asks for --remote over several GitHub remotes, and fails on one it does not know', () =>
    Effect.gen(function* () {
      const remotes = {
        origin: 'git@github.com:ada/engine.git',
        upstream: 'https://github.com/lin/kernel.git',
      };
      const { report } = yield* statusOf({ files: FILES, remotes });
      assert.isNull(report.remote);
      assert.isNull(report.defaultBranch);
      assert.include(report.remoteNote, '--remote');

      const chosen = yield* statusOf({ files: FILES, remotes }, ['--remote', 'upstream']);
      assert.deepStrictEqual(chosen.report.remote, { name: 'upstream', repo: 'lin/kernel' });

      const unknown = yield* runWizardIn({
        files: FILES,
        args: ['status', '--remote', 'nowhere'],
        isTerminal: false,
        typed: [],
      });
      assert.strictEqual(unknown.exit._tag, 'Failure');
      assert.include(unknown.failure, 'There is no git remote \\"nowhere\\" here.');

      const fakePassword = 'example-password';
      const urlWithCreds = new URL('https://github.com/ada/engine.git');
      urlWithCreds.username = 'user';
      urlWithCreds.password = fakePassword;
      const urlAsRemote = yield* runWizardIn({
        files: FILES,
        args: ['status', '--remote', urlWithCreds.href],
        isTerminal: false,
        typed: [],
      });
      assert.strictEqual(urlAsRemote.exit._tag, 'Failure');
      assert.notInclude(urlAsRemote.failure, fakePassword);
      assert.include(urlAsRemote.failure, 'not a URL');
    }));
});
