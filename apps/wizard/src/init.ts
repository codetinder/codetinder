import { generateRepoKeyPair, userError } from '@codetinder/cli-core';
import {
  AGENT_RULES_SNIPPET,
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_INSTALL_GUIDE_URL,
  CODETINDER_WORKFLOW_PATH,
  defaultGitHubProjectSettings,
  type GitHubProjectSettings,
  type GitHubRepoFile,
  guessToolchain,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  type RepoPublicKey,
  setupGitHubPlan,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
  WIZARD_INIT_COMMAND,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Redacted from 'effect/Redacted';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { githubRepoArg, isGhReady, runGh } from './gh';
import { inspectRemote, isSameRepo, readRemotes, resolveRemote } from './remotes';
import { readRepoFile } from './repo-files';
import { saveKeyArgs } from './repo-key';
import { findWorkingTreeRoot, readConfigState } from './working-tree';

export type InitOptions = {
  readonly settings: Partial<GitHubProjectSettings>;
  readonly remoteName: string | undefined;
  readonly repo: string | undefined;
  readonly isKeySkipped: boolean;
  readonly isForced: boolean;
};

type KeyStatus = 'saved' | 'existing' | 'skipped' | 'needs-human';

type FileStatus = 'created' | 'updated' | 'unchanged' | 'outdated';

/** What `init --json` prints: a published contract for coding agents, so its fields only grow. */
export type InitReport = {
  readonly files: readonly { readonly path: string; readonly status: FileStatus }[];
  readonly isWorkflowOutdated: boolean;
  readonly repo: string | null;
  readonly keyStatus: KeyStatus;
  readonly keyNote?: string;
  readonly publicKey: RepoPublicKey | null;
  readonly notes: readonly string[];
  readonly agentNextSteps: readonly string[];
  readonly humanNextSteps: readonly string[];
};

const SecretNameListSchema = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);

const readWritableFile = Effect.fn('init.readWritableFile')(function* (root: string, file: string) {
  const read: GitHubRepoFile = yield* readRepoFile(root, file);
  if (read._tag === 'Symlink') {
    return yield* userError(
      `${file} is a symlink, or inside one, so init won't write through it. Make it a regular file, then run this again.`,
    );
  }
  if (read._tag === 'NotUtf8') {
    return yield* userError(`${file} isn't UTF-8 text, so init won't change it.`);
  }
  return read;
});

const resolveTarget = Effect.fn('init.resolveTarget')(function* ({
  remoteName,
  repo,
}: Pick<InitOptions, 'remoteName' | 'repo'>) {
  if (remoteName !== undefined) {
    const resolved = yield* resolveRemote(remoteName);
    if (resolved._tag !== 'Chosen') return { repo, isAmbiguous: false };
    if (
      repo !== undefined &&
      resolved.repoFullName !== undefined &&
      !isSameRepo(repo, resolved.repoFullName)
    ) {
      return yield* userError(
        `Git remote "${remoteName}" leads to ${resolved.repoFullName}, not ${repo}.`,
      );
    }
    return {
      repo: repo ?? resolved.repoFullName,
      isAmbiguous: false,
      remoteName: resolved.remote.name,
    };
  }
  if (repo !== undefined) {
    const { githubRemotes } = yield* readRemotes();
    const matching = githubRemotes.find(({ repoFullName }) => isSameRepo(repoFullName, repo));
    return {
      repo,
      isAmbiguous: false,
      ...(matching !== undefined && { remoteName: matching.name }),
    };
  }
  const resolved = yield* resolveRemote(undefined);
  if (resolved._tag !== 'Chosen') {
    return { repo: undefined, isAmbiguous: resolved._tag === 'Ambiguous' };
  }
  return {
    repo: resolved.repoFullName,
    isAmbiguous: false,
    remoteName: resolved.remote.name,
  };
});

type KeyOutcome = {
  readonly keyStatus: KeyStatus;
  readonly keyNote?: string;
  readonly publicKey?: RepoPublicKey;
};

const hasExistingRepoSecret = Effect.fn('init.hasExistingRepoSecret')(function* (repo: string) {
  const listed = yield* runGh([
    'secret',
    'list',
    '--app',
    'actions',
    '--repo',
    githubRepoArg(repo),
    '--json',
    'name',
  ]).pipe(
    Effect.flatMap(output =>
      Schema.decodeEffect(SecretNameListSchema)(output).pipe(
        Effect.mapError(() => 'unexpected JSON from `gh secret list`'),
      ),
    ),
    Effect.result,
  );
  if (Result.isFailure(listed)) {
    return yield* userError(
      `Nothing was written: couldn't check existing GitHub Secrets on ${repo}: ${listed.failure}`,
    );
  }
  return listed.success.some(({ name }) => name === REPO_PRIVATE_KEY_SECRET_NAME);
});

/**
 * The repository's key: the one its config has, else a new pair whose private half goes straight
 * to GitHub Secrets over `gh`'s stdin. A public key is only ever written once its private key is
 * saved, so no config names a key nothing can open.
 */
