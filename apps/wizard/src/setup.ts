import {
  decodeProjectConfig,
  developerGit,
  generateRepoKeyPair,
  type RepoKeyPair,
  userError,
} from '@codetinder/cli-core';
import {
  AGENT_INSTRUCTION_FILES,
  AGENT_RULES_SNIPPET,
  CODETINDER_WORKFLOW_PATH,
  defaultGitHubProjectSettings,
  type GitHubAgentInstructionFile,
  type GitHubProjectSettings,
  type GitHubProposalMode,
  type GitHubRepoFile,
  githubComparePrUrl,
  guessToolchain,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  type ProjectConfig,
  REMOVAL_PR_BRANCH,
  REMOVAL_PR_TITLE,
  REPO_PRIVATE_KEY_SECRET_NAME,
  type RepoPublicKey,
  ROTATE_KEY_PR_BRANCH,
  ROTATE_KEY_PR_TITLE,
  removalGitHubPlan,
  removalPullRequestDescription,
  rotateKeyPullRequestDescription,
  SETUP_PR_BRANCH,
  SETUP_PR_TITLE,
  type SetupFile,
  type SetupPlan,
  setupGitHubPlan,
  setupPullRequestDescription,
  type Toolchain,
  WIZARD_COMMAND,
  withConfigPublicKey,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import { CliAuthClient, offerToOpen } from './approval';
import { githubRepoArg, isGhReady, runGh } from './gh';
import { type GitHubRemote, readPushUrl } from './remotes';
import { readRepoFile } from './repo-files';
import { saveKeyArgs, saveRepoPrivateKey, secretsUrl } from './repo-key';
import { withSpinner } from './spinner';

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
  /** The agent instruction files this proposal changes, which the developer allows separately. */
  readonly agentRulesEdit?: {
    readonly files: readonly SetupFile[];
    readonly notes: readonly string[];
  };
  /** New `.codetinder/config.json` values shown before confirmation, when creating config. */
  readonly newSettings?: {
    readonly values: GitHubProjectSettings;
    readonly isGuessed: boolean;
  };
  /** Made for this pull request. Its private half still has to reach GitHub Secrets. */
  readonly newKeyPair?: RepoKeyPair;
  /** Whether the new key pair takes the place of one the repository has. */
  readonly isKeyReplaced?: boolean;
  /** The public key the repository has, or will once this is merged. */
  readonly publicKey?: RepoPublicKey | undefined;
};

type SetupSnapshot = {
  readonly toolchain: Toolchain;
  readonly existingWorkflow: GitHubRepoFile;
  readonly existingConfig: GitHubRepoFile;
  readonly existingPrinciples: GitHubRepoFile;
  readonly agentInstructions: readonly GitHubAgentInstructionFile[];
  readonly newKeyPair?: RepoKeyPair;
  readonly existingPublicKey?: RepoPublicKey;
};

const readSetupSnapshot = Effect.fn('setup.readSetupSnapshot')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const instructions = yield* Effect.forEach(AGENT_INSTRUCTION_FILES, instructionPath =>
    readRepoFile(root, instructionPath).pipe(
      Effect.map(file => (file._tag === 'Missing' ? [] : [{ path: instructionPath, file }])),
    ),
  );
  const rootFiles = yield* fs.readDirectory(root);
  const existingConfig = yield* readRepoFile(root, PROJECT_CONFIG_PATH);
  const config =
    existingConfig._tag === 'Text' ? decodeProjectConfig(existingConfig.content) : Option.none();
  const existingPublicKey = Option.getOrUndefined(config)?.publicKey;
  const isKeyMissing =
    existingConfig._tag === 'Missing' || (Option.isSome(config) && existingPublicKey === undefined);
  const newKeyPair = isKeyMissing ? yield* generateRepoKeyPair() : undefined;
  return {
    toolchain: guessToolchain(rootFiles),
    existingWorkflow: yield* readRepoFile(root, CODETINDER_WORKFLOW_PATH),
    existingConfig,
    existingPrinciples: yield* readRepoFile(root, PRINCIPLES_PATH),
    agentInstructions: instructions.flat(),
    ...(newKeyPair !== undefined && { newKeyPair }),
    ...(existingPublicKey !== undefined && { existingPublicKey }),
  } satisfies SetupSnapshot;
});

const AGENT_INSTRUCTION_PATHS = new Set<string>(AGENT_INSTRUCTION_FILES);

