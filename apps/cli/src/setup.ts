import {
  AGENT_INSTRUCTION_FILES,
  AUTH_KEY_SECRET_NAME,
  CODETINDER_WORKFLOW_PATH,
  type GitHubRepoFile,
  githubComparePrUrl,
  guessToolchain,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REMOVAL_PR_BRANCH,
  REMOVAL_PR_TITLE,
  removalGitHubPlan,
  removalPullRequestDescription,
  SETUP_PR_BRANCH,
  SETUP_PR_TITLE,
  setupGitHubPlan,
  setupPullRequestDescription,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import { CliAuthBrowserOpener } from './approval';
import { auth } from './auth';
import { decodeUtf8 } from './checkout';
import { githubRepoArg, isGhReady, runGh } from './gh';
import { type GitHubRemote, resolveRemote } from './remotes';
import { developerGit } from './shell';
import { userError } from './user-error';

export type SetupFlags = {
  readonly repo: Option.Option<string>;
  readonly remote: Option.Option<string>;
  readonly uninstall: boolean;
  readonly skipAuth: boolean;
  readonly yes: boolean;
  readonly dryRun: boolean;
};

const indented = (lines: readonly string[]): string => lines.map(line => `  ${line}`).join('\n');

/** The default branch of a remote, and whether it already has `branch`. Nothing is fetched. */
const readRemoteBranches = Effect.fn('setup.readRemoteBranches')(function* (
  { name, url, repoFullName }: GitHubRemote,
  branch: string,
) {
  const listed = yield* developerGit('.', [
    'ls-remote',
    '--symref',
    '--',
    url,
    'HEAD',
    'refs/heads/main',
    'refs/heads/master',
    `refs/heads/${branch}`,
  ]).pipe(
    Effect.mapError(({ message }) =>
      userError(`Couldn't read ${repoFullName} from the git remote "${name}":\n\n${message}`),
    ),
  );
  const lines = listed.split('\n').map(line => line.split('\t'));
  const refs = new Set(lines.flatMap(([, ref]) => (ref === undefined ? [] : [ref])));
  const headTarget = lines
    .find(([target, ref]) => ref === 'HEAD' && target?.startsWith('ref: '))?.[0]
    ?.replace('ref: refs/heads/', '');
  const hasCommits = lines.some(([target, ref]) => ref === 'HEAD' && !target?.startsWith('ref: '));
  const localHead = developerGit('.', ['symbolic-ref', `refs/remotes/${name}/HEAD`]).pipe(
    Effect.map(ref => ref.trim().replace(`refs/remotes/${name}/`, '')),
    Effect.option,
  );
  const baseBranch =
    headTarget ??
    Option.getOrUndefined(yield* localHead) ??
    ['main', 'master'].find(candidate => refs.has(`refs/heads/${candidate}`));
  if (!hasCommits || baseBranch === undefined) {
    return yield* userError(
      `${repoFullName} has no commits on a default branch yet. Push one, then run this again.`,
    );
  }
  return { baseBranch, hasBranch: refs.has(`refs/heads/${branch}`) };
});

/**
 * What a repository's own configuration, or a conditional include for its directory, may set for a
 * commit and a push, and a clone elsewhere would miss.
 */
const CARRIED_CONFIG_NAMES = [
  'user.name',
  'user.email',
  'user.signingKey',
  'commit.gpgSign',
  'gpg.format',
  'core.sshCommand',
] as const;

/**
 * A shallow clone of the base branch in a directory that goes with the scope. The developer's own
 * checkout isn't touched, not even by a fetch: a shallow one would mark it as shallow.
 */
const cloneBase = Effect.fn('setup.cloneBase')(function* (
  { url, repoFullName }: GitHubRemote,
  baseBranch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-setup-' });
  const carriedConfig = yield* Effect.forEach(CARRIED_CONFIG_NAMES, name =>
    developerGit('.', ['config', '--get', name]).pipe(
      Effect.map(value => [`${name}=${value.trimEnd()}`]),
      Effect.orElseSucceed(() => []),
    ),
  );
  const config = [
    // The files are compared with what CodeTinder would write, line endings included.
    'core.autocrlf=false',
    // A hook meant for a checkout with its tools installed would fail here.
    'core.hooksPath=/dev/null',
    ...carriedConfig.flat(),
  ];
  yield* developerGit('.', [
    'clone',
    '--quiet',
    '--depth=1',
    '--no-tags',
    '--single-branch',
    `--branch=${baseBranch}`,
    ...config.map(setting => `--config=${setting}`),
    '--',
    url,
    root,
  ]).pipe(
    Effect.mapError(({ message }) => userError(`Couldn't clone ${repoFullName}:\n\n${message}`)),
  );
  return root;
});

/** A file of the clone. One reached through a symlink isn't followed: it may be outside the clone. */
const readRepoFile = Effect.fn('setup.readRepoFile')(function* (root: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments = file.split('/');
  const symlinks = yield* Effect.filter(
    segments.map((_segment, index) => path.join(root, ...segments.slice(0, index + 1))),
    location => fs.readLink(location).pipe(Effect.isSuccess),
  );
  if (symlinks.length > 0) return { _tag: 'Symlink' } satisfies GitHubRepoFile;

  const location = path.join(root, file);
  const info = yield* fs.stat(location).pipe(Effect.option);
  if (Option.isNone(info)) return { _tag: 'Missing' } satisfies GitHubRepoFile;
  if (info.value.type !== 'File') {
    return yield* userError(`${file} isn't a regular file there, so CodeTinder can't be set up.`);
  }
  return Option.match(decodeUtf8(yield* fs.readFile(location)), {
    onNone: (): GitHubRepoFile => ({ _tag: 'NotUtf8' }),
    onSome: (content): GitHubRepoFile => ({ _tag: 'Text', content }),
  });
});

/** The pull request to open. */
type Proposal = {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly (
    | { readonly action: 'create' | 'update'; readonly path: string; readonly content: string }
    | { readonly action: 'delete'; readonly path: string }
  )[];
  /** What the developer should know besides: the files left alone, what is theirs to do. */
  readonly notes: readonly string[];
};

const planSetup = Effect.fn('setup.planSetup')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const instructions = yield* Effect.forEach(AGENT_INSTRUCTION_FILES, path =>
    readRepoFile(root, path).pipe(
      Effect.map(file => (file._tag === 'Missing' ? [] : [{ path, file }])),
    ),
  );
  const plan = setupGitHubPlan({
    toolchain: guessToolchain(yield* fs.readDirectory(root)),
    existingWorkflow: yield* readRepoFile(root, CODETINDER_WORKFLOW_PATH),
    existingConfig: yield* readRepoFile(root, PROJECT_CONFIG_PATH),
    existingPrinciples: yield* readRepoFile(root, PRINCIPLES_PATH),
    agentInstructions: instructions.flat(),
  });
  return {
    branch: SETUP_PR_BRANCH,
    title: SETUP_PR_TITLE,
    body: setupPullRequestDescription(plan),
    files: plan.files,
    notes: [
      ...plan.untouched.map(
        ({ path, reason, advice }) => `Left untouched: ${path}, because ${reason}. ${advice}`,
      ),
      ...plan.notices,
    ],
  } satisfies Proposal;
});