const settleKey = Effect.fn('init.settleKey')(function* ({
  existingPublicKey,
  isKeySkipped,
  target,
}: {
  readonly existingPublicKey: RepoPublicKey | undefined;
  readonly isKeySkipped: boolean;
  readonly target: Effect.Success<ReturnType<typeof resolveTarget>>;
}) {
  if (existingPublicKey !== undefined) {
    return { keyStatus: 'existing', publicKey: existingPublicKey } satisfies KeyOutcome;
  }
  if (isKeySkipped) return { keyStatus: 'skipped' } satisfies KeyOutcome;
  const { repo, isAmbiguous, remoteName } = target;
  if (isAmbiguous) {
    return yield* userError(
      'There are several GitHub remotes and the branch tracks none of them. Pass --repo owner/repo or --remote <name>, then run this again.',
    );
  }
  if (repo === undefined) {
    return {
      keyStatus: 'needs-human',
      keyNote: 'no GitHub repository was detected: pass --repo owner/repo',
    } satisfies KeyOutcome;
  }
  if (remoteName !== undefined) {
    const state = yield* inspectRemote(remoteName);
    if (state._tag === 'Ready') {
      return yield* userError(
        `${state.refLabel} already has a publicKey in ${PROJECT_CONFIG_PATH}, but this working tree doesn't. Bring this branch up to date with ${state.refLabel} first, so its key isn't replaced, or pass --no-key.`,
      );
    }
  }
  if (!(yield* isGhReady)) {
    return {
      keyStatus: 'needs-human',
      keyNote: `\`gh\` isn't signed in to github.com, so ${REPO_PRIVATE_KEY_SECRET_NAME} couldn't be saved`,
    } satisfies KeyOutcome;
  }
  if (yield* hasExistingRepoSecret(repo)) {
    return yield* userError(
      `${repo} already has ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets, so init stopped rather than overwrite it. Bring this branch up to date with its publicKey in ${PROJECT_CONFIG_PATH}, pass --no-key, or run \`${WIZARD_COMMAND}\` and choose "Rotate encryption key".`,
    );
  }
  const { publicKey, privateKey } = yield* generateRepoKeyPair();
  const key = Redacted.value(privateKey);
  const saved = yield* runGh(saveKeyArgs(repo), key).pipe(Effect.result);
  if (Result.isFailure(saved)) {
    return yield* userError(
      `Nothing was written: \`gh\` couldn't save ${REPO_PRIVATE_KEY_SECRET_NAME} on ${repo}: ${saved.failure.replaceAll(key, '***')}`,
    );
  }
  return { keyStatus: 'saved', publicKey } satisfies KeyOutcome;
});

const nextSteps = ({
  repo,
  keyStatus,
  isWorkflowOutdated,
}: Pick<InitReport, 'repo' | 'keyStatus' | 'isWorkflowOutdated'>) => ({
  agentNextSteps: [
    `Review ${PROJECT_CONFIG_PATH} (install, optional test, proposal, tone) and ${CODETINDER_WORKFLOW_PATH} (for example runs-on, for self-hosted runners) for this repository.`,
    ...(isWorkflowOutdated
      ? [
          `${CODETINDER_WORKFLOW_PATH} differs from CodeTinder's current workflow: bring it up to date by hand, or run \`${WIZARD_INIT_COMMAND} --force\` to replace it.`,
        ]
      : []),
    `Point this repository's coding agents at ${PRINCIPLES_PATH}: add a rule wherever they load rules from (such as AGENTS.md, CLAUDE.md, .cursor/rules/, .claude/rules/, or a style guide), unless one is there already. In Markdown agent guides, wrap it in \`<!-- codetinder:principles -->\` markers (see ${CODETINDER_INSTALL_GUIDE_URL}):\n\n${AGENT_RULES_SNIPPET}`,
    "Run the repository's checks, then commit these changes on a branch and open a pull request.",
  ],
  humanNextSteps: [
    ...(keyStatus === 'needs-human' || keyStatus === 'skipped'
      ? [
          repo === null
            ? `Make the repository's key: run \`${WIZARD_INIT_COMMAND} --repo owner/repo\` on the setup branch (with \`gh\` signed in) and commit and push ${PROJECT_CONFIG_PATH} before merging, or once the pull request is merged, run \`${WIZARD_COMMAND}\` in a terminal and choose "Add repository key".`
            : `Make the repository's key: sign in with \`gh auth login\`, run \`${WIZARD_INIT_COMMAND}\` again on the setup branch, and commit and push ${PROJECT_CONFIG_PATH} before merging, or once the pull request is merged, run \`${WIZARD_COMMAND}\` in a terminal and choose "Add repository key".`,
        ]
      : []),
    `Install the CodeTinder GitHub App on ${repo ?? 'the repository'}: ${CODETINDER_GITHUB_APP_URL}`,
    'Review and merge the pull request.',
    `Connect a coding agent, in a terminal: ${WIZARD_CONNECT_AGENT_COMMAND}`,
  ],
});

/**
 * Adds CodeTinder's files to the working tree, for a coding agent to commit: no clone, no commit,
 * no push, and no agent instruction file is touched.
 */