const buildSetupProposal = (
  {
    toolchain,
    existingWorkflow,
    existingConfig,
    existingPrinciples,
    agentInstructions,
    newKeyPair,
    existingPublicKey,
  }: SetupSnapshot,
  {
    settings,
    isGuessed = true,
    includeAgentInstructions = true,
  }: {
    readonly settings?: GitHubProjectSettings | undefined;
    readonly isGuessed?: boolean;
    readonly includeAgentInstructions?: boolean;
  } = {},
): Proposal => {
  const resolvedSettings =
    existingConfig._tag === 'Missing'
      ? (settings ?? defaultGitHubProjectSettings(toolchain))
      : undefined;
  const planWith = (shouldIncludeAgentInstructions: boolean) =>
    setupGitHubPlan({
      toolchain,
      existingWorkflow,
      existingConfig,
      existingPrinciples,
      agentInstructions,
      includeAgentInstructions: shouldIncludeAgentInstructions,
      ...(newKeyPair !== undefined && { publicKey: newKeyPair.publicKey }),
      ...(resolvedSettings !== undefined && { settings: resolvedSettings }),
    });
  const plan = planWith(includeAgentInstructions);
  const untouchedNote = ({ path, reason, advice }: SetupPlan['untouched'][number]) =>
    `Left untouched: ${path}, because ${reason}. ${advice}`;
  const notices = plan.files.length === 0 ? [] : plan.notices;
  const agentRulesFiles = plan.files.filter(({ path }) => AGENT_INSTRUCTION_PATHS.has(path));
  // Shown with the agent-rules edit they are about, rather than among the general notes.
  const agentRulesNotes = (() => {
    if (agentRulesFiles.length === 0) return [];
    const baseNotices = new Set(planWith(false).notices);
    return [
      ...plan.untouched.filter(({ path }) => AGENT_INSTRUCTION_PATHS.has(path)).map(untouchedNote),
      ...notices.filter(notice => !baseNotices.has(notice)),
    ];
  })();
  const agentRulesNoteSet = new Set(agentRulesNotes);
  return {
    branch: SETUP_PR_BRANCH,
    title: SETUP_PR_TITLE,
    body: setupPullRequestDescription(plan),
    files: plan.files,
    notes: [...plan.untouched.map(untouchedNote), ...notices].filter(
      note => !agentRulesNoteSet.has(note),
    ),
    ...(agentRulesFiles.length > 0 && {
      agentRulesEdit: { files: agentRulesFiles, notes: agentRulesNotes },
    }),
    ...(resolvedSettings !== undefined && {
      newSettings: { values: resolvedSettings, isGuessed },
    }),
    ...(newKeyPair !== undefined && { newKeyPair }),
    publicKey: newKeyPair?.publicKey ?? existingPublicKey,
  };
};

/** A new key pair for a repository that has a configuration: its `publicKey`, and nothing else. */
const planRotation = Effect.fn('setup.planRotation')(function* (
  root: string,
  { name, repoFullName }: GitHubRemote,
  baseBranch: string,
) {
  const config = yield* readRepoFile(root, PROJECT_CONFIG_PATH);
  if (config._tag === 'Missing') {
    return yield* userError(
      `${repoFullName} no longer has ${PROJECT_CONFIG_PATH} on ${baseBranch}. Run \`git fetch ${name}\`, then \`${WIZARD_COMMAND}\` again.`,
    );
  }
  const newKeyPair = yield* generateRepoKeyPair();
  const { publicKey } = newKeyPair;
  const settings = config._tag === 'Text' ? decodeProjectConfig(config.content) : Option.none();
  const content =
    config._tag === 'Text' ? withConfigPublicKey(config.content, publicKey) : undefined;
  if (Option.isNone(settings) || content === undefined) {
    return yield* userError(
      `${PROJECT_CONFIG_PATH} on ${baseBranch} isn't valid. Fix it, then run this again.`,
    );
  }
  const { origin } = yield* CliAuthClient;
  const isKeyReplaced = settings.value.publicKey !== undefined;
  return {
    branch: ROTATE_KEY_PR_BRANCH,
    title: ROTATE_KEY_PR_TITLE,
    body: rotateKeyPullRequestDescription(publicKey),
    files: [{ action: 'update', path: PROJECT_CONFIG_PATH, content }],
    notes: isKeyReplaced
      ? [
          `The new key can't open the credential stored on ${origin}, so CodeTinder can't run your agent until you connect it again. If the old key leaked, also revoke or renew your agent's token.`,
        ]
      : [],
    newKeyPair,
    isKeyReplaced,
    publicKey,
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
      `The secret ${REPO_PRIVATE_KEY_SECRET_NAME} isn't in the repository's files. Delete it at ${secretsUrl(repoFullName)}`,
    ],
  } satisfies Proposal;
});

