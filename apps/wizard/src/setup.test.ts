import { deriveRepoPublicKey } from '@codetinder/cli-core';
import { testLayer } from '@codetinder/cli-core/testing';
import {
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  renderGitHubWorkflow,
  WIZARD_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import {
  configWith,
  FILES,
  PR_URL,
  runWizardIn,
  SAVE_KEY_LINE,
  SECRETS_URL,
  SETTINGS,
} from './test-support';

const PUBLIC_KEY = `v1.${'public-key-'.padEnd(43, 'A')}`;
const COMPARE_URL = 'https://github.com/ada/engine/compare/main...codetinder/setup?expand=1';

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runWizardIn>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

/** Yes to the pull request, and no agent for now. */
const PROPOSE = ['y', 'n'];
/** The choices of a repository that is set up. */
const UPDATE = ['down', ''];
const ROTATE = ['down', 'down', ''];
const REMOVE = ['down', 'down', 'down', ''];

describe('setting a repository up', () => {
  test('pushes a branch from a clone of its own and opens the pull request with gh', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: FILES, typed: PROPOSE });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.deepStrictEqual(yield* outcome.readCommit('codetinder/setup'), {
        changes: [
          `A ${PROJECT_CONFIG_PATH}`,
          `A ${PRINCIPLES_PATH}`,
          `A ${CODETINDER_WORKFLOW_PATH}`,
          'M CLAUDE.md',
        ],
        subject: 'Add CodeTinder 💘',
        author: 'Global <global@example.com>',
        parentCount: '1',
      });
      assert.strictEqual(
        yield* outcome.readFile('codetinder/setup', CODETINDER_WORKFLOW_PATH),
        renderGitHubWorkflow(),
      );
      assert.include(
        yield* outcome.readFile('codetinder/setup', PROJECT_CONFIG_PATH),
        'pnpm install --frozen-lockfile',
      );
      assert.strictEqual(
        outcome.pullRequest?.line,
        'gh pr create --repo github.com/ada/engine --base main --head codetinder/setup --title Add CodeTinder 💘 --body-file -',
      );
      assert.include(outcome.pullRequest?.stdin, 'Merging this pull request connects CodeTinder');
      for (const text of [
        'Repository:   ada/engine',
        'Remote:       origin',
        'Base branch:  main',
        'New branch:   codetinder/setup',
        `create ${CODETINDER_WORKFLOW_PATH}`,
        'update CLAUDE.md',
        PR_URL,
        `Adds publicKey in ${PROJECT_CONFIG_PATH}`,
        `Saves ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`,
        SAVE_KEY_LINE,
      ]) {
        assert.include(outcome.output, text);
      }
      const [privateKey = '', ...otherKeys] = outcome.savedKeys;
      assert.deepStrictEqual(otherKeys, []);
      const { publicKey } = yield* outcome.readConfig('codetinder/setup');
      assert.strictEqual(publicKey, yield* deriveRepoPublicKey(privateKey));
      assert.notInclude(outcome.output, privateKey);
      assert.include(outcome.output, `Next: run \`${WIZARD_COMMAND}\` again`);
      assert.include(outcome.output, `paste the repository's public key there:\n\n${publicKey}`);
      // Saved as soon as the branch is there, before anything else can stop the run.
      const lines = outcome.ran.map(({ line }) => line);
      const saveIndex = lines.indexOf(SAVE_KEY_LINE);
      assert.isAbove(
        saveIndex,
        lines.findIndex(line => line.includes(' push ')),
      );
      assert.isBelow(
        saveIndex,
        lines.findIndex(line => line.startsWith('gh pr create')),
      );
      for (const { env } of outcome.ran) {
        assert.property(env, REPO_PRIVATE_KEY_SECRET_NAME);
        assert.isUndefined(env[REPO_PRIVATE_KEY_SECRET_NAME]);
      }
      // Set in a git hook, it would lead every command to the developer's own repository.
      for (const { env } of outcome.ran.filter(({ line }) => line.startsWith('git '))) {
        assert.property(env, 'GIT_DIR');
        assert.isUndefined(env.GIT_DIR);
      }
    }));

  test("commits as the checkout's own identity, to a default branch of any name", () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: FILES,
        defaultBranch: 'release/next',
        config: { 'user.name': 'Ada', 'user.email': 'ada@work.example' },
        typed: PROPOSE,
      });
      const { author } = yield* outcome.readCommit('codetinder/setup');
      assert.strictEqual(author, 'Ada <ada@work.example>');
      assert.include(outcome.pullRequest?.line, '--base release/next');
    }));

  test('creates a file the repository ignores', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: { '.gitignore': 'AGENTS.md\n', 'package.json': '{}\n' },
        typed: PROPOSE,
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.include(changes, 'A AGENTS.md');
    }));

  test('without gh, has the key saved by hand, then offers the filled-in page', () =>
    Effect.gen(function* () {
      const world = { files: FILES, isGhReady: false };
      for (const [choice, isOpened] of [
        [[''], true],
        [['down', ''], false],
      ] as const) {
        // Yes, how to save the key, saved, then whether to open the page, and no agent for now.
        const outcome = yield* runWizardIn({ ...world, typed: ['y', '', '', ...choice, 'n'] });
        assert.strictEqual(outcome.exit._tag, 'Success');
        assert.include(outcome.branchNames, 'codetinder/setup');
        assert.include(outcome.output, '(no `gh` needed)');
        assert.include(outcome.output, `Save it at:   ${SECRETS_URL}`);
        assert.include(outcome.output, COMPARE_URL);
        assert.include(outcome.output, "I've opened it");
        const [secretsPage, ...pages] = outcome.opened;
        assert.strictEqual(secretsPage, SECRETS_URL);
        assert.strictEqual(pages.length, isOpened ? 1 : 0);
        assert.isTrue(pages.every(url => url.startsWith(COMPARE_URL)));
        assert.isUndefined(outcome.pullRequest);
        assert.include(outcome.output, `Next: run \`${WIZARD_COMMAND}\``);
      }
      // Stopped at that prompt, it has opened no page of its own accord.
      const stopped = yield* runWizardIn({ ...world, typed: ['y', '', ''] });
      assert.include(stopped.output, COMPARE_URL);
      assert.include(stopped.output, 'Stopped.');
      assert.deepStrictEqual(stopped.opened, [SECRETS_URL]);
    }));

  test('has the key saved by hand when gh fails, and says how to recover if that is stopped', () =>
    Effect.gen(function* () {
      const world = { files: FILES, failing: 'gh secret set' };
      // Yes, how to save the key, saved, then no agent for now.
      const rescued = yield* runWizardIn({ ...world, typed: ['y', '', '', 'n'] });
      assert.strictEqual(rescued.exit._tag, 'Success');
      assert.include(
        rescued.output,
        "couldn't save CODETINDER_REPO_PRIVATE_KEY: the server said no",
      );
      assert.deepStrictEqual(rescued.opened, [SECRETS_URL]);
      assert.include(rescued.output, PR_URL);

      const stopped = yield* runWizardIn({ ...world, typed: ['y'] });
      assert.strictEqual(stopped.exit._tag, 'Success');
      assert.include(
        stopped.output,
        `git push origin --delete codetinder/setup\` and run \`${WIZARD_COMMAND}\` again`,
      );
      assert.include(stopped.output, 'choose "Rotate encryption key"');
      assert.include(stopped.output, 'Stopped.');
      assert.isUndefined(stopped.pullRequest);
    }));

  test('falls back to that page, with why, when gh cannot open the pull request', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: FILES,
        failing: 'gh pr create',
        typed: ['y', 'down', '', 'n'],
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, "`gh` couldn't open the pull request: the server said no");
      assert.include(outcome.output, COMPARE_URL);
      assert.deepStrictEqual(outcome.opened, []);
    }));

  test('pushes nothing when declined or stopped', () =>
    Effect.gen(function* () {
      for (const [typed, says] of [
        [['n'], 'Nothing was pushed.'],
        [[], 'Stopped.'],
      ] as const) {
        const outcome = yield* runWizardIn({ files: FILES, typed });
        assert.strictEqual(outcome.exit._tag, 'Success');
        assert.include(outcome.output, `create ${CODETINDER_WORKFLOW_PATH}`);
        assert.include(outcome.output, says);
        assert.deepStrictEqual(outcome.branchNames, ['main']);
        assert.deepStrictEqual(outcome.savedKeys, []);
        assert.notInclude(outcome.output, 'Next:');
      }
    }));

  test('leaves a symlinked instruction file as it is, and says so', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: { 'AGENTS.md': '# Rules\n' },
        symlinks: { 'CLAUDE.md': 'AGENTS.md' },
        typed: PROPOSE,
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.include(changes, 'M AGENTS.md');
      assert.isFalse(changes.some(change => change.endsWith('CLAUDE.md')));
      assert.include(outcome.output, 'Left untouched: CLAUDE.md, because it is a symlink');
    }));

  test('never writes through a symlinked directory', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: FILES,
        symlinks: { '.codetinder': '../outside' },
        typed: ['y'],
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.deepStrictEqual(changes, [`A ${CODETINDER_WORKFLOW_PATH}`, 'M CLAUDE.md']);
      assert.include(outcome.output, `Left untouched: ${PROJECT_CONFIG_PATH}`);
      // There is no key to connect an agent with.
      assert.deepStrictEqual(outcome.savedKeys, []);
      assert.include(outcome.output, `Next: ${PROJECT_CONFIG_PATH} needs a publicKey`);
      assert.notInclude(outcome.output, 'agent now?');
    }));

  test('fails when a directory is where one of its files goes', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: { [`${PROJECT_CONFIG_PATH}/oops`]: '' },
        typed: [''],
      });
      assert.include(outcome.failure, `${PROJECT_CONFIG_PATH} isn't a regular file`);
      assert.deepStrictEqual(outcome.branchNames, ['main']);
    }));

  test("says what git said when the repository can't be read or pushed to", () =>
    Effect.gen(function* () {
      const unreadable = yield* runWizardIn({ files: FILES, failing: 'git ls-remote', typed: [] });
      assert.include(unreadable.failure, "Couldn't read ada/engine from the git remote");
      assert.include(unreadable.failure, 'the server said no');
      const unpushable = yield* runWizardIn({
        files: FILES,
        failing: 'git -c core.hooksPath=/dev/null push',
        typed: ['y'],
      });
      assert.include(unpushable.failure, 'Nothing was pushed to ada/engine');
      assert.deepStrictEqual(unpushable.savedKeys, []);
      assert.isUndefined(unpushable.pullRequest);
    }));

  test('asks for a first commit in an empty repository', () =>
    Effect.gen(function* () {
      // Nothing has been fetched: set up anyway.
      const { failure } = yield* runWizardIn({ typed: ['down', ''] });
      assert.include(failure, 'ada/engine has no commits on a default branch yet. Push one');
    }));

  test('pushes where the remote does, when that is the same repository', () =>
    Effect.gen(function* () {
      const pushUrl = 'https://github.com/ADA/engine.git';
      const same = yield* runWizardIn({
        files: FILES,
        pushUrls: { origin: pushUrl },
        typed: PROPOSE,
      });
      assert.include(same.branchNames, 'codetinder/setup');
      assert.isTrue(
        same.ran.some(({ line }) => line.endsWith(`set-url --push origin -- ${pushUrl}`)),
      );

      const other = yield* runWizardIn({
        files: FILES,
        pushUrls: { origin: 'https://github.com/lin/kernel.git' },
        typed: PROPOSE,
      });
      assert.include(other.failure, 'points to a different repository than ada/engine');
      assert.deepStrictEqual(other.branchNames, ['main']);
    }));
});

