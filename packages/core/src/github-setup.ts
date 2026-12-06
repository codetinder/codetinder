import * as Schema from 'effect/Schema';
import { REPO_PRIVATE_KEY_SECRET_NAME } from './agent-auth';
import { newAgentsFile, pointerSection, withPointer } from './agent-instructions';
import { PRINCIPLES_PATH, renderPrinciplesDoc } from './principles';
import {
  PROJECT_CONFIG_PATH,
  type ProjectConfig,
  ProjectConfigSchema,
  type RepoPublicKey,
} from './project-config';
import type { RepoFile, SetupFile, SetupPlan, Toolchain, WorkspacePackageManager } from './setup';

export const CODETINDER_WORKFLOW_PATH = '.github/workflows/codetinder.yml';
export const CODETINDER_ACTION_REF = 'codetinder/codetinder@v0';
export const CODETINDER_GITHUB_APP_URL = 'https://github.com/apps/codetinder';
export const PROJECT_TEST_HELPER_PATH = '.codetinder/test.mjs';
export const PROJECT_TEST_HELPER_COMMAND = `node ${PROJECT_TEST_HELPER_PATH}`;
export const WIZARD_COMMAND = 'npx @codetinder/wizard@latest';
export const SETUP_PR_BRANCH = 'codetinder/setup';
export const SETUP_PR_TITLE = 'Add CodeTinder 💘';
export const REMOVAL_PR_BRANCH = 'codetinder/remove';
export const REMOVAL_PR_TITLE = 'Remove CodeTinder 💔';
export const ROTATE_KEY_PR_BRANCH = 'codetinder/rotate-key';
export const ROTATE_KEY_PR_TITLE = 'Rotate CodeTinder repository key';

export type GitHubRepoFile = RepoFile | { readonly _tag: 'Symlink'; readonly target?: string };

export type GitHubProposalMode = 'pull-request' | 'push';

export type GitHubProjectSettings = {
  readonly install: string;
  readonly test: string;
  readonly proposal: GitHubProposalMode;
  readonly tone: ProjectConfig['tone'];
};

export const defaultGitHubProjectSettings = ({
  install,
  test,
  workspaceManager,
}: Toolchain): GitHubProjectSettings => ({
  install,
  test: workspaceManager === undefined ? test : PROJECT_TEST_HELPER_COMMAND,
  proposal: 'pull-request',
  tone: 'mischievous',
});

export type GitHubAgentInstructionFile = {
  readonly path: string;
  readonly file: Exclude<GitHubRepoFile, { _tag: 'Missing' }>;
};

export const renderGitHubWorkflow = ({
  actionRef = CODETINDER_ACTION_REF,
}: {
  readonly actionRef?: string;
} = {}): string => `name: CodeTinder

on:
  pull_request:
    types: [opened, ready_for_review, reopened]
  issue_comment:
    types: [created]
  workflow_dispatch:
    inputs:
      mode:
        description: Run mode (learn)
        required: true
        type: choice
        options:
          - learn
      round_id:
        description: Round ID (for learn mode)
        required: true
        type: string
      ask_id:
        description: Learn ask ID (for learn mode)
        required: true
        type: string

permissions:
  contents: read
  id-token: write

# Serialize repo-wide so rotating subscription agents never race on a single-use refresh token.
concurrency:
  group: codetinder
  cancel-in-progress: false
  queue: max

jobs:
  codetinder:
    name: CodeTinder
    runs-on: ubuntu-latest
    timeout-minutes: 45
    if: >-
      (github.event_name == 'workflow_dispatch') ||
      (github.event_name == 'pull_request' && !github.event.pull_request.draft && github.event.pull_request.head.repo.full_name == github.repository && !startsWith(github.event.pull_request.head.ref, 'codetinder/')) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && (contains(github.event.comment.body, '@codetinder round') || contains(github.event.comment.body, '@codetinder[bot] round') || contains(github.event.comment.body, '/codetinder round')))
    steps:
      - name: Checkout repository
        uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Run CodeTinder
        uses: ${actionRef}
        with:
          repo-private-key: \${{ secrets.${REPO_PRIVATE_KEY_SECRET_NAME} }}
`;

const ProjectConfigJsonSchema = Schema.fromJsonString(ProjectConfigSchema, { space: 2 });

const formatProjectConfig = (config: ProjectConfig): string =>
  `${Schema.encodeSync(ProjectConfigJsonSchema)(config)}\n`;

const WORKSPACE_TEST_COMMANDS: Readonly<
  Record<WorkspacePackageManager, { readonly binary: string; readonly filterFlag: string }>
