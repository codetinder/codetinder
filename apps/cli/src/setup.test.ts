import {
  AUTH_KEY_SECRET_NAME,
  CODETINDER_WORKFLOW_PATH,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  renderGitHubWorkflow,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import { CliLayer, cli } from './app';
import { git } from './shell';
import {
  commitFiles,
  consoleText,
  endedProcess,
  type RepoFiles,
  testLayer,
  typingTerminal,
} from './test-support';

const ORIGIN_URL = 'git@github.com:ada/engine.git';
const PR_URL = 'https://github.com/ada/engine/pull/7';

type Ran = {
  readonly line: string;
  readonly stdin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

type World = {
  /** The repository's files on GitHub; none for one without a commit. */
  readonly files?: RepoFiles | undefined;
  /** Symlinks there, by path. */
  readonly symlinks?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
  /** The branches GitHub has besides. */
  readonly branches?: readonly string[];
  /** The checkout's remotes; every one on GitHub leads to the same repository here. */
  readonly remotes?: Readonly<Record<string, string>>;
  /** The remote the checkout's branch tracks. */
  readonly trackedRemote?: string;
  /** The checkout's own git configuration. */
  readonly config?: Readonly<Record<string, string>>;
  /** What is typed at the prompts in turn (see `typingTerminal`). None: no terminal. */
  readonly typed?: readonly string[];
  readonly isGhReady?: boolean;
  readonly openPullRequests?: readonly string[];
  /** The start of a command that fails. */
  readonly failing?: string;
};

/** Every file under `dir`, with its text. */
const snapshot = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(dir, { recursive: true });
  const entries = yield* Effect.forEach(names.toSorted(), name =>
    fs.readFileString(path.join(dir, name)).pipe(
      Effect.orElseSucceed(() => 'a directory'),
      Effect.map(text => [name, text] as const),
    ),
  );
  return Object.fromEntries(entries);
});

/**
 * Runs `codetinder setup` in a checkout with uncommitted work. git is real, over a bare repository in
 * GitHub's place; `gh` and the browser are only recorded.
 */
