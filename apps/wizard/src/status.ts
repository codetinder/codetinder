import {
  AGENT_INSTRUCTION_FILES,
  CODETINDER_WORKFLOW_PATH,
  guessToolchain,
  hasPointerMarkers,
  mentionsPrinciplesDoc,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  type RepoPublicKey,
  renderGitHubWorkflow,
  WIZARD_INIT_COMMAND,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import { isGhReady } from './gh';
import { inspectRemote, type RemoteState, readRemotes, resolveRemote } from './remotes';
import { type InspectedRepoFile, inspectRepoFile } from './repo-files';
import { findWorkingTreeRoot, readConfigState } from './working-tree';

type FileKind = 'missing' | 'file' | 'symlink' | 'not-utf8' | 'not-regular-file';

type PresentFileKind = Exclude<FileKind, 'missing'>;

const PRESENT_FILE_KINDS: Readonly<
  Record<Exclude<InspectedRepoFile['_tag'], 'Missing'>, PresentFileKind>
> = {
  Text: 'file',
  Symlink: 'symlink',
  NotUtf8: 'not-utf8',
  NotRegularFile: 'not-regular-file',
};

const FILE_KINDS: Readonly<Record<InspectedRepoFile['_tag'], FileKind>> = {
  Missing: 'missing',
  ...PRESENT_FILE_KINDS,
};

type DefaultBranchReport =
  | { readonly state: 'NotFetched' }
  | {
      readonly state: 'Fresh';
      readonly refLabel: string;
      readonly hasWorkflow: false;
      readonly hasPublicKey: false;
    }
  | {
      readonly state: 'Partial';
      readonly refLabel: string;
      readonly problem: 'no-config' | 'invalid-config' | 'no-key';
      readonly hasWorkflow: boolean;
      readonly hasPublicKey: false;
    }
  | {
      readonly state: 'Ready';
      readonly refLabel: string;
      readonly hasWorkflow: boolean;
      readonly hasPublicKey: true;
      readonly publicKey: RepoPublicKey;
    };

/** What `status` reports: names and states only, never a remote's URL or a secret. */
export type StatusReport = {
  readonly isGitRepository: boolean;
  readonly remotes: {
    readonly github: readonly { readonly name: string; readonly repo: string }[];
    /** Remotes that may lead to GitHub by an SSH host alias. */
    readonly other: readonly string[];
  };
  readonly remote: { readonly name: string; readonly repo: string | null } | null;
  readonly remoteNote?: string;
  readonly defaultBranch: DefaultBranchReport | null;
  readonly workingTree: {
    readonly workflow: {
      readonly path: string;
      readonly kind: FileKind;
      readonly isCurrent?: boolean;
    };
    readonly config: {
      readonly path: string;
      readonly kind: FileKind;
      readonly isValid?: boolean;
      readonly publicKey?: RepoPublicKey | null;
    };
    readonly principles: { readonly path: string; readonly kind: FileKind };
    readonly guessedInstall: string;
    readonly agentInstructions: readonly {
      readonly path: string;
      readonly kind: PresentFileKind;
      readonly mentionsPrinciples?: boolean;
      readonly hasMarkers?: boolean;
    }[];
  } | null;
  readonly gh: { readonly isReady: boolean };
};

const reportDefaultBranch = (state: RemoteState): DefaultBranchReport => {
  if (state._tag === 'NotFetched') return { state: 'NotFetched' };
  if (state._tag === 'Fresh') {
    return { state: 'Fresh', refLabel: state.refLabel, hasWorkflow: false, hasPublicKey: false };
  }
  if (state._tag === 'Partial') {
    const { refLabel, problem, hasWorkflow } = state;
    return { state: 'Partial', refLabel, problem, hasWorkflow, hasPublicKey: false };
  }
  const { refLabel, hasWorkflow, publicKey } = state;
  return { state: 'Ready', refLabel, hasWorkflow, hasPublicKey: true, publicKey };
};

const inspectWorkingTree = Effect.fn('status.inspectWorkingTree')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const workflow = yield* inspectRepoFile(root, CODETINDER_WORKFLOW_PATH);
  const config = yield* inspectRepoFile(root, PROJECT_CONFIG_PATH);
  const configState = readConfigState(config);
  const principles = yield* inspectRepoFile(root, PRINCIPLES_PATH);
  const instructions = yield* Effect.forEach(AGENT_INSTRUCTION_FILES, path =>
    inspectRepoFile(root, path).pipe(
      Effect.map(file => {
        if (file._tag === 'Missing') return [];
        return [
          {
            path,
            kind: PRESENT_FILE_KINDS[file._tag],
            ...(file._tag === 'Text' && {
              mentionsPrinciples: mentionsPrinciplesDoc(file.content),
              hasMarkers: hasPointerMarkers(file.content),
            }),
          },
        ];
      }),
    ),
  );
  return {
    workflow: {
      path: CODETINDER_WORKFLOW_PATH,
      kind: FILE_KINDS[workflow._tag],
      ...(workflow._tag === 'Text' && { isCurrent: workflow.content === renderGitHubWorkflow() }),
    },
    config: {
      path: PROJECT_CONFIG_PATH,
      kind: FILE_KINDS[config._tag],
      ...(configState !== undefined && { isValid: configState.isValid }),
      ...(configState?.isValid === true && { publicKey: configState.publicKey ?? null }),
    },
    principles: { path: PRINCIPLES_PATH, kind: FILE_KINDS[principles._tag] },
    guessedInstall: guessToolchain(yield* fs.readDirectory(root)).install,
    agentInstructions: instructions.flat(),
  } satisfies NonNullable<StatusReport['workingTree']>;
});