export const runInit = Effect.fn('init.run')(function* (options: InitOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* findWorkingTreeRoot;
  if (Option.isNone(root)) {
    return yield* userError('Run init inside a clone of your GitHub repository.');
  }
  const existingWorkflow = yield* readWritableFile(root.value, CODETINDER_WORKFLOW_PATH);
  const existingConfig = yield* readWritableFile(root.value, PROJECT_CONFIG_PATH);
  const existingPrinciples = yield* readWritableFile(root.value, PRINCIPLES_PATH);
  const configState = readConfigState(existingConfig);
  if (configState?.isValid === false) {
    return yield* userError(
      `${PROJECT_CONFIG_PATH} isn't valid CodeTinder settings. Fix it or delete it, then run this again.`,
    );
  }

  const target = yield* resolveTarget(options);
  const { keyStatus, keyNote, publicKey } = yield* settleKey({
    existingPublicKey: configState?.publicKey,
    isKeySkipped: options.isKeySkipped,
    target,
  });

  const toolchain = guessToolchain(yield* fs.readDirectory(root.value));
  const plan = setupGitHubPlan({
    toolchain,
    existingWorkflow,
    existingConfig,
    existingPrinciples,
    agentInstructions: [],
    includeAgentInstructions: false,
    ...(keyStatus === 'saved' && publicKey !== undefined && { publicKey }),
    settings: { ...defaultGitHubProjectSettings(toolchain), ...options.settings },
  });
  const workflowUpdate = plan.files.find(
    ({ path: file, action }) => file === CODETINDER_WORKFLOW_PATH && action === 'update',
  );
  // A workflow the repository has changed (self-hosted runners, say) stays, unless --force.
  const isWorkflowOutdated = workflowUpdate !== undefined && !options.isForced;
  const written = plan.files.filter(file => !isWorkflowOutdated || file !== workflowUpdate);
  yield* Effect.forEach(
    written,
    ({ path: file, content }) =>
      Effect.gen(function* () {
        const location = path.join(root.value, file);
        yield* fs.makeDirectory(path.dirname(location), { recursive: true });
        yield* fs.writeFileString(location, content);
      }),
    { discard: true },
  );

  const statusOf = (file: string): FileStatus => {
    const planned = plan.files.find(({ path: plannedPath }) => plannedPath === file);
    if (planned === undefined) return 'unchanged';
    if (planned.action === 'create') return 'created';
    return written.includes(planned) ? 'updated' : 'outdated';
  };
  const ignoredFlags =
    existingConfig._tag === 'Missing' ? [] : Object.keys(options.settings).map(name => `--${name}`);
  const repo = target.repo ?? null;
  return {
    files: [CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH, PRINCIPLES_PATH].map(file => ({
      path: file,
      status: statusOf(file),
    })),
    isWorkflowOutdated,
    repo,
    keyStatus,
    ...(keyNote !== undefined && { keyNote }),
    publicKey: publicKey ?? null,
    notes: [
      ...plan.notices,
      ...(ignoredFlags.length === 0
        ? []
        : [
            `${PROJECT_CONFIG_PATH} was there already, so ${ignoredFlags.join(', ')} changed nothing: edit it directly.`,
          ]),
    ],
    ...nextSteps({ repo, keyStatus, isWorkflowOutdated }),
  } satisfies InitReport;
});

const KEY_LINES: Readonly<Record<KeyStatus, (report: InitReport) => string>> = {
  saved: ({ publicKey }) =>
    `saved ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets with \`gh\`; publicKey ${publicKey ?? ''} is in ${PROJECT_CONFIG_PATH}`,
  existing: ({ publicKey }) => `kept the publicKey ${PROJECT_CONFIG_PATH} has: ${publicKey ?? ''}`,
  skipped: () => 'skipped (--no-key)',
  'needs-human': ({ keyNote }) => `not made: ${keyNote ?? 'a person has to make it'}`,
};

const numbered = (steps: readonly string[]) =>
  steps
    .map(
      (step, index) =>
        `  ${index + 1}. ${step
          .split('\n')
          .map(line => (line === '' ? '' : `     ${line}`))
          .join('\n')
          .trimStart()}`,
    )
    .join('\n');

export const formatInit = (report: InitReport): string =>
  [
    `CodeTinder's files in this working tree:\n${report.files
      .map(({ path, status }) => `  ${status.padEnd(10)} ${path}`)
      .join('\n')}`,
    `Repository:  ${report.repo ?? 'not detected'}\nKey:         ${KEY_LINES[report.keyStatus](report)}`,
    ...report.notes,
    `Next, for the coding agent:\n${numbered(report.agentNextSteps)}`,
    `Then, for a person:\n${numbered(report.humanNextSteps)}`,
  ].join('\n\n');

export const printInit = Effect.fn('init.print')(function* ({
  isJson,
  ...options
}: InitOptions & { readonly isJson: boolean }) {
  const report = yield* runInit(options);
  yield* Console.log(isJson ? JSON.stringify(report, null, 2) : formatInit(report));
});