const runSetup = (
  args: readonly string[],
  {
    files,
    symlinks = {},
    defaultBranch = 'main',
    branches = [],
    remotes = { origin: ORIGIN_URL },
    trackedRemote,
    config = {},
    typed,
    isGhReady = true,
    openPullRequests = [],
    failing,
  }: World,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
    const bare = path.join(dir, 'github.git');
    const checkout = path.join(dir, 'checkout');
    yield* git(dir, ['init', '--quiet', '--bare', `--initial-branch=${defaultBranch}`, bare]);
    yield* git(dir, ['init', '--quiet', `--initial-branch=${defaultBranch}`, checkout]);
    yield* Effect.forEach(Object.entries(symlinks), ([name, target]) =>
      fs.symlink(target, path.join(checkout, name)),
    );
    if (files !== undefined) {
      yield* commitFiles(checkout, files);
      yield* git(checkout, [
        'push',
        '--quiet',
        bare,
        ...[defaultBranch, ...branches].map(branch => `HEAD:refs/heads/${branch}`),
      ]);
      const trackingName = trackedRemote ?? 'origin';
      yield* git(checkout, ['update-ref', `refs/remotes/${trackingName}/${defaultBranch}`, 'HEAD']);
    }
    yield* Effect.forEach(Object.entries(remotes), ([name, url]) =>
      git(checkout, ['remote', 'add', name, url]),
    );
    if (trackedRemote !== undefined) {
      yield* git(checkout, ['branch', `--set-upstream-to=${trackedRemote}/${defaultBranch}`]);
    }
    yield* Effect.forEach(Object.entries(config), ([name, value]) =>
      git(checkout, ['config', name, value]),
    );
    yield* fs.writeFileString(path.join(checkout, 'uncommitted.txt'), 'work in progress\n');
    yield* fs.writeFileString(path.join(checkout, 'package.json'), '{"dirty":true}\n');

    const identity = '[user]\n\tname = Global\n\temail = global@example.com\n';
    const plainConfig = path.join(dir, 'gitconfig');
    const redirectedConfig = path.join(dir, 'gitconfig-redirected');
    yield* fs.writeFileString(plainConfig, identity);
    yield* fs.writeFileString(
      redirectedConfig,
      `${identity}[url "file://${bare}"]\n${Object.values(remotes)
        .map(url => `\tinsteadOf = ${url}\n`)
        .join('')}`,
    );

    const ran: Ran[] = [];
    const spawn = (command: ChildProcess.Command) =>
      Effect.gen(function* () {
        if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
        const { env = {}, stdin: input, cwd } = command.options;
        const line = [command.command, ...command.args].join(' ');
        const isFailing = failing !== undefined && line.startsWith(failing);
        const failed = { exitCode: 1, stderr: 'the server said no\n' };
        if (command.command === 'git' && !isFailing) {
          ran.push({ line, stdin: '', env });
          return yield* realSpawner.spawn(
            ChildProcess.make('git', command.args, {
              ...command.options,
              cwd: cwd === '.' ? checkout : cwd,
              env: {
                ...env,
                GIT_CONFIG_NOSYSTEM: '1',
                // `git remote get-url` would show where the redirect leads.
                GIT_CONFIG_GLOBAL: command.args[0] === 'remote' ? plainConfig : redirectedConfig,
              },
            }),
          );
        }
        const stdin = Stream.isStream(input)
          ? yield* Stream.mkString(Stream.decodeText(input)).pipe(Effect.orDie)
          : '';
        ran.push({ line, stdin, env });
        if (isFailing || (line.startsWith('gh auth status') && !isGhReady)) {
          return endedProcess(failed);
        }
        if (line.startsWith('gh pr create')) return endedProcess({ stdout: `${PR_URL}\n` });
        if (line.startsWith('gh pr list')) {
          return endedProcess({ stdout: JSON.stringify(openPullRequests.map(url => ({ url }))) });
        }
        return endedProcess({ stdout: line.startsWith('gh secret list') ? '[]' : '' });
      });

    const before = yield* snapshot(checkout);
    const { layer: terminalLayer, screen } = yield* typingTerminal(typed ?? []);
    const exit = yield* Command.runWith(cli, { version: 'test' })(['setup', ...args]).pipe(
      Effect.provide(
        Layer.mergeAll(
          CliLayer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
          terminalLayer,
          Stdio.layerTest({ stdinIsTerminal: Effect.succeed(typed !== undefined) }),
        ),
      ),
      Effect.exit,
    );
    const output = `${yield* consoleText}\n${screen.join('')}`;

    // Whatever was asked for, the developer's own checkout is as it was, its `.git` included.
    assert.deepStrictEqual(yield* snapshot(checkout), before);
    const cloneDirs = ran
      .filter(({ line }) => line.startsWith('git clone'))
      .map(({ line }) => line.split(' ').at(-1) ?? '');
    for (const cloneDir of cloneDirs) assert.isFalse(yield* fs.exists(cloneDir));

    const bareGit = (...gitArgs: readonly string[]) =>
      git(bare, gitArgs).pipe(Effect.map(text => text.trim()));
    const branchNames = (yield* bareGit('for-each-ref', '--format=%(refname:short)')).split('\n');
    /** What the commit on `branch` changes, as `A path` lines, and who made it. */
    const readCommit = (branch: string) =>
      Effect.all({
        changes: bareGit('diff', '--name-status', defaultBranch, branch).pipe(
          Effect.map(text => text.split('\n').map(change => change.replace('\t', ' '))),
        ),
        subject: bareGit('log', '-1', '--format=%s', branch),
        author: bareGit('log', '-1', '--format=%an <%ae>', branch),
        parentCount: bareGit('rev-list', '--count', `${defaultBranch}..${branch}`),
      });
    return {
      exit,
      output,
      ran,
      branchNames,
      readCommit,
      readFile: (branch: string, file: string) => git(bare, ['show', `${branch}:${file}`]),
      pullRequest: ran.find(({ line }) => line.startsWith('gh pr create')),
      opened: ran
        .filter(({ line }) => /^(?:open|xdg-open|rundll32) /.test(line))
        .map(({ line }) => line.split(' ').at(-1) ?? ''),
      failure: JSON.stringify(exit),
    };
  });