describe('updating a repository that is set up', () => {
  const OUTDATED = {
    ...FILES,
    [CODETINDER_WORKFLOW_PATH]: 'name: An older CodeTinder\n',
    [PROJECT_CONFIG_PATH]: configWith({ publicKey: PUBLIC_KEY, agent: 'grok' }),
    [PRINCIPLES_PATH]: '# Ours\n',
  };

  test('changes its workflow, and neither its key nor its agent', () =>
    Effect.gen(function* () {
      // Without gh, too: there is no new key to save.
      for (const [isGhReady, typed] of [
        [true, [...UPDATE, 'y']],
        [false, [...UPDATE, 'y', 'down', '']],
      ] as const) {
        const outcome = yield* runWizardIn({ files: OUTDATED, isGhReady, typed });
        assert.strictEqual(outcome.exit._tag, 'Success');
        assert.notInclude(outcome.output, 'Stopped.');
        const { changes } = yield* outcome.readCommit('codetinder/setup');
        assert.deepStrictEqual(changes, [`M ${CODETINDER_WORKFLOW_PATH}`, 'M CLAUDE.md']);
        assert.deepStrictEqual(outcome.savedKeys, []);
        assert.notInclude(outcome.output, 'new key pair');
        assert.notInclude(outcome.output, 'agent now?');
      }
    }));

  test('says so and stops when there is nothing to update, whose branch may still be there', () =>
    Effect.gen(function* () {
      const first = yield* runWizardIn({ files: FILES, typed: PROPOSE });
      const installed = Object.fromEntries(
        yield* Effect.forEach(
          [CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH, PRINCIPLES_PATH, 'CLAUDE.md'],
          file =>
            first
              .readFile('codetinder/setup', file)
              .pipe(Effect.map(content => [file, content] as const)),
        ),
      );
      const files = { ...FILES, ...installed };
      const outcome = yield* runWizardIn({
        files,
        branches: ['codetinder/setup'],
        typed: UPDATE,
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Nothing to update: ada/engine has the latest setup files.');
      assert.notInclude(outcome.output, 'Stopped.');
      assert.notInclude(outcome.output, 'agent now?');
      assert.isFalse(outcome.ran.some(({ line }) => line.includes(' push ')));

      // A checkout that hasn't fetched the merge yet takes it for a new repository.
      const behind = yield* runWizardIn({
        files: FILES,
        mergedSince: installed,
        typed: ['', '', '', 'n'],
      });
      assert.include(behind.output, 'Nothing to update');
      assert.include(behind.output, 'Connect a coding agent now?');
      const { publicKey } = yield* behind.readConfig('main');
      assert.include(behind.output, `Public key:  ${publicKey} (origin/main)`);
    }));
});

describe('rotating the encryption key', () => {
  const ROTATED = {
    ...FILES,
    [CODETINDER_WORKFLOW_PATH]: 'name: An older CodeTinder\n',
    [PROJECT_CONFIG_PATH]: configWith({ publicKey: PUBLIC_KEY, ours: { kept: true } }),
  };

  test('replaces the key pair, and nothing else', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: ROTATED, typed: [...ROTATE, ...PROPOSE] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      const { changes, subject } = yield* outcome.readCommit('codetinder/rotate-key');
      assert.deepStrictEqual(changes, [`M ${PROJECT_CONFIG_PATH}`]);
      assert.strictEqual(subject, 'Rotate CodeTinder repository key');
      const publicKey = yield* deriveRepoPublicKey(outcome.savedKeys[0] ?? '');
      assert.notStrictEqual(publicKey, PUBLIC_KEY);
      // A field CodeTinder doesn't know stays, too.
      assert.deepStrictEqual(
        JSON.parse(yield* outcome.readFile('codetinder/rotate-key', PROJECT_CONFIG_PATH)),
        { ...SETTINGS, publicKey, ours: { kept: true } },
      );
      assert.include(outcome.pullRequest?.line, '--head codetinder/rotate-key');
      assert.include(outcome.pullRequest?.stdin, `\`${publicKey}\``);
      for (const text of [
        `Updates publicKey in ${PROJECT_CONFIG_PATH}`,
        `Replaces ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`,
        SAVE_KEY_LINE,
        "can't run your agent until you connect it again",
        "also revoke or renew your agent's token",
        'Next: merge the pull request and run `git fetch origin`',
        'remove the old stored credential on https://codetinder.dev/projects/ada/engine',
      ]) {
        assert.include(outcome.output, text);
      }
    }));

  test('goes on to connect an agent with the new key', () =>
    Effect.gen(function* () {
      // Yes, connect one now, the first agent, its subscription, then no to the plan.
      const outcome = yield* runWizardIn({
        files: ROTATED,
        typed: [...ROTATE, 'y', '', '', '', 'n'],
      });
      const publicKey = yield* deriveRepoPublicKey(outcome.savedKeys[0] ?? '');
      assert.include(outcome.output, `Public key:  ${publicKey} (new, on codetinder/rotate-key)`);
      assert.include(outcome.output, 'Connect Claude to ada/engine?');
    }));

  test('saves no key when declined, or when the push fails', () =>
    Effect.gen(function* () {
      for (const world of [
        { typed: [...ROTATE, 'n'] },
        { typed: [...ROTATE, 'y'], failing: 'git -c core.hooksPath=/dev/null push' },
      ]) {
        const outcome = yield* runWizardIn({ files: ROTATED, ...world });
        assert.deepStrictEqual(outcome.savedKeys, []);
        assert.deepStrictEqual(outcome.branchNames, ['main']);
      }
    }));

  test("never names a key of its own for a branch that's there already", () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: ROTATED,
        branches: ['codetinder/rotate-key'],
        typed: [...ROTATE, 'down', ''],
      });
      assert.include(outcome.output, '/compare/main...codetinder/rotate-key?expand=1');
      assert.include(
        outcome.output,
        `https://github.com/ada/engine/blob/codetinder/rotate-key/${PROJECT_CONFIG_PATH}`,
      );
      assert.notMatch(outcome.output, /v1\.[\w-]{43}/);
      assert.deepStrictEqual(outcome.savedKeys, []);
    }));

  test("says when the configuration isn't there to change any more", () =>
    Effect.gen(function* () {
      for (const [world, says] of [
        [
          { mergedSince: { [PROJECT_CONFIG_PATH]: '{}\n' } },
          `${PROJECT_CONFIG_PATH} on main isn't valid.`,
        ],
        [
          { removedSince: [PROJECT_CONFIG_PATH] },
          `ada/engine no longer has ${PROJECT_CONFIG_PATH} on main.`,
        ],
      ] as const) {
        const outcome = yield* runWizardIn({ files: ROTATED, ...world, typed: ROTATE });
        assert.include(outcome.failure, says);
        assert.deepStrictEqual(outcome.branchNames, ['main']);
      }
    }));
});