/** Looks at the working tree, the git remotes and `gh`, and changes nothing. */
export const inspectStatus = Effect.fn('status.inspect')(function* ({
  remoteName,
}: {
  readonly remoteName: string | undefined;
}) {
  const root = yield* findWorkingTreeRoot;
  const gh = { isReady: yield* isGhReady };
  if (Option.isNone(root)) {
    return {
      isGitRepository: false,
      remotes: { github: [], other: [] },
      remote: null,
      defaultBranch: null,
      workingTree: null,
      gh,
    } satisfies StatusReport;
  }
  const { githubRemotes, otherRemotes } = yield* readRemotes();
  const resolved = yield* resolveRemote(remoteName);
  const remote = resolved._tag === 'Chosen' ? resolved.remote : undefined;
  return {
    isGitRepository: true,
    remotes: {
      github: githubRemotes.map(({ name, repoFullName }) => ({ name, repo: repoFullName })),
      other: otherRemotes.map(({ name }) => name),
    },
    remote:
      resolved._tag === 'Chosen'
        ? { name: resolved.remote.name, repo: resolved.repoFullName ?? null }
        : null,
    ...(resolved._tag === 'Ambiguous' && {
      remoteNote:
        'There are several GitHub remotes and the branch tracks none of them: pass --remote.',
    }),
    ...(resolved._tag === 'NoGitHubRemote' && {
      remoteNote: 'There is no github.com remote here.',
    }),
    defaultBranch:
      remote === undefined ? null : reportDefaultBranch(yield* inspectRemote(remote.name)),
    workingTree: yield* inspectWorkingTree(root.value),
    gh,
  } satisfies StatusReport;
});

const PROBLEMS = {
  'no-config': `has the workflow, but no ${PROJECT_CONFIG_PATH}`,
  'invalid-config': `has a ${PROJECT_CONFIG_PATH} CodeTinder can't read`,
  'no-key': `has a ${PROJECT_CONFIG_PATH} without a publicKey`,
} as const;

const describeDefaultBranch = (report: DefaultBranchReport, remoteName: string): string => {
  if (report.state === 'NotFetched') {
    return `not fetched here (run \`git fetch ${remoteName}\` to see it)`;
  }
  if (report.state === 'Fresh') return `${report.refLabel} doesn't have CodeTinder yet`;
  if (report.state === 'Partial') return `${report.refLabel} ${PROBLEMS[report.problem]}`;
  const missingWorkflow = report.hasWorkflow ? '' : `, but has no ${CODETINDER_WORKFLOW_PATH}`;
  return `${report.refLabel} is set up (publicKey ${report.publicKey})${missingWorkflow}`;
};