const FILES = {
  'package.json': '{}\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  'CLAUDE.md': '# Rules\n',
};
const INSTALLED = {
  ...FILES,
  [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder\n',
  [PROJECT_CONFIG_PATH]: '{}\n',
  [PRINCIPLES_PATH]: '# Ours\n',
};

const test = (
  name: string,
  effect: () => Effect.Effect<void, unknown, Effect.Services<ReturnType<typeof runSetup>>>,
) => it.live(name, () => effect().pipe(Effect.scoped, Effect.provide(testLayer())), 30_000);

const COMPARE_URL = 'https://github.com/ada/engine/compare/main...codetinder/setup?expand=1';

describe('codetinder setup', () => {
  test('pushes a branch from a clone of its own and opens the pull request with gh', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], { files: FILES });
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
        'Next: run `npx codetinder auth --repo ada/engine`',
      ]) {
        assert.include(outcome.output, text);
      }
      for (const { env } of outcome.ran) {
        assert.property(env, AUTH_KEY_SECRET_NAME);
        assert.isUndefined(env[AUTH_KEY_SECRET_NAME]);
      }
      // Set in a git hook, it would lead every command to the developer's own repository.
      for (const { env } of outcome.ran.filter(({ line }) => line.startsWith('git '))) {
        assert.property(env, 'GIT_DIR');
        assert.isUndefined(env.GIT_DIR);
      }
    }));

  test("commits as the checkout's own identity, to a default branch of any name", () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], {
        files: FILES,
        defaultBranch: 'release/next',
        config: { 'user.name': 'Ada', 'user.email': 'ada@work.example' },
      });
      const { author } = yield* outcome.readCommit('codetinder/setup');
      assert.strictEqual(author, 'Ada <ada@work.example>');
      assert.include(outcome.pullRequest?.line, '--base release/next');
    }));

  test('creates a file the repository ignores', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], {
        files: { '.gitignore': 'AGENTS.md\n', 'package.json': '{}\n' },
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.include(changes, 'A AGENTS.md');
    }));

  test('opens a filled-in page in the browser without gh', () =>
    Effect.gen(function* () {
      // Yes, then no agent for now.
      const outcome = yield* runSetup([], { files: FILES, isGhReady: false, typed: ['y', 'n'] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.branchNames, 'codetinder/setup');
      assert.include(outcome.output, '(no `gh` needed)');
      assert.include(outcome.output, COMPARE_URL);
      assert.strictEqual(outcome.opened.length, 1);
      assert.isTrue(outcome.opened[0]?.startsWith(COMPARE_URL));
      assert.isUndefined(outcome.pullRequest);
      assert.include(outcome.output, 'Next: run `npx codetinder auth');
    }));

  test('falls back to that page, with why, when gh cannot open the pull request', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], { files: FILES, failing: 'gh pr create' });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, "`gh` couldn't open the pull request: the server said no");
      assert.include(outcome.output, COMPARE_URL);
      // With no terminal, there is nobody to open it for.
      assert.deepStrictEqual(outcome.opened, []);
    }));

  test('never pushes over a branch that is there already', () =>
    Effect.gen(function* () {
      const world = { files: FILES, branches: ['codetinder/setup'] };
      const withPr = yield* runSetup(['--yes'], { ...world, openPullRequests: [PR_URL] });
      assert.include(withPr.output, `already has this pull request open: ${PR_URL}`);
      const withoutPr = yield* runSetup(['--yes'], world);
      assert.include(withoutPr.output, COMPARE_URL);
      assert.include(withoutPr.output, 'git push origin --delete codetinder/setup');
      for (const { exit, ran, pullRequest } of [withPr, withoutPr]) {
        assert.strictEqual(exit._tag, 'Success');
        assert.isUndefined(pullRequest);
        assert.isFalse(ran.some(({ line }) => line.startsWith('git push')));
      }
    }));

  test('pushes nothing on a dry run, when declined, or with nobody to ask', () =>
    Effect.gen(function* () {
      for (const { args = [], typed, says } of [
        { args: ['--dry-run'], typed: [], says: 'Dry run: nothing was pushed.' },
        { typed: ['n'], says: 'Nothing was pushed.' },
        { typed: [], says: 'Stopped.' },
        { says: 'Nothing was pushed: without a terminal to confirm in, pass --yes.' },
      ] satisfies (World & { readonly args?: string[]; readonly says: string })[]) {
        const outcome = yield* runSetup(args, {
          files: FILES,
          ...(typed === undefined ? {} : { typed }),
        });
        assert.strictEqual(outcome.exit._tag, 'Success');
        assert.include(outcome.output, `create ${CODETINDER_WORKFLOW_PATH}`);
        assert.include(outcome.output, says);
        assert.deepStrictEqual(outcome.branchNames, ['main']);
        assert.notInclude(outcome.output, 'Next:');
      }
    }));

  test('goes on to connect an agent, unless told not to', () =>
    Effect.gen(function* () {
      // Yes, connect one now, the first agent, its subscription, then no to the plan.
      const connected = yield* runSetup([], { files: FILES, typed: ['y', 'y', '', '', 'n'] });
      assert.include(connected.output, 'Connect a coding agent now?');
      assert.include(
        connected.output,
        'gh secret set CODETINDER_AUTH_KEY --repo github.com/ada/engine',
      );
      const skipped = yield* runSetup(['--skip-auth'], { files: FILES, typed: ['y'] });
      assert.strictEqual(skipped.exit._tag, 'Success');
      assert.include(skipped.output, PR_URL);
      assert.notInclude(skipped.output, 'agent now?');
    }));

  test('changes nothing in a repository that is set up, whose branch may still be there', () =>
    Effect.gen(function* () {
      const first = yield* runSetup(['--yes'], { files: FILES });
      const files = Object.fromEntries(
        yield* Effect.forEach(
          [CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH, PRINCIPLES_PATH, 'CLAUDE.md'],
          file =>
            first
              .readFile('codetinder/setup', file)
              .pipe(Effect.map(content => [file, content] as const)),
        ),
      );
      const outcome = yield* runSetup([], {
        files: { ...FILES, ...files },
        branches: ['codetinder/setup'],
        typed: ['n'],
      });
      assert.include(outcome.output, 'ada/engine already has CodeTinder set up.');
      assert.include(outcome.output, 'Connect a coding agent now?');
      assert.isFalse(outcome.ran.some(({ line }) => line.startsWith('git push')));
    }));

  test('leaves a symlinked instruction file as it is, and says so', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], {
        files: { 'AGENTS.md': '# Rules\n' },
        symlinks: { 'CLAUDE.md': 'AGENTS.md' },
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.include(changes, 'M AGENTS.md');
      assert.isFalse(changes.some(change => change.endsWith('CLAUDE.md')));
      assert.include(outcome.output, 'Left untouched: CLAUDE.md, because it is a symlink');
    }));

  test('never writes through a symlinked directory', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], {
        files: FILES,
        symlinks: { '.codetinder': '../outside' },
      });
      const { changes } = yield* outcome.readCommit('codetinder/setup');
      assert.deepStrictEqual(changes, [`A ${CODETINDER_WORKFLOW_PATH}`, 'M CLAUDE.md']);
      assert.include(outcome.output, `Left untouched: ${PROJECT_CONFIG_PATH}`);
    }));

  test('fails when a directory is where one of its files goes', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--yes'], {
        files: { [`${PROJECT_CONFIG_PATH}/oops`]: '' },
      });
      assert.include(outcome.failure, `${PROJECT_CONFIG_PATH} isn't a regular file`);
      assert.deepStrictEqual(outcome.branchNames, ['main']);
    }));

  test("says what git said when the repository can't be read or pushed to", () =>
    Effect.gen(function* () {
      const unreadable = yield* runSetup(['--yes'], { files: FILES, failing: 'git ls-remote' });
      assert.include(unreadable.failure, "Couldn't read ada/engine from the git remote");
      assert.include(unreadable.failure, 'the server said no');
      const unpushable = yield* runSetup(['--yes'], {
        files: FILES,
        failing: 'git -c core.hooksPath=/dev/null push',
      });
      assert.include(unpushable.failure, 'Nothing was pushed to ada/engine');
      assert.isUndefined(unpushable.pullRequest);
    }));

  test('asks for a first commit in an empty repository', () =>
    Effect.gen(function* () {
      const { failure } = yield* runSetup(['--yes'], {});
      assert.include(failure, 'ada/engine has no commits on a default branch yet. Push one');
    }));
});

