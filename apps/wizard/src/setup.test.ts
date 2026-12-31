import { deriveRepoPublicKey } from '@codetinder/cli-core';
import { testLayer } from '@codetinder/cli-core/testing';
import {
  AGENT_RULES_SNIPPET,
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  renderGitHubWorkflow,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import type * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Queue from 'effect/Queue';
import * as Terminal from 'effect/Terminal';
import { editProjectSettings } from './setup';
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

/** Keep guessed settings, yes to the agent-rules edit and the pull request, and no agent for now. */
const PROPOSE_FRESH = ['n', 'y', 'y', 'n'];
/** Yes to the pull request, and no agent for now (when config already exists). */
const PROPOSE = ['y', 'n'];
/** The choices of a repository that is set up. */
const UPDATE = ['down', ''];
const ROTATE = ['down', 'down', ''];
const REMOVE = ['down', 'down', 'down', ''];

describe('setting a repository up', () => {
  test('pushes a branch from a clone of its own and opens the pull request with gh', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: FILES, typed: PROPOSE_FRESH });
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
      assert.include(outcome.pullRequest?.stdin, CODETINDER_GITHUB_APP_URL);
      for (const text of [
        'Repository:   ada/engine',
        'Remote:       origin',
        'Base branch:  main',
        'New branch:   codetinder/setup',
        `create ${CODETINDER_WORKFLOW_PATH}`,
        'update CLAUDE.md',
        `Settings (${PROJECT_CONFIG_PATH}, guessed):`,
        'install:   pnpm install --frozen-lockfile',
        'test:      (auto: agent picks minimal tests)',
        'proposal:  pull-request',
        'tone:      mischievous',
        PR_URL,
        `Adds publicKey in ${PROJECT_CONFIG_PATH}`,
        `Saves ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`,
        SAVE_KEY_LINE,
        CODETINDER_GITHUB_APP_URL,
      ]) {
        assert.include(outcome.output, text);
      }
      assert.include(outcome.rawScreen, 'Reading ada/engine…');
      assert.isBelow(
        outcome.output.indexOf('install:   pnpm install --frozen-lockfile'),
        outcome.output.indexOf('Open this pull request on ada/engine?'),
      );
      const [privateKey = '', ...otherKeys] = outcome.savedKeys;
      assert.deepStrictEqual(otherKeys, []);
      const { publicKey } = yield* outcome.readConfig('codetinder/setup');
      assert.strictEqual(publicKey, yield* deriveRepoPublicKey(privateKey));
      assert.notInclude(outcome.output, privateKey);
      assert.include(outcome.output, `Next: run \`${WIZARD_CONNECT_AGENT_COMMAND}\``);
      assert.include(
        outcome.output,
        `pass it the repository's public key:\n\n${WIZARD_CONNECT_AGENT_COMMAND} --public-key ${publicKey}`,
      );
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

  test('omits test by default (including monorepos), supports custom override, and clearing back to auto', () =>
    Effect.gen(function* () {
      const monorepoFiles = { ...FILES, 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' };
      const kept = yield* runWizardIn({ files: monorepoFiles, typed: PROPOSE_FRESH });
      assert.strictEqual(kept.exit._tag, 'Success');
      const keptCommit = yield* kept.readCommit('codetinder/setup');
      assert.notInclude(keptCommit.changes, 'A .codetinder/test.mjs');
      const keptConfig = yield* kept.readConfig('codetinder/setup');
      assert.isUndefined(keptConfig.test);
      assert.isFalse(Object.hasOwn(keptConfig, 'test'));
      assert.include(kept.output, 'test:      (auto: agent picks minimal tests)');

      const edited = yield* runWizardIn({
        files: monorepoFiles,
        typed: [
          'y',
          'ctrl+u',
          'pnpm install',
          'pnpm turbo test',
          'down',
          '',
          'down',
          '',
          'y',
          'y',
          'n',
        ],
      });
      assert.strictEqual(edited.exit._tag, 'Success');
      const editedCommit = yield* edited.readCommit('codetinder/setup');
      assert.notInclude(editedCommit.changes, 'A .codetinder/test.mjs');
      const editedConfig = yield* edited.readConfig('codetinder/setup');
      assert.strictEqual(editedConfig.install, 'pnpm install');
      assert.strictEqual(editedConfig.test, 'pnpm turbo test');
      assert.strictEqual(editedConfig.proposal, 'push');
      assert.strictEqual(editedConfig.tone, 'plain');
      assert.include(edited.output, `Settings (${PROJECT_CONFIG_PATH}):`);
      assert.include(edited.output, 'test:      pnpm turbo test');

      const pushAuto = yield* runWizardIn({
        files: monorepoFiles,
        typed: ['y', '', '   ', 'down', '', '', 'y', 'y', 'n'],
      });
      assert.strictEqual(pushAuto.exit._tag, 'Success');
      const pushAutoConfig = yield* pushAuto.readConfig('codetinder/setup');
      assert.isFalse(Object.hasOwn(pushAutoConfig, 'test'));
      assert.strictEqual(pushAutoConfig.proposal, 'push');
      assert.include(pushAuto.output, 'test:      (auto: agent picks minimal tests)');

      // Clearing a previously set test command returns settings without `test`.
      const keys = yield* Queue.make<Terminal.UserInput, Cause.Done>();
      yield* Queue.offerAll(keys, [
        { input: Option.some(''), key: { name: 'return', ctrl: false, meta: false, shift: false } },
        { input: Option.none(), key: { name: 'u', ctrl: true, meta: false, shift: false } },
        { input: Option.some(''), key: { name: 'return', ctrl: false, meta: false, shift: false } },
        { input: Option.some(''), key: { name: 'return', ctrl: false, meta: false, shift: false } },
        { input: Option.some(''), key: { name: 'return', ctrl: false, meta: false, shift: false } },
      ]);
      yield* Queue.end(keys);
      const terminal = Terminal.make({
        columns: Effect.succeed(200),
        rows: Effect.succeed(50),
        size: Effect.gen(function* () {
          const sizes = yield* Queue.make<Terminal.Size, Cause.Done>();
          yield* Queue.offer(sizes, { columns: 200, rows: 50 });
          yield* Effect.addFinalizer(() => Queue.end(sizes));
          return sizes;
        }),
        readInput: Effect.succeed(keys),
        readLine: Effect.fail(new Terminal.QuitError({})),
        display: () => Effect.void,
      });
      const cleared = yield* editProjectSettings({
        install: 'pnpm install',
        test: 'pnpm turbo test',
        proposal: 'pull-request',
        tone: 'mischievous',
      }).pipe(Effect.provide(Layer.succeed(Terminal.Terminal, terminal)));
      assert.deepStrictEqual(cleared, {
        install: 'pnpm install',
        proposal: 'pull-request',
        tone: 'mischievous',
      });
      assert.isFalse(Object.hasOwn(cleared, 'test'));
    }));

  test("commits as the checkout's own identity, to a default branch of any name", () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: FILES,
        defaultBranch: 'release/next',
        config: { 'user.name': 'Ada', 'user.email': 'ada@work.example' },
        typed: PROPOSE_FRESH,
      });
      const { author } = yield* outcome.readCommit('codetinder/setup');
      assert.strictEqual(author, 'Ada <ada@work.example>');
      assert.include(outcome.pullRequest?.line, '--base release/next');
    }));

  test('creates a file the repository ignores', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: { '.gitignore': 'AGENTS.md\n', 'package.json': '{}\n' },
        typed: PROPOSE_FRESH,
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
        // Keep settings, yes, how to save the key, saved, whether to open the page, no agent.
        const outcome = yield* runWizardIn({
          ...world,
          typed: ['n', 'y', 'y', '', '', ...choice, 'n'],
        });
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
        assert.include(outcome.output, `Next: run \`${WIZARD_CONNECT_AGENT_COMMAND}\``);
        assert.include(outcome.output, CODETINDER_GITHUB_APP_URL);
      }
      // Stopped at that prompt, it has opened no page of its own accord.
      const stopped = yield* runWizardIn({ ...world, typed: ['n', 'y', 'y', '', ''] });
      assert.include(stopped.output, COMPARE_URL);
      assert.include(stopped.output, 'Stopped.');
      assert.deepStrictEqual(stopped.opened, [SECRETS_URL]);
    }));

  test('defaults the pull request confirmation to yes', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: FILES, typed: ['n', 'y', '', 'n'] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.rawScreen, 'Open this pull request on ada/engine?');
      assert.include(outcome.rawScreen, '(Y/n)');
      assert.include(outcome.branchNames, 'codetinder/setup');
    }));

  test('pushes nothing when declined or stopped', () =>
    Effect.gen(function* () {
      for (const [typed, says] of [
        [['n', 'y', 'n'], 'Nothing was pushed.'],
        [[], 'Stopped.'],
      ] as const) {
        const outcome = yield* runWizardIn({ files: FILES, typed });
        assert.strictEqual(outcome.exit._tag, 'Success');
        assert.include(outcome.output, `create ${CODETINDER_WORKFLOW_PATH}`);
        assert.include(outcome.output, says);
        assert.deepStrictEqual(outcome.branchNames, ['main']);
        assert.deepStrictEqual(outcome.savedKeys, []);
        assert.notInclude(outcome.output, 'Next:');
        assert.notInclude(outcome.output, CODETINDER_GITHUB_APP_URL);
      }
    }));

  test('never writes through a symlinked directory', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: FILES,
        symlinks: { '.codetinder': '../outside' },
        typed: ['y', 'y'],
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.deepStrictEqual(changes, [`A ${CODETINDER_WORKFLOW_PATH}`, 'M CLAUDE.md']);
      assert.include(outcome.output, `Left untouched: ${PROJECT_CONFIG_PATH}`);
      // There is no key to connect an agent with.
      assert.deepStrictEqual(outcome.savedKeys, []);
      assert.include(outcome.output, `Next: ${PROJECT_CONFIG_PATH} needs a publicKey`);
      assert.notInclude(outcome.output, 'agent now?');
    }));

  test('pushes where the remote does, when that is the same repository', () =>
    Effect.gen(function* () {
      const pushUrl = 'https://github.com/ADA/engine.git';
      const same = yield* runWizardIn({
        files: FILES,
        pushUrls: { origin: pushUrl },
        typed: PROPOSE_FRESH,
      });
      assert.include(same.branchNames, 'codetinder/setup');
      assert.isTrue(
        same.ran.some(({ line }) => line.endsWith(`set-url --push origin -- ${pushUrl}`)),
      );

      const other = yield* runWizardIn({
        files: FILES,
        pushUrls: { origin: 'https://github.com/lin/kernel.git' },
        typed: PROPOSE_FRESH,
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
        [true, [...UPDATE, 'y', 'y']],
        [false, [...UPDATE, 'y', 'y', 'down', '']],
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
      assert.notInclude(outcome.output, CODETINDER_GITHUB_APP_URL);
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
      assert.notInclude(outcome.output, CODETINDER_GITHUB_APP_URL);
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

describe('the agent-rules edit', () => {
  const PREVIEW_RULE = '─'.repeat(60);
  const INCLUDE = 'Include this agent-rules edit in the pull request?';

  test('is shown as lines added, with a symlink to it, and included once allowed', () =>
    Effect.gen(function* () {
      const { 'CLAUDE.md': _claude, ...withoutClaude } = FILES;
      const outcome = yield* runWizardIn({
        files: { ...withoutClaude, 'AGENTS.md': '# Agents\n' },
        symlinks: { 'CLAUDE.md': 'AGENTS.md' },
        typed: PROPOSE_FRESH,
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(
        outcome.logged,
        [
          'AGENTS.md (appends at end of file)',
          PREVIEW_RULE,
          '+ <!-- codetinder:principles -->',
          '+ ## Coding principles',
          '+',
          `+ Before writing or editing code, read \`${PRINCIPLES_PATH}\` and follow`,
        ].join('\n'),
      );
      assert.include(outcome.logged, `+ <!-- /codetinder:principles -->\n${PREVIEW_RULE}`);
      assert.include(
        outcome.logged,
        '`CLAUDE.md` is a symlink to `AGENTS.md`, which this pull request updates.',
      );
      assert.include(outcome.logged, '.cursor/rules/');
      assert.include(outcome.rawScreen, INCLUDE);
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.include(changes, 'M AGENTS.md');
    }));

  test('is left out when declined, with the rule to add by hand', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({ files: FILES, typed: ['n', 'n', 'y', 'n'] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.deepStrictEqual(changes, [
        `A ${PROJECT_CONFIG_PATH}`,
        `A ${PRINCIPLES_PATH}`,
        `A ${CODETINDER_WORKFLOW_PATH}`,
      ]);
      assert.include(outcome.logged, AGENT_RULES_SNIPPET);
      // The summary before the last question names only what is pushed.
      const lastSummary = outcome.logged.slice(
        outcome.logged.lastIndexOf('The pull request will:'),
      );
      assert.notInclude(lastSummary, 'CLAUDE.md');
      assert.include(
        outcome.pullRequest?.stdin,
        `Point your coding agents at \`${PRINCIPLES_PATH}\``,
      );
    }));

  test('creates AGENTS.md only when asked to, where there is no agent instruction file', () =>
    Effect.gen(function* () {
      const files = { 'package.json': '{}\n' };
      // Enter alone keeps the default, which is no.
      const declined = yield* runWizardIn({ files, typed: ['n', '', 'y', 'n'] });
      assert.include(declined.logged, `AGENTS.md (new file)\n${PREVIEW_RULE}\n+ # Instructions`);
      assert.include(declined.rawScreen, 'Create AGENTS.md with this coding-principles pointer?');
      assert.notInclude((yield* declined.readCommit('codetinder/setup')).changes, 'A AGENTS.md');
      const created = yield* runWizardIn({ files, typed: PROPOSE_FRESH });
      assert.include((yield* created.readCommit('codetinder/setup')).changes, 'A AGENTS.md');
    }));

  test('declined, pushes nothing when it was the only change', () =>
    Effect.gen(function* () {
      const outcome = yield* runWizardIn({
        files: {
          ...FILES,
          [CODETINDER_WORKFLOW_PATH]: renderGitHubWorkflow(),
          [PROJECT_CONFIG_PATH]: configWith({ publicKey: PUBLIC_KEY }),
          [PRINCIPLES_PATH]: '# Ours\n',
        },
        typed: [...UPDATE, 'n'],
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(
        outcome.logged,
        'Nothing else to change on ada/engine, so nothing was pushed.',
      );
      assert.notInclude(outcome.rawScreen, 'Open this pull request');
      assert.deepStrictEqual(outcome.branchNames, ['main']);
      assert.deepStrictEqual(outcome.savedKeys, []);
    }));
});
