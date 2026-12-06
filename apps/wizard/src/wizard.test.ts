import { deriveRepoPublicKey, generateRepoKeyPair } from '@codetinder/cli-core';
import { REPO_PRIVATE_KEY, testLayer } from '@codetinder/cli-core/testing';
import {
  AGENT_PROVIDERS,
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  WIZARD_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import {
  APPROVE_URL,
  configWith,
  FILES,
  ORIGIN_URL,
  PR_URL,
  readStored,
  runWizardIn,
  SETTINGS,
} from './test-support';

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runWizardIn>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

/** Claude, an API key, yes, the key, then "Open in browser". */
const CONNECT = ['', 'down', '', 'y', 'api-key-secret', ''];
const MENU = 'What would you like to do for ada/engine?';
const PASTE = 'Connect a coding agent (paste publicKey)';

const readyFiles = Effect.map(deriveRepoPublicKey(REPO_PRIVATE_KEY), publicKey => ({
  ...FILES,
  [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder\n',
  [PROJECT_CONFIG_PATH]: configWith({ publicKey }),
}));

type Outcome = Effect.Success<ReturnType<typeof runWizardIn>>;

/** Claude is connected to `repoFullName` by an API key that `privateKey` opens. */
const assertConnected = Effect.fn(function* (
  { exit, output, opened, requests }: Outcome,
  { privateKey, repoFullName = 'ada/engine' }: { privateKey: string; repoFullName?: string },
) {
  assert.strictEqual(exit._tag, 'Success');
  assert.deepStrictEqual(yield* readStored(requests, privateKey), {
    repoFullName,
    agent: 'claude',
    mode: 'api-key',
    secret: 'api-key-secret',
  });
  assert.include(
    output,
    `Approved: CodeTinder runs ${AGENT_PROVIDERS.claude.shortName} on ${repoFullName}`,
  );
  assert.strictEqual(opened.at(-1), APPROVE_URL);
  assert.notInclude(output, 'api-key-secret');
  assert.notInclude(output, privateKey);
});

describe('outside a clone of a GitHub repository', () => {
  test('connects an agent to a repository and a key that are typed in', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      for (const repo of ['lin/kernel', 'https://github.com/lin/kernel']) {
        const outcome = yield* runWizardIn({
          remotes: {},
          typed: ['', repo, ` ${publicKey}`, ...CONNECT],
        });
        yield* assertConnected(outcome, {
          privateKey: REPO_PRIVATE_KEY,
          repoFullName: 'lin/kernel',
        });
        assert.include(outcome.output, `run \`${WIZARD_COMMAND}\` inside a clone`);
        assert.include(outcome.output, `Public key:  ${publicKey} (pasted)`);
        assert.notInclude(outcome.output, 'SSH host alias');
        assert.isFalse(outcome.hasUsedGh);
      }
    }));

  test('sets a repository up over a git remote with an SSH host alias', () =>
    Effect.gen(function* () {
      const alias = { work: 'git@github-work:ada/engine.git' };
      // The alias, its repository, keep settings, yes to the pull request, and no agent for now.
      const only = yield* runWizardIn({
        files: FILES,
        remotes: alias,
        typed: ['down', '', 'ada/engine', 'n', 'y', 'n'],
      });
      assert.strictEqual(only.exit._tag, 'Success');
      assert.include(only.branchNames, 'codetinder/setup');
      assert.include(only.pullRequest?.line, '--repo github.com/ada/engine ');

      // With several, which one, too.
      const second = yield* runWizardIn({
        files: yield* readyFiles,
        remotes: {
          mirror: ['https://', 'ada', ':secret-token@gitlab.com/ada/engine.git'].join(''),
          ...alias,
        },
        typed: ['down', '', 'down', '', 'ada/engine', '', ...CONNECT],
      });
      yield* assertConnected(second, { privateKey: REPO_PRIVATE_KEY });
      assert.include(second.output, '(work/main)');
      assert.notInclude(second.output, 'secret-token');
    }));

  test('offers no remote that git could take for an option or a helper', () =>
    Effect.gen(function* () {
      const { output } = yield* runWizardIn({
        remotes: { evil: 'ext::sh -c evil@github.com:ada/engine.git' },
        typed: [],
      });
      assert.notInclude(output, 'SSH host alias');
    }));
});