> = {
  pnpm: { binary: 'pnpm', filterFlag: '--filter' },
  npm: { binary: 'npm', filterFlag: '--workspace' },
  yarn: { binary: 'yarn', filterFlag: 'workspace' },
};

/** Zero-dependency Node script that scopes monorepo tests to packages holding target files. */
export const renderWorkspaceTestHelper = (workspaceManager: WorkspacePackageManager): string => {
  const { binary, filterFlag } = WORKSPACE_TEST_COMMANDS[workspaceManager];
  return `// Runs tests only for the workspace package(s) holding CODETINDER_TARGET_FILES /
// CODETINDER_TARGET_FILE, falling back to the full test command when no target files are given.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FULL_TEST_COMMAND = ['${binary}', ['test']];
const packageTestCommand = packageName => ['${binary}', ['${filterFlag}', packageName, 'test']];

const readManifest = directory => {
  const manifestPath = join(directory, 'package.json');
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? manifest
      : undefined;
  } catch {
    return undefined;
  }
};

const hasTestScript = manifest => {
  const { scripts } = manifest;
  return (
    typeof scripts === 'object' &&
    scripts !== null &&
    typeof scripts.test === 'string' &&
    scripts.test.trim() !== ''
  );
};

const readNamedPackage = directory => {
  const manifest = readManifest(directory);
  if (manifest === undefined) return undefined;
  if (typeof manifest.name !== 'string' || manifest.name.trim() === '') return undefined;
  return { name: manifest.name, hasTestScript: hasTestScript(manifest) };
};

const findNearestPackage = (directory, repoRoot) => {
  if (directory === repoRoot || dirname(directory) === directory) return undefined;
  return readNamedPackage(directory) ?? findNearestPackage(dirname(directory), repoRoot);
};

export const resolveTargets = (files, repoRoot) => {
  const root = resolve(repoRoot);
  const packagesByName = new Map();
  const rootFiles = new Set();
  for (const file of files) {
    if (file === '') continue;
    const absolutePath = resolve(root, file);
    const fromRoot = relative(root, absolutePath);
    if (fromRoot === '' || fromRoot === '..' || fromRoot.startsWith(\`..\${sep}\`)) continue;
    const nearestPackage = findNearestPackage(dirname(absolutePath), root);
    if (nearestPackage === undefined) {
      rootFiles.add(fromRoot);
      continue;
    }
    if (!packagesByName.has(nearestPackage.name)) {
      packagesByName.set(nearestPackage.name, nearestPackage);
    }
  }
  return { packages: [...packagesByName.values()], rootFiles: [...rootFiles] };
};

const parseFileList = rawValue => {
  const parsed = (() => {
    try {
      return JSON.parse(rawValue);
    } catch {
      return rawValue.split(/\\r?\\n/).filter(line => line !== '');
    }
  })();
  if (!Array.isArray(parsed) || !parsed.every(entry => typeof entry === 'string')) {
    throw new Error('CODETINDER_TARGET_FILES must be a JSON array of paths, or one path per line');
  }
  return parsed;
};

export const readTargetFiles = ({
  CODETINDER_TARGET_FILE: targetFile,
  CODETINDER_TARGET_FILES: targetFileList,
}) => [
  ...(targetFile ? [targetFile] : []),
  ...(targetFileList ? parseFileList(targetFileList) : []),
];

const runCommand = ([command, args], cwd) => {
  const outcome = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (outcome.error !== undefined) {
    process.stderr.write(\`Failed to run \${command}: \${outcome.error.message}\\n\`);
    process.exit(1);
  }
  if (outcome.status !== 0) {
    process.exit(outcome.status ?? 1);
  }
};

const scriptPath = fileURLToPath(import.meta.url);
const isMain =
  import.meta.main ?? (process.argv[1] !== undefined && resolve(process.argv[1]) === scriptPath);

if (isMain) {
  const repoRoot = resolve(dirname(scriptPath), '..');
  const targetFiles = readTargetFiles(process.env);
  if (targetFiles.length === 0) {
    runCommand(FULL_TEST_COMMAND, repoRoot);
    process.exit(0);
  }

  const { packages, rootFiles } = resolveTargets(targetFiles, repoRoot);
  if (rootFiles.length > 0) {
    const rootManifest = readManifest(repoRoot);
    if (rootManifest !== undefined && hasTestScript(rootManifest)) {
      runCommand(FULL_TEST_COMMAND, repoRoot);
      process.exit(0);
    }
    process.stdout.write(
      \`No tests to run: \${rootFiles.length} file(s) outside workspace packages and root package.json has no test script.\\n\`,
    );
  } else if (packages.length === 0) {
    process.stdout.write('No tests to run: no workspace package holds the target file(s).\\n');
  }

  for (const { name, hasTestScript: hasTests } of packages) {
    if (!hasTests) {
      process.stdout.write(\`No tests to run: \${name} has no test script.\\n\`);
      continue;
    }
    runCommand(packageTestCommand(name), repoRoot);
  }
}
`;
};