describe('removing CodeTinder', () => {
  const INSTALLED = {
    ...FILES,
    [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder\n',
    [PROJECT_CONFIG_PATH]: configWith({ publicKey: PUBLIC_KEY }),
    [PRINCIPLES_PATH]: '# Ours\n',
  };

  test('removes the workflow and the config, and keeps the principles', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: INSTALLED, typed: [...REMOVE, 'y'] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      const { changes, subject } = yield* outcome.readCommit('codetinder/remove');
      assert.deepStrictEqual(changes, [
        `D ${PROJECT_CONFIG_PATH}`,
        `D ${CODETINDER_WORKFLOW_PATH}`,
      ]);
      assert.strictEqual(subject, 'Remove CodeTinder 💔');
      assert.include(outcome.pullRequest?.line, '--head codetinder/remove');
      assert.include(outcome.output, `delete ${CODETINDER_WORKFLOW_PATH}`);
      assert.include(outcome.output, `${PRINCIPLES_PATH} stays`);
      assert.include(outcome.output, SECRETS_URL);
      assert.notInclude(outcome.output, 'Next:');
      assert.notInclude(outcome.output, 'agent now?');
    }));

  test('says when there is nothing left to remove', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: INSTALLED,
        removedSince: [CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH],
        typed: REMOVE,
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Nothing to remove: ada/engine has no CodeTinder workflow');
      assert.deepStrictEqual(outcome.branchNames, ['main']);
    }));

  test('never pushes over a branch that is there already', () =>
    Effect.gen(function* () {
      const world = { files: INSTALLED, branches: ['codetinder/remove'], typed: REMOVE };
      const withPr = yield* runWizardIn({ ...world, openPullRequests: [PR_URL] });
      assert.include(withPr.output, `already has this pull request open: ${PR_URL}`);
      const withoutPr = yield* runWizardIn(world);
      assert.include(withoutPr.output, 'git push origin --delete codetinder/remove');
      for (const { exit, pullRequest, ran, output } of [withPr, withoutPr]) {
        assert.strictEqual(exit._tag, 'Success');
        assert.isUndefined(pullRequest);
        assert.isFalse(ran.some(({ line }) => line.includes(' push ')));
        assert.notInclude(output, 'paste publicKey');
      }
    }));
});