describe('the repository of a clone', () => {
  const FORK = {
    files: FILES,
    remotes: {
      origin: ORIGIN_URL,
      upstream: 'https://github.com/lin/kernel.git',
      mirror: 'git@gitlab.com:ada/engine.git',
    },
    trackedRemote: 'upstream',
  };

  test('is asked for over several GitHub remotes, the tracked one first', () =>
    Effect.gen(function* () {
      const first = yield* runWizardIn({ ...FORK, typed: ['', 'n', 'y', 'n'] });
      assert.include(first.output, 'upstream (lin/kernel) (upstream)');
      assert.notInclude(first.output, 'mirror');
      assert.include(first.pullRequest?.line, '--repo github.com/lin/kernel ');
      const second = yield* runWizardIn({ ...FORK, typed: ['down', '', 'n', 'y', 'n'] });
      assert.include(second.pullRequest?.line, '--repo github.com/ada/engine ');
    }));
});

describe('a clone that has not fetched the default branch', () => {
  const UNFETCHED = { isFetched: false } as const;

  test('fetches it, then goes on from what is there', () =>
    Effect.gen(function* () {
      const files = yield* readyFiles;
      const outcome = yield* runWizardIn({ ...UNFETCHED, files, typed: ['', '', ...CONNECT] });
      assert.include(outcome.output, 'Fetch origin and continue');
      assert.isTrue(outcome.ran.some(({ line }) => line === 'git fetch -- origin'));
      yield* assertConnected(outcome, { privateKey: REPO_PRIVATE_KEY });
      assert.isFalse(outcome.hasCloned);
    }));

  test('is set up all the same, or given an agent by its key', () =>
    Effect.gen(function* () {
      const setUp = yield* runWizardIn({
        ...UNFETCHED,
        files: FILES,
        typed: ['down', '', 'n', 'y', 'n'],
      });
      assert.include(setUp.output, 'Set up CodeTinder on ada/engine');
      assert.include(setUp.branchNames, 'codetinder/setup');
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const connected = yield* runWizardIn({
        ...UNFETCHED,
        files: FILES,
        typed: ['down', 'down', '', publicKey, ...CONNECT],
      });
      assert.include(connected.output, PASTE);
      yield* assertConnected(connected, { privateKey: REPO_PRIVATE_KEY });
    }));
});

describe('a repository without CodeTinder', () => {
  test('is set up at once, then given an agent with the key it just got', () =>
    Effect.gen(function* () {
      // Keep guessed settings, yes to the pull request, then Enter alone connects an agent.
      const outcome = yield* runWizardIn({ files: FILES, typed: ['n', 'y', '', ...CONNECT] });
      assert.include(outcome.output, "origin/main doesn't have CodeTinder yet");
      assert.notInclude(outcome.output, MENU);
      assert.include(outcome.output, '(Y/n)');
      const [privateKey = ''] = outcome.savedKeys;
      const { publicKey } = yield* outcome.readConfig('codetinder/setup');
      assert.include(outcome.output, `Public key:  ${publicKey} (new, on codetinder/setup)`);
      assert.include(outcome.output, CODETINDER_GITHUB_APP_URL);
      yield* assertConnected(outcome, { privateKey });
    }));

  test('whose setup waits to be merged is given an agent by its key', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const world = { files: FILES, branches: ['codetinder/setup'] };
      const withPr = yield* runWizardIn({
        ...world,
        openPullRequests: [PR_URL],
        typed: ['', publicKey, ...CONNECT],
      });
      assert.include(withPr.output, `already has this pull request open: ${PR_URL}`);
      assert.include(withPr.output, 'Connect a coding agent now (paste publicKey)');
      assert.include(
        withPr.output,
        `https://github.com/ada/engine/blob/codetinder/setup/${PROJECT_CONFIG_PATH}`,
      );
      yield* assertConnected(withPr, { privateKey: REPO_PRIVATE_KEY });

      const withoutPr = yield* runWizardIn({ ...world, isGhReady: false, typed: ['down', ''] });
      assert.include(
        withoutPr.output,
        'https://github.com/ada/engine/compare/main...codetinder/setup?expand=1',
      );
      assert.include(withoutPr.output, 'git push origin --delete codetinder/setup');
      assert.include(withoutPr.output, 'Nothing was changed.');
      for (const { ran, savedKeys, output } of [withPr, withoutPr]) {
        assert.isFalse(ran.some(({ line }) => line.includes(' push ')));
        assert.deepStrictEqual(savedKeys, []);
        // The key this run made is of no use to anyone.
        assert.deepStrictEqual(
          (output.match(/v1\.[\w-]{43}/g) ?? []).filter(key => key !== publicKey),
          [],
        );
      }
    }));
});