const planRemoval = Effect.fn('setup.planRemoval')(function* (root: string, repoFullName: string) {
  const tracked = yield* developerGit(root, [
    'ls-tree',
    '--name-only',
    'HEAD',
    '--',
    CODETINDER_WORKFLOW_PATH,
    PROJECT_CONFIG_PATH,
  ]);
  const trackedPaths = new Set(tracked.split('\n'));
  const plan = removalGitHubPlan({
    hasWorkflow: trackedPaths.has(CODETINDER_WORKFLOW_PATH),
    hasConfig: trackedPaths.has(PROJECT_CONFIG_PATH),
  });
  return {
    branch: REMOVAL_PR_BRANCH,
    title: REMOVAL_PR_TITLE,
    body: removalPullRequestDescription(plan),
    files: plan.filesToDelete.map(path => ({ action: 'delete', path })),
    notes: [
      `${PRINCIPLES_PATH} stays: your coding principles are yours to keep.`,
      `The secret ${AUTH_KEY_SECRET_NAME} isn't in the repository's files. Delete it at https://github.com/${repoFullName}/settings/secrets/actions`,
    ],
  } satisfies Proposal;
});

const describeProposal = ({
  remote: { name, repoFullName },
  baseBranch,
  proposal: { branch, files, notes },
  hasGh,
}: {
  readonly remote: GitHubRemote;
  readonly baseBranch: string;
  readonly proposal: Proposal;
  readonly hasGh: boolean;
}): string => {
  const sections = [
    `Repository:   ${repoFullName}\nRemote:       ${name}\nBase branch:  ${baseBranch}\nNew branch:   ${branch}`,
    `The pull request will:\n${indented(files.map(({ action, path }) => `${action} ${path}`))}`,
    ...notes,
    `The branch is made in a temporary clone, so your working tree stays as it is. ${
      hasGh
        ? 'The pull request is opened with `gh pr create`.'
        : 'You open the pull request in your browser, from a link that fills it in (no `gh` needed).'
    }`,
  ];
  return `\n${sections.join('\n\n')}\n`;
};

const PullRequestListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ url: Schema.String })),
);

/** Points at what is on the branch already: it may hold someone's edits, so it is never pushed over. */
const reportExistingBranch = Effect.fn('setup.reportExistingBranch')(function* ({
  remote: { name, repoFullName },
  branch,
  compareUrl,
  hasGh,
}: {
  readonly remote: GitHubRemote;
  readonly branch: string;
  readonly compareUrl: string;
  readonly hasGh: boolean;
}) {
  const openPullRequests = hasGh
    ? yield* runGh([
        'pr',
        'list',
        '--repo',
        githubRepoArg(repoFullName),
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'url',
      ]).pipe(
        Effect.flatMap(Schema.decodeEffect(PullRequestListSchema)),
        Effect.orElseSucceed(() => []),
      )
    : [];
  const [openPullRequest] = openPullRequests;
  yield* Console.log(
    openPullRequest === undefined
      ? `The branch ${branch} is already on ${repoFullName}, so nothing was pushed. Open its pull request here:\n\n${compareUrl}\n\nIf it's left over from an earlier run, delete it and run this again: \`git push ${name} --delete ${branch}\``
      : `${repoFullName} already has this pull request open: ${openPullRequest.url}`,
  );
});

const WORKFLOW_SCOPE_HINT =
  "\n\nYour GitHub login doesn't have permission to update workflows. With `gh`, grant it by running `gh auth refresh --hostname github.com --scopes workflow`, then run this again.";