const renderGitHubProjectConfig = (
  { install, test, proposal, tone }: GitHubProjectSettings,
  publicKey?: RepoPublicKey,
): string =>
  formatProjectConfig({
    version: 1,
    install,
    test,
    proposal,
    tone,
    ...(publicKey !== undefined && { publicKey }),
  });

/** Resolves a relative POSIX symlink target within the repo root, or `undefined` if it escapes. */
const resolveRepoSymlinkTarget = (linkPath: string, rawTarget: string): string | undefined => {
  if (
    rawTarget === '' ||
    rawTarget.startsWith('/') ||
    rawTarget.endsWith('/') ||
    rawTarget.includes('\0') ||
    rawTarget.includes('\\')
  ) {
    return undefined;
  }
  const resolvedSegments = linkPath.split('/').slice(0, -1);
  for (const segment of rawTarget.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (resolvedSegments.length === 0) return undefined;
      resolvedSegments.pop();
      continue;
    }
    resolvedSegments.push(segment);
  }
  return resolvedSegments.length === 0 ? undefined : resolvedSegments.join('/');
};

const tryDecodeProjectConfig = (content: string): ProjectConfig | undefined => {
  try {
    return Schema.decodeUnknownSync(ProjectConfigJsonSchema)(content);
  } catch {
    return undefined;
  }
};

/** Returns updated `.codetinder/config.json` content with `publicKey` set, preserving unknown fields. */
export const withConfigPublicKey = (
  existingContent: string,
  publicKey: RepoPublicKey,
): string | undefined => {
  if (tryDecodeProjectConfig(existingContent) === undefined) return undefined;
  const raw: unknown = JSON.parse(existingContent);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return `${JSON.stringify({ ...raw, publicKey }, null, 2)}\n`;
};

const NOT_UTF8 = "it isn't UTF-8 text, so changing it could garble it";
const IS_SYMLINK = 'it is a symlink, so CodeTinder leaves the target file untouched';

/**
 * Plans the GitHub setup PR: `.github/workflows/codetinder.yml`, `.codetinder/config.json`, an
 * empty `.codetinder/principles.md` (preserving an existing one), and a pointer section in each
 * existing agent instruction file (skipping symlinks and non-UTF-8 files) or a new `AGENTS.md`.
 */