describe('a repository with part of CodeTinder', () => {
  const WORKFLOW = { [CODETINDER_WORKFLOW_PATH]: 'name: Our own CodeTinder\n' };
  const KEYLESS = {
    ...FILES,
    ...WORKFLOW,
    [PRINCIPLES_PATH]: '# Ours\n',
    [PROJECT_CONFIG_PATH]: configWith({ agent: 'grok', ours: 1 }),
  };

  test('gets its first key without a change to its workflow', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: KEYLESS, typed: ['', 'y', '', ...CONNECT] });
      assert.include(outcome.output, `${PROJECT_CONFIG_PATH} on origin/main has no publicKey`);
      assert.include(outcome.output, 'Add repository key');
      assert.include(outcome.output, `Adds publicKey in ${PROJECT_CONFIG_PATH}`);
      assert.include(outcome.output, `Saves ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`);
      assert.notInclude(outcome.output, "can't open the credential");
      const { changes } = yield* outcome.readCommit('codetinder/rotate-key');
      assert.deepStrictEqual(changes, [`M ${PROJECT_CONFIG_PATH}`]);
      const [privateKey = ''] = outcome.savedKeys;
      assert.deepStrictEqual(
        JSON.parse(yield* outcome.readFile('codetinder/rotate-key', PROJECT_CONFIG_PATH)),
        {
          ...SETTINGS,
          agent: 'grok',
          ours: 1,
          publicKey: yield* deriveRepoPublicKey(privateKey),
        },
      );
      yield* assertConnected(outcome, { privateKey });
    }));

  test('can have its setup files updated, its key among them', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: KEYLESS, typed: ['down', '', 'y', 'n'] });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.deepStrictEqual(changes, [
        `M ${PROJECT_CONFIG_PATH}`,
        `M ${CODETINDER_WORKFLOW_PATH}`,
        'M CLAUDE.md',
      ]);
      assert.strictEqual(outcome.savedKeys.length, 1);
    }));

  test("never takes a symlink's target for its configuration", () =>
    Effect.gen(function* () {
      const { output } = yield* runWizardIn({
        files: { ...FILES, ...WORKFLOW, 'elsewhere/config.json': configWith({}) },
        symlinks: { '.codetinder': 'elsewhere' },
        typed: [],
      });
      assert.notInclude(output, 'Connect or switch coding agent');
      assert.include(output, 'Stopped.');
    }));

  test("makes no key for a configuration it can't read, and offers no agent", () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: { ...FILES, [PROJECT_CONFIG_PATH]: '{}\n' },
        typed: ['', 'y'],
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.deepStrictEqual(outcome.savedKeys, []);
      assert.include(outcome.output, `Next: ${PROJECT_CONFIG_PATH} needs a publicKey`);
      assert.notInclude(outcome.output, 'agent now?');
    }));
});

describe('a repository that is set up', () => {
  test('is given an agent from any directory, without a clone or gh', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      for (const directory of ['', 'packages/app']) {
        const outcome = yield* runWizardIn({
          files: { ...(yield* readyFiles), 'packages/app/index.js': '' },
          directory,
          typed: ['', ...CONNECT],
        });
        yield* assertConnected(outcome, { privateKey: REPO_PRIVATE_KEY });
        assert.include(outcome.output, `Public key:  ${publicKey} (origin/main)`);
        assert.isFalse(outcome.hasCloned);
        assert.isFalse(outcome.hasUsedGh);
      }
    }));

  test('is never read from a pull request that is checked out, or from the working tree', () =>
    Effect.gen(function* () {
      const attacker = yield* generateRepoKeyPair();
      const tampered = { [PROJECT_CONFIG_PATH]: configWith({ publicKey: attacker.publicKey }) };
      for (const world of [{ checkedOut: tampered }, { uncommitted: tampered }]) {
        const outcome = yield* runWizardIn({
          files: yield* readyFiles,
          ...world,
          typed: ['', ...CONNECT],
        });
        yield* assertConnected(outcome, { privateKey: REPO_PRIVATE_KEY });
        assert.notInclude(outcome.output, attacker.publicKey);
      }
      // One that only the working tree has isn't set up.
      const fresh = yield* runWizardIn({ files: FILES, uncommitted: tampered, typed: [] });
      assert.include(fresh.output, "origin/main doesn't have CodeTinder yet");
      assert.notInclude(fresh.output, attacker.publicKey);
    }));
});