const KIND_DESCRIPTIONS: Readonly<Record<Exclude<FileKind, 'file'>, string>> = {
  missing: 'missing',
  symlink: 'a symlink, which CodeTinder leaves alone',
  'not-utf8': 'not UTF-8 text, which CodeTinder leaves alone',
  'not-regular-file': 'not a regular file',
};

type WorkingTreeReport = NonNullable<StatusReport['workingTree']>;

const describeWorkflow = ({ kind, isCurrent }: WorkingTreeReport['workflow']): string => {
  if (kind !== 'file') return KIND_DESCRIPTIONS[kind];
  return isCurrent === true ? 'up to date' : 'differs from the current template';
};

const describeConfig = ({ kind, isValid, publicKey }: WorkingTreeReport['config']): string => {
  if (kind !== 'file') return KIND_DESCRIPTIONS[kind];
  if (isValid !== true) return "invalid: CodeTinder can't read it";
  return publicKey === null || publicKey === undefined
    ? 'valid, no publicKey'
    : `valid, publicKey ${publicKey}`;
};

const describeAgentInstructions = ({
  kind,
  mentionsPrinciples,
  hasMarkers,
}: WorkingTreeReport['agentInstructions'][number]): string => {
  if (kind !== 'file') return KIND_DESCRIPTIONS[kind];
  if (hasMarkers === true) return `points to ${PRINCIPLES_PATH}`;
  return mentionsPrinciples === true
    ? `mentions ${PRINCIPLES_PATH} (unmarked)`
    : `no pointer to ${PRINCIPLES_PATH} yet`;
};

const row = (label: string, value: string) => `  ${label.padEnd(36)}${value}`;

const describeWorkingTree = (workingTree: WorkingTreeReport): string[] => {
  const { workflow, config, principles, guessedInstall, agentInstructions } = workingTree;
  return [
    'Working tree:',
    row(workflow.path, describeWorkflow(workflow)),
    row(config.path, describeConfig(config)),
    row(
      principles.path,
      principles.kind === 'file' ? 'present' : KIND_DESCRIPTIONS[principles.kind],
    ),
    row('guessed install command', guessedInstall),
    '',
    'Agent instruction files:',
    ...(agentInstructions.length === 0
      ? [`  none of ${AGENT_INSTRUCTION_FILES.join(', ')}`]
      : agentInstructions.map(file => row(file.path, describeAgentInstructions(file)))),
  ];
};

export const formatStatus = (report: StatusReport): string => {
  const ghLine = `GitHub CLI:      ${report.gh.isReady ? 'signed in to github.com' : 'not signed in to github.com (or not installed)'}`;
  if (!report.isGitRepository) {
    return [
      'Not inside a git repository. Run this in a clone of your GitHub repository.',
      '',
      ghLine,
    ].join('\n');
  }
  const { remote, remoteNote, defaultBranch, workingTree } = report;
  const remoteLine = (() => {
    if (remote === null) return `Git remote:      none chosen. ${remoteNote ?? ''}`.trimEnd();
    const repo =
      remote.repo ?? "an SSH host alias, so CodeTinder can't tell which GitHub repository";
    return `Git remote:      ${remote.name} (${repo})`;
  })();
  return [
    remoteLine,
    ...(remote !== null && defaultBranch !== null
      ? [`Default branch:  ${describeDefaultBranch(defaultBranch, remote.name)}`]
      : []),
    ghLine,
    '',
    ...(workingTree === null ? [] : describeWorkingTree(workingTree)),
    '',
    `To add or update CodeTinder's files in this working tree: ${WIZARD_INIT_COMMAND}`,
  ].join('\n');
};

export const runStatus = Effect.fn('status.run')(function* ({
  isJson,
  remoteName,
}: {
  readonly isJson: boolean;
  readonly remoteName: string | undefined;
}) {
  const report = yield* inspectStatus({ remoteName });
  yield* Console.log(isJson ? JSON.stringify(report, null, 2) : formatStatus(report));
});