/** Commits the proposal's files in the clone and pushes them as a new branch. */
const pushProposal = Effect.fn('setup.pushProposal')(function* ({
  root,
  repoFullName,
  pushUrl,
  proposal: { branch, title, files },
}: {
  readonly root: string;
  readonly repoFullName: string;
  readonly pushUrl?: string;
  readonly proposal: Proposal;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.forEach(
    files,
    file =>
      Effect.gen(function* () {
        const location = path.join(root, file.path);
        if (file.action === 'delete') return yield* fs.remove(location);
        yield* fs.makeDirectory(path.dirname(location), { recursive: true });
        yield* fs.writeFileString(location, file.content);
      }),
    { discard: true },
  );
  const inClone = (args: readonly string[]) =>
    developerGit(root, ['-c', 'core.hooksPath=/dev/null', ...args]);
  yield* Effect.gen(function* () {
    if (pushUrl !== undefined) {
      yield* inClone(['remote', 'set-url', '--push', 'origin', '--', pushUrl]);
    }
    yield* inClone(['checkout', '--quiet', '-b', branch]);
    // Forced, for a repository that ignores one of them, such as its AGENTS.md.
    yield* inClone(['add', '--all', '--force', '--', ...files.map(file => file.path)]);
    yield* inClone(['commit', '--quiet', '-m', title]);
    // Empty lease target ensures push only creates the branch and never fast-forwards a concurrent one.
    yield* inClone([
      'push',
      '--quiet',
      `--force-with-lease=refs/heads/${branch}:`,
      'origin',
      `refs/heads/${branch}`,
    ]);
  }).pipe(
    Effect.mapError(({ message }) =>
      userError(
        `Nothing was pushed to ${repoFullName}:\n\n${message}${/without `?workflows?`? (?:scope|permission)/.test(message) ? WORKFLOW_SCOPE_HINT : ''}`,
      ),
    ),
  );
});

const openPullRequest = Effect.fn('setup.openPullRequest')(function* ({
  repoFullName,
  baseBranch,
  proposal: { branch, title, body },
  compareUrl,
  hasGh,
  isInteractive,
}: {
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly proposal: Proposal;
  readonly compareUrl: string;
  readonly hasGh: boolean;
  readonly isInteractive: boolean;
}) {
  yield* Console.log(`Pushed the branch ${branch}.`);
  if (hasGh) {
    const created = yield* runGh(
      [
        'pr',
        'create',
        '--repo',
        githubRepoArg(repoFullName),
        '--base',
        baseBranch,
        '--head',
        branch,
        '--title',
        title,
        '--body-file',
        '-',
      ],
      body,
    ).pipe(
      Effect.map(output => Option.some(output.trim())),
      Effect.catch(message =>
        Console.log(`\`gh\` couldn't open the pull request: ${message}`).pipe(
          Effect.as(Option.none<string>()),
        ),
      ),
    );
    if (Option.isSome(created)) {
      return yield* Console.log(`Opened the pull request, yours to merge: ${created.value}`);
    }
  }
  yield* Console.log(`Open the pull request here, then merge it:\n\n${compareUrl}\n`);
  if (!isInteractive) return;
  const browser = yield* CliAuthBrowserOpener;
  yield* browser.open(compareUrl);
});

/** Proposes the change as a pull request. Whether the repository has it, or is about to. */
const propose = Effect.fn('setup.propose')(function* ({
  remote,
  uninstall,
  yes,
  dryRun,
  isInteractive,
}: Pick<SetupFlags, 'uninstall' | 'yes' | 'dryRun'> & {
  readonly remote: GitHubRemote;
  readonly isInteractive: boolean;
}) {
  const { repoFullName } = remote;
  yield* Console.log(`Reading ${repoFullName}…`);
  const { baseBranch, hasBranch } = yield* readRemoteBranches(
    remote,
    uninstall ? REMOVAL_PR_BRANCH : SETUP_PR_BRANCH,
  );
  const root = yield* cloneBase(remote, baseBranch);
  const proposal: Proposal = uninstall
    ? yield* planRemoval(root, repoFullName)
    : yield* planSetup(root);
  const { branch, title, body, files, notes } = proposal;
  if (files.length === 0) {
    yield* Console.log(
      uninstall
        ? `Nothing to remove: ${repoFullName} has no CodeTinder workflow or config.`
        : [`${repoFullName} already has CodeTinder set up.`, ...notes].join('\n\n'),
    );
    return true;
  }

  const hasGh = yield* isGhReady;
  const compareUrl = githubComparePrUrl({
    repoFullName,
    baseBranch,
    headBranch: branch,
    title,
    body,
  });
  if (hasBranch) {
    yield* reportExistingBranch({ remote, branch, compareUrl, hasGh });
    return false;
  }
  yield* Console.log(describeProposal({ remote, baseBranch, proposal, hasGh }));
  if (dryRun) {
    yield* Console.log('Dry run: nothing was pushed.');
    return false;
  }
  if (!yes && !isInteractive) {
    yield* Console.log('Nothing was pushed: without a terminal to confirm in, pass --yes.');
    return false;
  }
  const isConfirmed =
    yes || (yield* Prompt.Confirm({ message: `Open this pull request on ${repoFullName}?` }));
  if (!isConfirmed) {
    yield* Console.log('Nothing was pushed.');
    return false;
  }
  yield* pushProposal({
    root,
    repoFullName,
    ...(remote.pushUrl === undefined ? {} : { pushUrl: remote.pushUrl }),
    proposal,
  });
  yield* openPullRequest({
    repoFullName,
    baseBranch,
    proposal,
    compareUrl,
    hasGh,
    isInteractive,
  });
  return true;
}, Effect.scoped);

/**
 * Adds CodeTinder to a GitHub repository, or with `uninstall` removes it, as a pull request pushed
 * with the developer's own git. Nothing is pushed until they have seen it all and said yes.
 */
export const setup = Effect.fn('setup.run')(
  function* ({ repo, remote: remoteName, uninstall, skipAuth, yes, dryRun }: SetupFlags) {
    const stdio = yield* Stdio.Stdio;
    const isInteractive = yield* stdio.stdinIsTerminal;
    const remote = yield* resolveRemote({
      repo,
      remote: remoteName,
      canAsk: isInteractive && !yes && !dryRun,
    });
    const isInPlace = yield* propose({ remote, uninstall, yes, dryRun, isInteractive });
    if (!isInPlace || uninstall || skipAuth || dryRun) return;

    const { repoFullName } = remote;
    const shouldConnect =
      isInteractive &&
      !yes &&
      (yield* Prompt.Confirm({ message: 'Connect a coding agent now?', initial: true }));
    if (!shouldConnect) {
      return yield* Console.log(
        `\nNext: run \`npx codetinder auth --repo ${repoFullName}\` to connect a coding agent.`,
      );
    }
    yield* auth({
      repo: Option.some(repoFullName),
      agent: Option.none(),
      mode: Option.none(),
      session: Option.none(),
      yes: false,
      dryRun: false,
    });
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