const describeNewKey = ({
  repoFullName,
  isKeyReplaced,
  hasGh,
}: {
  readonly repoFullName: string;
  readonly isKeyReplaced: boolean;
  readonly hasGh: boolean;
}): string => {
  const [publicKeyVerb, privateKeyVerb] = isKeyReplaced
    ? ['Updates', 'Replaces']
    : ['Adds', 'Saves'];
  return `The repository gets a new key pair, made on this computer:\n${indented([
    `${publicKeyVerb} publicKey in ${PROJECT_CONFIG_PATH}`,
    `${privateKeyVerb} ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets`,
  ])}\n${
    hasGh
      ? `The private key is piped over stdin to:\n  gh ${saveKeyArgs(repoFullName).join(' ')}`
      : `You copy the private key into GitHub yourself (no \`gh\` needed), at:\n  ${secretsUrl(repoFullName)}`
  }`;
};

const describeSettings = ({
  values: { install, test, proposal, tone },
  isGuessed,
}: NonNullable<Proposal['newSettings']>): string =>
  `Settings (${PROJECT_CONFIG_PATH}${isGuessed ? ', guessed' : ''}):\n${indented([
    `install:   ${install}`,
    `test:      ${test ?? '(auto: agent picks minimal tests)'}`,
    `proposal:  ${proposal}`,
    `tone:      ${tone}`,
  ])}`;

const nonEmptyCommand = (value: string) => {
  const trimmed = value.trim();
  return trimmed === ''
    ? Effect.fail('Enter a command, or press Ctrl+C to stop')
    : Effect.succeed(trimmed);
};

const PROPOSAL_CHOICES: readonly {
  readonly title: string;
  readonly value: GitHubProposalMode;
}[] = [
  { title: 'pull-request (open a PR into the branch)', value: 'pull-request' },
  { title: 'push (commit directly onto the branch)', value: 'push' },
];

const TONE_CHOICES: readonly {
  readonly title: string;
  readonly value: ProjectConfig['tone'];
}[] = [
  { title: 'mischievous', value: 'mischievous' },
  { title: 'plain', value: 'plain' },
];

export const editProjectSettings = Effect.fn('setup.editProjectSettings')(function* (
  current: GitHubProjectSettings,
) {
  const install = yield* Prompt.String({
    message: 'Install command',
    default: current.install,
    validate: nonEmptyCommand,
  });
  const test = yield* Prompt.String({
    message: 'Test command (leave blank for auto)',
    ...(current.test !== undefined && { default: current.test }),
    validate: value => Effect.succeed(value.trim()),
  });
  const proposal = yield* Prompt.Select<GitHubProposalMode>({
    message: 'Proposal mode',
    choices: [
      ...PROPOSAL_CHOICES.filter(choice => choice.value === current.proposal),
      ...PROPOSAL_CHOICES.filter(choice => choice.value !== current.proposal),
    ],
  });
  const tone = yield* Prompt.Select<ProjectConfig['tone']>({
    message: 'Comment tone',
    choices: [
      ...TONE_CHOICES.filter(choice => choice.value === current.tone),
      ...TONE_CHOICES.filter(choice => choice.value !== current.tone),
    ],
  });
  return {
    install,
    ...(test !== '' && { test }),
    proposal,
    tone,
  } satisfies GitHubProjectSettings;
});

const describeProposal = ({
  remote: { name, repoFullName },
  baseBranch,
  proposal: { branch, files, notes, newSettings, newKeyPair, isKeyReplaced = false },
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
    ...(newSettings === undefined ? [] : [describeSettings(newSettings)]),
    ...(newKeyPair === undefined ? [] : [describeNewKey({ repoFullName, isKeyReplaced, hasGh })]),
    ...notes,
    `The branch is made in a temporary clone, so your working tree stays as it is. ${
      hasGh
        ? 'The pull request is opened with `gh pr create`.'
        : 'You open the pull request in your browser, from a link that fills it in (no `gh` needed).'
    }`,
  ];
  return `\n${sections.join('\n\n')}\n`;
};

const PREVIEW_RULE = '─'.repeat(60);

/** The agent rules a proposal adds, as lines added in a diff, for the developer to allow. */
const describeAgentRulesEdit = ({
  files,
  notes,
}: NonNullable<Proposal['agentRulesEdit']>): string => {
  const previews = files.map(file => {
    const [header, added] =
      file.action === 'create'
        ? [`${file.path} (new file)`, file.content]
        : [`${file.path} (appends at end of file)`, file.added];
    const lines = added
      .trimEnd()
      .split('\n')
      .map(line => (line === '' ? '+' : `+ ${line}`));
    return [header, PREVIEW_RULE, ...lines, PREVIEW_RULE].join('\n');
  });
  return `\nAgent rules, so your coding agents follow ${PRINCIPLES_PATH}:\n\n${[
    ...previews,
    ...notes,
    'Repositories keep agent rules in different places (such as .cursor/rules/, .claude/rules/, or a separate style guide): add the same pointer wherever yours load rules from.',
  ].join('\n\n')}\n`;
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
  readonly pushUrl: string | undefined;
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
}: {
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly proposal: Proposal;
  readonly compareUrl: string;
  readonly hasGh: boolean;
}) {
  if (hasGh) {
    const created = yield* withSpinner(
      'Opening pull request…',
      runGh(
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
      ),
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
  yield* offerToOpen({
    message: 'Open the pull request',
    url: compareUrl,
    doneTitle: "I've opened it",
  });
});

const PROPOSAL_BRANCHES = {
  setup: SETUP_PR_BRANCH,
  uninstall: REMOVAL_PR_BRANCH,
  'rotate-key': ROTATE_KEY_PR_BRANCH,
} as const;

export type SetupAction = keyof typeof PROPOSAL_BRANCHES;

/** What became of a proposal, with what there is to connect an agent with. */
export type ProposalOutcome =
  | { readonly _tag: 'Declined' }
  /** Nothing was pushed. The branch holds the repository's next key when one is missing or replaced. */
  | { readonly _tag: 'BranchExists'; readonly branch: string; readonly hasNewKey: boolean }
  | {
      readonly _tag: 'UpToDate' | 'Pushed';
      readonly baseBranch: string;
      readonly branch: string;
      /** The key the repository has, or will once this is merged; none if CodeTinder can't read it. */
      readonly publicKey: RepoPublicKey | undefined;
      readonly hasNewKey: boolean;
      readonly isKeyReplaced: boolean;
    };

/**
 * Proposes a change to a repository as a pull request, from a temporary clone and with the developer's
 * own git. Nothing is pushed until they have seen it all and said yes.
 */
export const propose = Effect.fn('setup.propose')(function* (
  remote: GitHubRemote,
  action: SetupAction,
) {
  const { repoFullName } = remote;
  const pushUrl = yield* readPushUrl(remote);
  const { baseBranch, hasBranch, root, proposal, setupSnapshot, hasGh } = yield* withSpinner(
    `Reading ${repoFullName}…`,
    Effect.gen(function* () {
      const remoteBranches = yield* readRemoteBranches(remote, PROPOSAL_BRANCHES[action]);
      const cloneRoot = yield* cloneBase(remote, remoteBranches.baseBranch);
      const planned: {
        readonly proposal: Proposal;
        readonly setupSnapshot: SetupSnapshot | undefined;
      } = yield* (() => {
        if (action === 'uninstall') {
          return planRemoval(cloneRoot, repoFullName).pipe(
            Effect.map(plannedProposal => ({
              proposal: plannedProposal,
              setupSnapshot: undefined,
            })),
          );
        }
        if (action === 'rotate-key') {
          return planRotation(cloneRoot, remote, remoteBranches.baseBranch).pipe(
            Effect.map(plannedProposal => ({
              proposal: plannedProposal,
              setupSnapshot: undefined,
            })),
          );
        }
        return readSetupSnapshot(cloneRoot).pipe(
          Effect.map(snapshot => ({
            proposal: buildSetupProposal(snapshot),
            setupSnapshot: snapshot,
          })),
        );
      })();
      const ghReady = planned.proposal.files.length === 0 ? false : yield* isGhReady;
      return { ...remoteBranches, root: cloneRoot, ...planned, hasGh: ghReady };
    }),
  );
  const { branch, title, files, notes, newKeyPair, isKeyReplaced = false, publicKey } = proposal;
  const hasNewKey = newKeyPair !== undefined;
  if (files.length === 0) {
    yield* Console.log(
      action === 'uninstall'
        ? `Nothing to remove: ${repoFullName} has no CodeTinder workflow or config.`
        : [`Nothing to update: ${repoFullName} has the latest setup files.`, ...notes].join('\n\n'),
    );
    return {
      _tag: 'UpToDate',
      baseBranch,
      branch,
      publicKey,
      hasNewKey,
      isKeyReplaced,
    } satisfies ProposalOutcome;
  }

  if (hasBranch) {
    // The body of a rotation names its new key, which isn't the one on a branch that is there already.
    const existingCompareUrl = githubComparePrUrl({
      repoFullName,
      baseBranch,
      headBranch: branch,
      title,
      body: '',
    });
    yield* reportExistingBranch({ remote, branch, compareUrl: existingCompareUrl, hasGh });
    return { _tag: 'BranchExists', branch, hasNewKey } satisfies ProposalOutcome;
  }
  yield* Console.log(describeProposal({ remote, baseBranch, proposal, hasGh }));
  const settledProposal = yield* (() => {
    if (setupSnapshot === undefined || proposal.newSettings === undefined) {
      return Effect.succeed(proposal);
    }
    const guessedSettings = proposal.newSettings.values;
    return Effect.gen(function* () {
      const shouldEdit = yield* Prompt.Confirm({
        message: 'Edit these guessed settings?',
        initial: false,
      });
      if (!shouldEdit) return proposal;
      const edited = yield* editProjectSettings(guessedSettings);
      const updated = buildSetupProposal(setupSnapshot, { settings: edited, isGuessed: false });
      yield* Console.log(describeProposal({ remote, baseBranch, proposal: updated, hasGh }));
      return updated;
    });
  })();
  const finalProposal = yield* (() => {
    const { agentRulesEdit, newSettings } = settledProposal;
    if (setupSnapshot === undefined || agentRulesEdit === undefined) {
      return Effect.succeed(settledProposal);
    }
    return Effect.gen(function* () {
      yield* Console.log(describeAgentRulesEdit(agentRulesEdit));
      const isNewFile = agentRulesEdit.files.some(({ action }) => action === 'create');
      const isAllowed = yield* Prompt.Confirm(
        isNewFile
          ? { message: 'Create AGENTS.md with this coding-principles pointer?', initial: false }
          : { message: 'Include this agent-rules edit in the pull request?', initial: true },
      );
      if (isAllowed) return settledProposal;
      const withoutAgentRules = buildSetupProposal(setupSnapshot, {
        settings: newSettings?.values,
        isGuessed: newSettings?.isGuessed ?? true,
        includeAgentInstructions: false,
      });
      yield* Console.log(
        `\nYour agent rules stay as they are. Add this wherever your coding agents load rules from:\n\n${indented([AGENT_RULES_SNIPPET])}\n`,
      );
      if (withoutAgentRules.files.length === 0) return withoutAgentRules;
      yield* Console.log(
        describeProposal({ remote, baseBranch, proposal: withoutAgentRules, hasGh }),
      );
      return withoutAgentRules;
    });
  })();
  if (finalProposal.files.length === 0) {
    yield* Console.log(`Nothing else to change on ${repoFullName}, so nothing was pushed.`);
    return { _tag: 'Declined' } satisfies ProposalOutcome;
  }
  const compareUrl = githubComparePrUrl({
    repoFullName,
    baseBranch,
    headBranch: finalProposal.branch,
    title: finalProposal.title,
    body: finalProposal.body,
  });
  if (
    !(yield* Prompt.Confirm({
      message: `Open this pull request on ${repoFullName}?`,
      initial: true,
    }))
  ) {
    yield* Console.log('Nothing was pushed.');
    return { _tag: 'Declined' } satisfies ProposalOutcome;
  }
  yield* withSpinner(
    `Pushing ${branch}…`,
    pushProposal({ root, repoFullName, pushUrl, proposal: finalProposal }),
  );
  yield* Console.log(`Pushed the branch ${branch}.`);
  // Before anything else can stop the run: the private key is kept nowhere else.
  if (newKeyPair !== undefined) {
    yield* saveRepoPrivateKey({
      repo: repoFullName,
      privateKey: newKeyPair.privateKey,
      hasGh,
      recovery: `To make a new one, delete the branch with \`git push ${remote.name} --delete ${branch}\` and run \`${WIZARD_COMMAND}\` again. Once its pull request is merged, choose "Rotate encryption key" there instead.`,
    });
  }
  yield* openPullRequest({
    repoFullName,
    baseBranch,
    proposal: finalProposal,
    compareUrl,
    hasGh,
  });
  return {
    _tag: 'Pushed',
    baseBranch,
    branch,
    publicKey,
    hasNewKey,
    isKeyReplaced,
  } satisfies ProposalOutcome;
}, Effect.scoped);
