import { deriveRepoPublicKey } from '@codetinder/cli-core';
import { testLayer } from '@codetinder/cli-core/testing';
import {
  AGENT_RULES_SNIPPET,
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  renderGitHubWorkflow,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import type { InitReport } from './init';
import {
  configWith,
  FILES,
  readyFiles,
  runWizardIn,
  SAVE_KEY_LINE,
  SETTINGS,
  type World,
} from './test-support';

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runWizardIn>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

/** `init` as a coding agent runs it: no terminal, nothing typed. */
const runInit = (
  world: Omit<World, 'typed' | 'args' | 'isTerminal'>,
  args: readonly string[] = [],
) => runWizardIn({ ...world, args: ['init', ...args], isTerminal: false, typed: [] });

/** `init --json`, which must succeed without committing, pushing or opening anything. */
const initJson = Effect.fn(function* (
  world: Omit<World, 'typed' | 'args' | 'isTerminal'>,
  args: readonly string[] = [],
) {
  const outcome = yield* runInit(world, ['--json', ...args]);
  assert.strictEqual(outcome.exit._tag, 'Success', outcome.failure);
  assert.deepStrictEqual(outcome.branchNames, ['main']);
  assert.isFalse(outcome.hasCloned);
  assert.isFalse(
    outcome.ran.some(({ line }) => / (?:commit|push)\b/.test(line) || line.startsWith('gh pr')),
  );
  const report: InitReport = JSON.parse(outcome.logged);
  return { ...outcome, report };
});

const statuses = ({ files }: InitReport) =>
  Object.fromEntries(files.map(({ path, status }) => [path, status]));

describe('init', () => {
  test('writes the setup files to the working tree and saves a new key with gh, over stdin only', () =>
    Effect.gen(function* () {
      const outcome = yield* initJson({ files: FILES });
      const { report, workingTreeChanges, savedKeys, logged, ran } = outcome;
      assert.deepStrictEqual(Object.keys(workingTreeChanges).toSorted(), [
        PROJECT_CONFIG_PATH,
        PRINCIPLES_PATH,
        CODETINDER_WORKFLOW_PATH,
      ]);
      assert.strictEqual(workingTreeChanges[CODETINDER_WORKFLOW_PATH], renderGitHubWorkflow());
      const [privateKey = '', ...otherKeys] = savedKeys;
      assert.deepStrictEqual(otherKeys, []);
      const publicKey = yield* deriveRepoPublicKey(privateKey);
      assert.deepStrictEqual(JSON.parse(workingTreeChanges[PROJECT_CONFIG_PATH] ?? ''), {
        version: 1,
        install: 'pnpm install --frozen-lockfile',
        proposal: 'pull-request',
        tone: 'mischievous',
        publicKey,
      });
      assert.deepStrictEqual(statuses(report), {
        [CODETINDER_WORKFLOW_PATH]: 'created',
        [PROJECT_CONFIG_PATH]: 'created',
        [PRINCIPLES_PATH]: 'created',
      });
      assert.strictEqual(report.repo, 'ada/engine');
      assert.strictEqual(report.keyStatus, 'saved');
      assert.strictEqual(report.publicKey, publicKey);
      assert.isFalse(report.isWorkflowOutdated);
      assert.isTrue(report.agentNextSteps.some(step => step.includes(AGENT_RULES_SNIPPET)));
      assert.isTrue(
        report.humanNextSteps.some(step => step.includes(WIZARD_CONNECT_AGENT_COMMAND)),
      );
      // The private key goes nowhere but gh's stdin: not an argument, the environment or output.
      assert.notInclude(logged, privateKey);
      for (const { line, env } of ran) {
        assert.notInclude(line, privateKey);
        assert.isFalse(Object.values(env).includes(privateKey));
      }
      assert.isTrue(ran.some(({ line }) => line === SAVE_KEY_LINE));
    }));

  test('says what it did as text, for a person reading along', () =>
    Effect.gen(function* () {
      const outcome = yield* runInit({ files: FILES });
      assert.strictEqual(outcome.exit._tag, 'Success');
      for (const text of [
        `created    ${CODETINDER_WORKFLOW_PATH}`,
        'Repository:  ada/engine',
        `saved ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`,
        'Next, for the coding agent:',
        'Then, for a person:',
      ]) {
        assert.include(outcome.logged, text);
      }
    }));

  test('leaves the key to a person when gh is not signed in, or with --no-key', () =>
    Effect.gen(function* () {
      for (const [world, args, keyStatus] of [
        [{ files: FILES, isGhReady: false }, [], 'needs-human'],
        [{ files: FILES }, ['--no-key'], 'skipped'],
        [{ files: FILES, remotes: {} }, [], 'needs-human'],
      ] as const) {
        const { report, workingTreeChanges, savedKeys, ran } = yield* initJson(world, args);
        assert.strictEqual(report.keyStatus, keyStatus);
        assert.isNull(report.publicKey);
        assert.deepStrictEqual(savedKeys, []);
        assert.isFalse(ran.some(({ line }) => line.startsWith('gh secret')));
        assert.notProperty(JSON.parse(workingTreeChanges[PROJECT_CONFIG_PATH] ?? ''), 'publicKey');
        assert.isTrue(report.humanNextSteps.some(step => step.includes(`\`${WIZARD_COMMAND}\``)));
        if (report.repo === null) {
          assert.isTrue(report.humanNextSteps.some(step => step.includes('--repo owner/repo')));
          assert.isFalse(report.humanNextSteps.some(step => step.includes('gh auth login')));
        }
      }
    }));

  test('takes the settings it is given', () =>
    Effect.gen(function* () {
      const { workingTreeChanges } = yield* initJson({ files: FILES }, [
        '--install',
        'make deps',
        '--test',
        'make test',
        '--proposal',
        'push',
        '--tone',
        'plain',
        '--no-key',
      ]);
      assert.deepStrictEqual(JSON.parse(workingTreeChanges[PROJECT_CONFIG_PATH] ?? ''), {
        version: 1,
        install: 'make deps',
        test: 'make test',
        proposal: 'push',
        tone: 'plain',
      });
    }));

  test('adds a key to a config without one, and keeps the rest of it', () =>
    Effect.gen(function* () {
      const { report, workingTreeChanges, savedKeys } = yield* initJson(
        { files: { ...FILES, [PROJECT_CONFIG_PATH]: configWith({ ours: 1 }) } },
        ['--install', 'ignored'],
      );
      const publicKey = yield* deriveRepoPublicKey(savedKeys[0] ?? '');
      assert.deepStrictEqual(JSON.parse(workingTreeChanges[PROJECT_CONFIG_PATH] ?? ''), {
        ...SETTINGS,
        ours: 1,
        publicKey,
      });
      assert.strictEqual(statuses(report)[PROJECT_CONFIG_PATH], 'updated');
      assert.isTrue(report.notes.some(note => note.includes('--install')));
    }));

  test("never replaces a key: not the config's, nor the one the default branch has", () =>
    Effect.gen(function* () {
      const files = yield* readyFiles;
      const kept = yield* initJson({ files });
      assert.strictEqual(kept.report.keyStatus, 'existing');
      assert.strictEqual(statuses(kept.report)[PROJECT_CONFIG_PATH], 'unchanged');
      assert.deepStrictEqual(kept.savedKeys, []);

      // A branch behind the default branch, whose config has no key yet.
      const behind = yield* runInit({
        files,
        uncommitted: { [PROJECT_CONFIG_PATH]: configWith({}) },
      });
      assert.strictEqual(behind.exit._tag, 'Failure');
      assert.include(behind.failure, 'origin/main already has a publicKey');
      assert.deepStrictEqual(behind.savedKeys, []);

      // Even when the local remote ref isn't fetched or --repo picks another remote, an existing
      // GitHub Actions secret stops init before replacing it, and failing to list secrets fails closed.
      const secretExists = yield* runInit(
        {
          files: FILES,
          isFetched: false,
          existingSecrets: [REPO_PRIVATE_KEY_SECRET_NAME],
        },
        ['--repo', 'lin/kernel'],
      );
      assert.strictEqual(secretExists.exit._tag, 'Failure');
      assert.include(secretExists.failure, `already has ${REPO_PRIVATE_KEY_SECRET_NAME}`);
      assert.deepStrictEqual(secretExists.savedKeys, []);
      assert.deepStrictEqual(secretExists.workingTreeChanges, {});

      const listFailed = yield* runInit({ files: FILES, failing: 'gh secret list' });
      assert.strictEqual(listFailed.exit._tag, 'Failure');
      assert.include(listFailed.failure, "couldn't check existing GitHub Secrets");
      assert.deepStrictEqual(listFailed.savedKeys, []);
      assert.deepStrictEqual(listFailed.workingTreeChanges, {});
    }));

  test('keeps a workflow the repository changed, unless --force', () =>
    Effect.gen(function* () {
      const ours = 'name: CodeTinder on our own runners\n';
      const world = {
        files: { ...FILES, [CODETINDER_WORKFLOW_PATH]: ours, [PRINCIPLES_PATH]: '# Ours\n' },
      };
      const kept = yield* initJson(world, ['--no-key']);
      assert.isTrue(kept.report.isWorkflowOutdated);
      assert.strictEqual(statuses(kept.report)[CODETINDER_WORKFLOW_PATH], 'outdated');
      assert.strictEqual(statuses(kept.report)[PRINCIPLES_PATH], 'unchanged');
      assert.deepStrictEqual(Object.keys(kept.workingTreeChanges), [PROJECT_CONFIG_PATH]);
      assert.isTrue(kept.report.agentNextSteps.some(step => step.includes('--force')));

      const forced = yield* initJson(world, ['--no-key', '--force']);
      assert.isFalse(forced.report.isWorkflowOutdated);
      assert.strictEqual(statuses(forced.report)[CODETINDER_WORKFLOW_PATH], 'updated');
      assert.strictEqual(
        forced.workingTreeChanges[CODETINDER_WORKFLOW_PATH],
        renderGitHubWorkflow(),
      );
      assert.notProperty(forced.workingTreeChanges, PRINCIPLES_PATH);
    }));

  test('writes nothing through a symlink, nor over invalid settings, and saves no key', () =>
    Effect.gen(function* () {
      for (const [world, says] of [
        [{ files: FILES, symlinks: { '.codetinder': 'elsewhere' } }, 'is a symlink'],
        [
          { files: FILES, symlinks: { [CODETINDER_WORKFLOW_PATH]: '../../ci.yml' } },
          'is a symlink',
        ],
        [{ files: { ...FILES, [PROJECT_CONFIG_PATH]: '{}\n' } }, "isn't valid"],
        [{ files: { ...FILES, '.github': 'a regular file\n' } }, "isn't a regular file"],
      ] as const) {
        const outcome = yield* runInit(world);
        assert.strictEqual(outcome.exit._tag, 'Failure');
        assert.include(outcome.failure, says);
        assert.deepStrictEqual(outcome.workingTreeChanges, {});
        assert.deepStrictEqual(outcome.savedKeys, []);
      }
    }));

  test('needs --repo or --remote over several GitHub remotes the branch does not track', () =>
    Effect.gen(function* () {
      const remotes = {
        origin: 'git@github.com:ada/engine.git',
        upstream: 'https://github.com/lin/kernel.git',
      };
      const ambiguous = yield* runInit({ files: FILES, remotes });
      assert.strictEqual(ambiguous.exit._tag, 'Failure');
      assert.include(ambiguous.failure, '--repo owner/repo or --remote');
      assert.deepStrictEqual(ambiguous.workingTreeChanges, {});

      const byRepo = yield* initJson({ files: FILES, remotes }, ['--repo', 'lin/kernel']);
      assert.strictEqual(byRepo.report.repo, 'lin/kernel');
      assert.isTrue(byRepo.ran.some(({ line }) => line.endsWith('--repo github.com/lin/kernel')));
      const byRemote = yield* initJson({ files: FILES, remotes }, ['--remote', 'origin']);
      assert.strictEqual(byRemote.report.repo, 'ada/engine');

      const mismatch = yield* runInit({ files: FILES, remotes }, [
        '--remote',
        'origin',
        '--repo',
        'lin/kernel',
      ]);
      assert.strictEqual(mismatch.exit._tag, 'Failure');
      assert.include(mismatch.failure, 'leads to ada/engine, not lin/kernel');
      assert.deepStrictEqual(mismatch.savedKeys, []);
    }));

  test("writes nothing when gh can't save the key, and never echoes it", () =>
    Effect.gen(function* () {
      const outcome = yield* runInit({ files: FILES, failing: 'gh secret set' });
      assert.strictEqual(outcome.exit._tag, 'Failure');
      assert.include(outcome.failure, 'Nothing was written');
      assert.deepStrictEqual(outcome.workingTreeChanges, {});
      const [privateKey = ''] = outcome.ran
        .filter(({ line }) => line === SAVE_KEY_LINE)
        .map(({ stdin }) => stdin);
      assert.notStrictEqual(privateKey, '');
      assert.notInclude(outcome.failure, privateKey);
      assert.notInclude(outcome.output, privateKey);
    }));
});
