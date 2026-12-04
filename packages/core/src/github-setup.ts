import * as Schema from 'effect/Schema';
import { newAgentsFile, pointerSection, withPointer } from './agent-instructions';
import { PRINCIPLES_PATH, renderPrinciplesDoc } from './principles';
import { PROJECT_CONFIG_PATH, type ProjectConfig, ProjectConfigSchema } from './project-config';
import type { RepoFile, SetupFile, SetupPlan, Toolchain } from './setup';

export const CODETINDER_WORKFLOW_PATH = '.github/workflows/codetinder.yml';
export const CODETINDER_CLI_VERSION = '0.3.0';
export const SETUP_PR_BRANCH = 'codetinder/setup';
export const SETUP_PR_TITLE = 'Add CodeTinder 💘';
export const REMOVAL_PR_BRANCH = 'codetinder/remove';
export const REMOVAL_PR_TITLE = 'Remove CodeTinder 💔';

export type GitHubRepoFile = RepoFile | { readonly _tag: 'Symlink' };

export type GitHubAgentInstructionFile = {
  readonly path: string;
  readonly file: Exclude<GitHubRepoFile, { _tag: 'Missing' }>;
};

export const renderGitHubWorkflow = ({
  cliVersion = CODETINDER_CLI_VERSION,
}: {
  readonly cliVersion?: string;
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
      (github.event_name == 'issue_comment' && github.event.issue.pull_request && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && contains(github.event.comment.body, 'round'))
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 26

      # Install the published CLI outside the checked-out repository with repo npm config disabled
      # so a pull request's .npmrc or node_modules/.bin cannot hijack CLI resolution.
      - name: Install CodeTinder CLI
        working-directory: \${{ runner.temp }}
        env:
          NPM_CONFIG_USERCONFIG: /dev/null
        run: npm install --prefix "\${{ runner.temp }}/codetinder-cli" --no-save codetinder@${cliVersion}

      # Runs without CODETINDER_AUTH_KEY in its environment before the main step.
      - name: Prepare coding agent
        working-directory: \${{ runner.temp }}
        env:
          CODETINDER_URL: https://codetinder.dev
        run: |
          "\${{ runner.temp }}/codetinder-cli/node_modules/.bin/codetinder" prepare

      - name: Run CodeTinder
        id: codetinder
        env:
          EVENT_NAME: \${{ github.event_name }}
          MODE: \${{ inputs.mode }}
          ROUND_ID: \${{ inputs.round_id }}
          ASK_ID: \${{ inputs.ask_id }}
          CODETINDER_URL: https://codetinder.dev
          CODETINDER_AUTH_KEY: \${{ secrets.CODETINDER_AUTH_KEY }}
        run: |
          CLI="\${{ runner.temp }}/codetinder-cli/node_modules/.bin/codetinder"
          if [ "$EVENT_NAME" = "workflow_dispatch" ] && [ "$MODE" = "learn" ]; then
            "$CLI" learn --round "$ROUND_ID" --ask "$ASK_ID"
          else
            "$CLI" generate
          fi
`;

const renderGitHubProjectConfig = (toolchain: Toolchain): string => {
  const config: ProjectConfig = {
    version: 1,
    install: toolchain.install,
    test: toolchain.test,
    proposal: 'pull-request',
    tone: 'mischievous',
  };
  return `${Schema.encodeSync(Schema.fromJsonString(ProjectConfigSchema, { space: 2 }))(config)}\n`;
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
  agentInstructions,
  cliVersion = CODETINDER_CLI_VERSION,
}: {
  readonly toolchain: Toolchain;
  readonly existingWorkflow: GitHubRepoFile;
  readonly existingConfig: GitHubRepoFile;
  readonly existingPrinciples: GitHubRepoFile;
  readonly agentInstructions: readonly GitHubAgentInstructionFile[];
  readonly cliVersion?: string;
}): SetupPlan => {
  const files: SetupFile[] = [];
  const untouched: { readonly path: string; readonly reason: string; readonly advice: string }[] =
    [];
  const notices: string[] = [];

  const workflowContent = renderGitHubWorkflow({ cliVersion });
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
    files.push({
      path: PROJECT_CONFIG_PATH,
      action: 'create',
      content: renderGitHubProjectConfig(toolchain),
    });
  } else if (existingConfig._tag !== 'Text') {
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

  const realTextInstructions = agentInstructions.filter(
    (
      entry,
    ): entry is {
      readonly path: string;
      readonly file: { readonly _tag: 'Text'; readonly content: string };
    } => entry.file._tag === 'Text',
  );
  if (realTextInstructions.length === 0 && agentInstructions.length === 0) {
    files.push({ path: 'AGENTS.md', action: 'create', content: newAgentsFile() });
  } else {
    for (const { path, file } of agentInstructions) {
      if (file._tag !== 'Text') {
        untouched.push({
          path,
          reason: file._tag === 'Symlink' ? IS_SYMLINK : NOT_UTF8,
          advice: `Point your agents at \`${PRINCIPLES_PATH}\` there yourself.`,
        });
        continue;
      }
      const updated = withPointer(file.content);
      if (updated === undefined) continue;
      files.push({
        path,
        action: 'update',
        content: updated,
        added: pointerSection(),
        summary: 'adds a section',
      });
    }
  }

  return { files, untouched, notices };
};

const GITHUB_FILE_PURPOSE: Readonly<Record<string, string>> = {
  [CODETINDER_WORKFLOW_PATH]:
    'GitHub Actions workflow that runs `npx codetinder generate` on pull requests (and `@codetinder round` comments) and `npx codetinder learn` when you press **Done**',
  [PROJECT_CONFIG_PATH]:
    'project settings (install command, test command, proposal mode, and tone — guessed from your repository, review and tweak if needed)',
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
### Next step (one time)

Connect your coding agent if you haven't already during \`npx codetinder setup\` (your credential is encrypted locally with AES-256-GCM; \`CODETINDER_AUTH_KEY\` lives only in GitHub Secrets, so \`codetinder.dev\` stores only ciphertext):

\`\`\`sh
npx codetinder auth
\`\`\`

Once this PR is merged and your secret is set, every new pull request (or any \`@codetinder round\` comment) will deal cards to swipe!
`;

export type RemovalGitHubPlan = {
  readonly filesToDelete: readonly string[];
};

export const removalGitHubPlan = ({
  hasWorkflow,
  hasConfig,
}: {
  readonly hasWorkflow: boolean;
  readonly hasConfig: boolean;
}): RemovalGitHubPlan => ({
  filesToDelete: [
    ...(hasWorkflow ? [CODETINDER_WORKFLOW_PATH] : []),
    ...(hasConfig ? [PROJECT_CONFIG_PATH] : []),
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