export const setupGitHubPlan = ({
  toolchain,
  existingWorkflow,
  existingConfig,
  existingPrinciples,
  existingTestHelper = { _tag: 'Missing' },
  agentInstructions,
  actionRef = CODETINDER_ACTION_REF,
  publicKey,
  settings,
}: {
  readonly toolchain: Toolchain;
  readonly existingWorkflow: GitHubRepoFile;
  readonly existingConfig: GitHubRepoFile;
  readonly existingPrinciples: GitHubRepoFile;
  readonly existingTestHelper?: GitHubRepoFile;
  readonly agentInstructions: readonly GitHubAgentInstructionFile[];
  readonly actionRef?: string;
  readonly publicKey?: RepoPublicKey;
  readonly settings?: GitHubProjectSettings;
}): SetupPlan => {
  const files: SetupFile[] = [];
  const untouched: { readonly path: string; readonly reason: string; readonly advice: string }[] =
    [];
  const notices: string[] = [];

  const workflowContent = renderGitHubWorkflow({ actionRef });
  if (existingWorkflow._tag === 'Missing') {
    files.push({ path: CODETINDER_WORKFLOW_PATH, action: 'create', content: workflowContent });
  } else if (existingWorkflow._tag === 'Text' && existingWorkflow.content !== workflowContent) {
    files.push({
      path: CODETINDER_WORKFLOW_PATH,
      action: 'update',
      content: workflowContent,
      added: workflowContent,
      summary: 'updates workflow',
    });
  } else if (existingWorkflow._tag !== 'Text') {
    untouched.push({
      path: CODETINDER_WORKFLOW_PATH,
      reason: existingWorkflow._tag === 'Symlink' ? IS_SYMLINK : NOT_UTF8,
      advice: `Create \`${CODETINDER_WORKFLOW_PATH}\` manually.`,
    });
  }

  if (existingConfig._tag === 'Missing') {
    const projectSettings = settings ?? defaultGitHubProjectSettings(toolchain);
    files.push({
      path: PROJECT_CONFIG_PATH,
      action: 'create',
      content: renderGitHubProjectConfig(projectSettings, publicKey),
    });
    if (
      toolchain.workspaceManager !== undefined &&
      projectSettings.test.includes(PROJECT_TEST_HELPER_PATH)
    ) {
      if (existingTestHelper._tag === 'Missing') {
        files.push({
          path: PROJECT_TEST_HELPER_PATH,
          action: 'create',
          content: renderWorkspaceTestHelper(toolchain.workspaceManager),
        });
      } else if (existingTestHelper._tag === 'Text') {
        notices.push(`Existing \`${PROJECT_TEST_HELPER_PATH}\` is kept as is.`);
      } else {
        untouched.push({
          path: PROJECT_TEST_HELPER_PATH,
          reason: existingTestHelper._tag === 'Symlink' ? IS_SYMLINK : NOT_UTF8,
          advice: `Create \`${PROJECT_TEST_HELPER_PATH}\` manually.`,
        });
      }
    }
  } else if (existingConfig._tag === 'Text') {
    if (publicKey !== undefined) {
      const parsed = tryDecodeProjectConfig(existingConfig.content);
      const updated =
        parsed !== undefined && parsed.publicKey === undefined
          ? withConfigPublicKey(existingConfig.content, publicKey)
          : undefined;
      if (updated !== undefined) {
        files.push({
          path: PROJECT_CONFIG_PATH,
          action: 'update',
          content: updated,
          added: `"publicKey": "${publicKey}"`,
          summary: 'adds public key',
        });
      }
    }
  } else {
    untouched.push({
      path: PROJECT_CONFIG_PATH,
      reason: existingConfig._tag === 'Symlink' ? IS_SYMLINK : NOT_UTF8,
      advice: `Add your install and test commands to \`${PROJECT_CONFIG_PATH}\` manually.`,
    });
  }

  if (existingPrinciples._tag === 'Missing') {
    files.push({
      path: PRINCIPLES_PATH,
      action: 'create',
      content: renderPrinciplesDoc([]),
    });
  } else {
    notices.push(`Existing \`${PRINCIPLES_PATH}\` is kept as is.`);
  }

  if (agentInstructions.length === 0) {
    files.push({ path: 'AGENTS.md', action: 'create', content: newAgentsFile() });
  } else {
    const updatedInstructionPaths = new Set<string>();
    const alreadyPointedInstructionPaths = new Set<string>();
    for (const { path, file } of agentInstructions) {
      if (file._tag !== 'Text') continue;
      const updated = withPointer(file.content);
      if (updated === undefined) {
        alreadyPointedInstructionPaths.add(path);
        continue;
      }
      updatedInstructionPaths.add(path);
      files.push({
        path,
        action: 'update',
        content: updated,
        added: pointerSection(),
        summary: 'adds a section',
      });
    }
    for (const { path, file } of agentInstructions) {
      if (file._tag === 'Text') continue;
      const resolvedTarget =
        file._tag === 'Symlink' && file.target !== undefined
          ? resolveRepoSymlinkTarget(path, file.target)
          : undefined;
      if (resolvedTarget !== undefined && updatedInstructionPaths.has(resolvedTarget)) {
        notices.push(
          `\`${path}\` is a symlink to \`${resolvedTarget}\`, which this pull request updates.`,
        );
        continue;
      }
      if (resolvedTarget !== undefined && alreadyPointedInstructionPaths.has(resolvedTarget)) {
        notices.push(
          `\`${path}\` is a symlink to \`${resolvedTarget}\`, which already points to \`${PRINCIPLES_PATH}\`.`,
        );
        continue;
      }
      untouched.push({
        path,
        reason: file._tag === 'Symlink' ? IS_SYMLINK : NOT_UTF8,
        advice: `Point your agents at \`${PRINCIPLES_PATH}\` there yourself.`,
      });
    }
  }

  return { files, untouched, notices };
};

const GITHUB_FILE_PURPOSE: Readonly<Record<string, string>> = {
  [CODETINDER_WORKFLOW_PATH]:
    'GitHub Actions workflow that runs CodeTinder on pull requests (and `@codetinder round` comments) and learns from your swipes when you press **Done**',
  [PROJECT_CONFIG_PATH]:
    'project settings (install command, test command, proposal mode, tone, and repository public key; commands are guessed, review and tweak if needed)',
  [PROJECT_TEST_HELPER_PATH]:
    'workspace test helper that runs only the `test` script of the package(s) holding `CODETINDER_TARGET_FILES` (falling back to the full test command when no target files are given)',
  [PRINCIPLES_PATH]: 'your coding principles document, updated after each swiped round',
};