describe('the remote codetinder setup uses', () => {
  const FORK = {
    files: FILES,
    remotes: {
      origin: ORIGIN_URL,
      upstream: 'https://github.com/lin/kernel.git',
      mirror: 'git@gitlab.com:ada/engine.git',
    },
    trackedRemote: 'upstream',
  };

  test('is asked for over several, the tracked one first', () =>
    Effect.gen(function* () {
      const first = yield* runSetup(['--skip-auth'], { ...FORK, typed: ['', 'y'] });
      assert.include(first.output, 'upstream (lin/kernel) (upstream)');
      assert.notInclude(first.output, 'mirror');
      assert.include(first.pullRequest?.line, '--repo github.com/lin/kernel ');
      const second = yield* runSetup(['--skip-auth'], { ...FORK, typed: ['down', '', 'y'] });
      assert.include(second.pullRequest?.line, '--repo github.com/ada/engine ');
    }));

  test('is the tracked one when it may not ask, or the one the flags name', () =>
    Effect.gen(function* () {
      for (const [args, repo] of [
        [[], 'lin/kernel'],
        [['--remote', 'origin'], 'ada/engine'],
        [['--repo', 'ADA/Engine'], 'ada/engine'],
        [['--repo', 'lin/kernel', '--remote', 'upstream'], 'lin/kernel'],
      ] as const) {
        const { pullRequest } = yield* runSetup(['--yes', ...args], FORK);
        assert.include(pullRequest?.line, `--repo github.com/${repo} `);
      }
    }));

  test('has to be there, and on GitHub', () =>
    Effect.gen(function* () {
      for (const [args, says] of [
        [['--repo', 'ada/other'], 'No git remote here is ada/other.'],
        [['--repo', 'ada/..'], '--repo takes owner/repo'],
        [['--repo', 'ada/engine', '--remote', 'upstream'], "isn't ada/engine."],
        [['--remote', 'nowhere'], 'There is no git remote called'],
        [['--remote', 'mirror'], "isn't on GitHub."],
      ] as const) {
        const { failure, ran } = yield* runSetup(['--yes', ...args], FORK);
        assert.include(failure, says);
        assert.isFalse(ran.some(({ line }) => line.startsWith('git clone')));
      }
      const none = yield* runSetup(['--yes'], {
        files: FILES,
        remotes: { mirror: FORK.remotes.mirror },
      });
      assert.include(none.failure, 'No git remote here is on GitHub.');
      assert.include(none.failure, 'git remote add origin');
      assert.include(none.failure, '--remote <name>');
    }));

  test('accepts an SSH host alias when both --remote and --repo are named', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--remote', 'work', '--repo', 'ada/engine', '--yes'], {
        files: FILES,
        remotes: { work: 'git@github-work:ada/engine.git' },
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.branchNames, 'codetinder/setup');
    }));
});

describe('codetinder setup --uninstall', () => {
  test('removes the workflow and the config, and keeps the principles', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--uninstall', '--yes'], { files: INSTALLED });
      const { changes, subject } = yield* outcome.readCommit('codetinder/remove');
      assert.deepStrictEqual(changes, [
        `D ${PROJECT_CONFIG_PATH}`,
        `D ${CODETINDER_WORKFLOW_PATH}`,
      ]);
      assert.strictEqual(subject, 'Remove CodeTinder 💔');
      assert.include(outcome.pullRequest?.line, '--head codetinder/remove');
      assert.include(outcome.output, `delete ${CODETINDER_WORKFLOW_PATH}`);
      assert.include(outcome.output, `${PRINCIPLES_PATH} stays`);
      assert.include(outcome.output, 'https://github.com/ada/engine/settings/secrets/actions');
      assert.notInclude(outcome.output, 'Next:');
    }));

  test('says when there is nothing to remove', () =>
    Effect.gen(function* () {
      const outcome = yield* runSetup(['--uninstall'], { files: FILES, typed: [] });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Nothing to remove: ada/engine has no CodeTinder workflow');
      assert.deepStrictEqual(outcome.branchNames, ['main']);
    }));
});