const githubFileLine = (file: SetupFile): string => {
  const purpose = GITHUB_FILE_PURPOSE[file.path];
  if (purpose === undefined) {
    return `- \`${file.path}\`: ${file.action === 'create' ? 'created with' : 'adds'} a short pointer telling your coding agents to follow \`${PRINCIPLES_PATH}\`.`;
  }
  return `- \`${file.path}\`: ${purpose}.`;
};

export const setupPullRequestDescription = ({ files, untouched, notices }: SetupPlan): string =>
  `💘 **Ready to teach your agents some taste?**

Merging this pull request connects CodeTinder to this repository. Here is what it adds:

${[
  ...files.map(githubFileLine),
  ...untouched.map(
    ({ path, reason, advice }) => `- \`${path}\`: left untouched because ${reason}. ${advice}`,
  ),
].join('\n')}
${notices.map(notice => `\nℹ️ ${notice}\n`).join('')}
### Next steps (one time)

1. Install the [CodeTinder GitHub App](${CODETINDER_GITHUB_APP_URL}) on this repository if it isn't installed already (it does not request \`secrets\` or \`workflows\` write access).
2. Connect your coding agent if you haven't already in the wizard (your credential is encrypted locally with this repository's public key; \`${REPO_PRIVATE_KEY_SECRET_NAME}\` lives only in GitHub Secrets, so \`codetinder.dev\` stores only ciphertext):

\`\`\`sh
${WIZARD_COMMAND}
\`\`\`

Once this PR is merged, the [CodeTinder GitHub App](${CODETINDER_GITHUB_APP_URL}) is installed, and \`${REPO_PRIVATE_KEY_SECRET_NAME}\` is set, every new pull request (or any \`@codetinder round\` comment) will deal cards to swipe!
`;

/** Pull request description for rotating `publicKey` in `.codetinder/config.json` without touching workflow files. */
export const rotateKeyPullRequestDescription = (publicKey: RepoPublicKey): string =>
  `**Rotate CodeTinder repository key**

Updates \`publicKey\` in \`${PROJECT_CONFIG_PATH}\` to \`${publicKey}\`.

Make sure \`${REPO_PRIVATE_KEY_SECRET_NAME}\` is updated in GitHub Secrets, then run \`${WIZARD_COMMAND}\` and reconnect your coding agent so GitHub Actions can decrypt the stored credential.
`;

export type RemovalGitHubPlan = {
  readonly filesToDelete: readonly string[];
};

export const removalGitHubPlan = ({
  hasWorkflow,
  hasConfig,
  hasTestHelper = false,
}: {
  readonly hasWorkflow: boolean;
  readonly hasConfig: boolean;
  readonly hasTestHelper?: boolean;
}): RemovalGitHubPlan => ({
  filesToDelete: [
    ...(hasWorkflow ? [CODETINDER_WORKFLOW_PATH] : []),
    ...(hasConfig ? [PROJECT_CONFIG_PATH] : []),
    ...(hasTestHelper ? [PROJECT_TEST_HELPER_PATH] : []),
  ],
});

export const removalPullRequestDescription = ({ filesToDelete }: RemovalGitHubPlan): string =>
  `💔 **Parting ways?**

Merging this pull request removes CodeTinder's automation from this repository:

${filesToDelete.map(path => `- Deletes \`${path}\``).join('\n')}

Your \`${PRINCIPLES_PATH}\` file and past rounds on \`codetinder.dev\` are left untouched for you to keep or delete whenever you like.
`;

const MAX_COMPARE_URL_LENGTH = 6000;

/** Prefilled GitHub compare URL for opening a pull request in a browser without `gh`. */
export const githubComparePrUrl = ({
  repoFullName,
  baseBranch,
  headBranch,
  title,
  body,
}: {
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly title: string;
  readonly body: string;
}): string => {
  const encodeRef = (ref: string) => ref.split('/').map(encodeURIComponent).join('/');
  const base = `https://github.com/${repoFullName}/compare/${encodeRef(baseBranch)}...${encodeRef(headBranch)}`;
  const withTitle = `${base}?expand=1&title=${encodeURIComponent(title)}`;
  const withBody = `${withTitle}&body=${encodeURIComponent(body)}`;
  return withBody.length <= MAX_COMPARE_URL_LENGTH ? withBody : withTitle;
};
