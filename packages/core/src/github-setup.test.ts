import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { formatRepoPublicKey, REPO_PRIVATE_KEY_SECRET_NAME } from './agent-auth';
import { pointerSection } from './agent-instructions';
import {
  CODETINDER_ACTION_REF,
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_WORKFLOW_PATH,
  defaultGitHubProjectSettings,
  githubComparePrUrl,
  PROJECT_TEST_HELPER_COMMAND,
  PROJECT_TEST_HELPER_PATH,
  removalGitHubPlan,
  renderGitHubWorkflow,
  renderWorkspaceTestHelper,
  rotateKeyPullRequestDescription,
  setupGitHubPlan,
  setupPullRequestDescription,
  WIZARD_COMMAND,
  withConfigPublicKey,
} from './github-setup';
import { PRINCIPLES_PATH } from './principles';
import { PROJECT_CONFIG_PATH } from './project-config';
import { guessToolchain } from './setup';

describe('setupGitHubPlan', () => {
  const toolchain = guessToolchain(['pnpm-lock.yaml']);

  it('creates workflow, config, principles, and AGENTS.md on a clean repo', () => {
    const plan = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [],
    });
    expect(plan.files.map(file => file.path)).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
      PRINCIPLES_PATH,
      'AGENTS.md',
    ]);
    expect(plan.untouched).toEqual([]);
    const description = setupPullRequestDescription(plan);
    expect(description).toContain(WIZARD_COMMAND);
    expect(description).toContain(CODETINDER_GITHUB_APP_URL);
    expect(description).toContain(
      `Once this PR is merged, the [CodeTinder GitHub App](${CODETINDER_GITHUB_APP_URL}) is installed, and \`${REPO_PRIVATE_KEY_SECRET_NAME}\` is set`,
    );
  });

  it('skips the symlink warning when the target is an instruction file updated or already covered', () => {
    const updated = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [
        { path: 'CLAUDE.md', file: { _tag: 'Symlink', target: './GEMINI.md' } },
        { path: 'GEMINI.md', file: { _tag: 'Text', content: '# Gemini\n' } },
        {
          path: '.github/copilot-instructions.md',
          file: { _tag: 'Symlink', target: '../AGENTS.md' },
        },
        { path: 'AGENTS.md', file: { _tag: 'Text', content: `# Agents\n\n${pointerSection()}` } },
      ],
    });
    expect(updated.files.map(file => file.path)).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
      PRINCIPLES_PATH,
      'GEMINI.md',
    ]);
    expect(updated.untouched).toEqual([]);
    expect(updated.notices).toEqual([
      '`CLAUDE.md` is a symlink to `GEMINI.md`, which this pull request updates.',
      '`.github/copilot-instructions.md` is a symlink to `AGENTS.md`, which already points to `.codetinder/principles.md`.',
    ]);
  });

  it('still warns for symlinks whose target escapes the repo or is not updated by the PR', () => {
    const cases: readonly { readonly path: string; readonly target: string }[] = [
      { path: 'CLAUDE.md', target: 'docs/AGENTS.md' },
      { path: 'CLAUDE.md', target: '../AGENTS.md' },
      { path: 'CLAUDE.md', target: '../repo/AGENTS.md' },
      { path: 'CLAUDE.md', target: '/abs/AGENTS.md' },
      { path: 'CLAUDE.md', target: 'AGENTS.md/' },
      { path: 'CLAUDE.md', target: 'AGENTS.md\0' },
      { path: 'CLAUDE.md', target: 'sub\\AGENTS.md' },
      { path: 'CLAUDE.md', target: 'CLAUDE.md' },
      { path: 'CLAUDE.md', target: 'GEMINI.md' },
      { path: '.github/copilot-instructions.md', target: '../../AGENTS.md' },
    ];
    for (const entry of cases) {
      const plan = setupGitHubPlan({
        toolchain,
        existingWorkflow: { _tag: 'Missing' },
        existingConfig: { _tag: 'Missing' },
        existingPrinciples: { _tag: 'Missing' },
        agentInstructions: [
          { path: 'AGENTS.md', file: { _tag: 'Text', content: '# Guide\n' } },
          { path: 'GEMINI.md', file: { _tag: 'NotUtf8' } },
          { path: entry.path, file: { _tag: 'Symlink', target: entry.target } },
        ],
      });
      expect(plan.untouched.map(({ path }) => path)).toContain(entry.path);
    }

    const broken = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [{ path: 'CLAUDE.md', file: { _tag: 'Symlink', target: 'AGENTS.md' } }],
    });
    expect(broken.untouched.map(({ path }) => path)).toEqual(['CLAUDE.md']);
  });

  it('plans a workspace test helper for monorepos only when creating a new config that uses it', () => {
    const monorepo = guessToolchain(['pnpm-lock.yaml', 'pnpm-workspace.yaml']);
    expect(defaultGitHubProjectSettings(monorepo).test).toBe(PROJECT_TEST_HELPER_COMMAND);

    const created = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [],
    });
    expect(created.files.map(file => file.path)).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
      PROJECT_TEST_HELPER_PATH,
      PRINCIPLES_PATH,
      'AGENTS.md',
    ]);
    const configFile = created.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(configFile?.content).toContain(`"test": "${PROJECT_TEST_HELPER_COMMAND}"`);
    const description = setupPullRequestDescription(created);
    expect(description).toContain(`- \`${PROJECT_TEST_HELPER_PATH}\`: workspace test helper`);

    const customSettings = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [],
      settings: {
        install: 'pnpm install',
        test: 'pnpm turbo test',
        proposal: 'push',
        tone: 'plain',
      },
    });
    expect(customSettings.files.map(file => file.path)).not.toContain(PROJECT_TEST_HELPER_PATH);
    const customConfig = customSettings.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(customConfig?.content).toContain('"test": "pnpm turbo test"');
    expect(customConfig?.content).toContain('"proposal": "push"');
    expect(customConfig?.content).toContain('"tone": "plain"');

    const wrappedHelper = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [],
      settings: {
        install: 'pnpm install',
        test: `CI=1 ${PROJECT_TEST_HELPER_COMMAND}`,
        proposal: 'pull-request',
        tone: 'mischievous',
      },
    });
    expect(wrappedHelper.files.map(file => file.path)).toContain(PROJECT_TEST_HELPER_PATH);

    const existingConfig = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Text', content: '{"version":1}' },
      existingPrinciples: { _tag: 'Text', content: '# existing' },
      agentInstructions: [],
    });
    expect(existingConfig.files.map(file => file.path)).not.toContain(PROJECT_TEST_HELPER_PATH);

    const symlinkedConfig = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Symlink' },
      existingPrinciples: { _tag: 'Symlink' },
      agentInstructions: [],
    });
    expect(symlinkedConfig.files.map(file => file.path)).not.toContain(PROJECT_TEST_HELPER_PATH);

    const keptHelper = setupGitHubPlan({
      toolchain: monorepo,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      existingTestHelper: { _tag: 'Text', content: '// custom\n' },
      agentInstructions: [],
    });
    expect(keptHelper.files.map(file => file.path)).not.toContain(PROJECT_TEST_HELPER_PATH);
    expect(keptHelper.notices).toContain(`Existing \`${PROJECT_TEST_HELPER_PATH}\` is kept as is.`);
  });

  it('preserves existing principles and skips symlinked agent guides', () => {
    const plan = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Text', content: '{"version":1}' },
      existingPrinciples: { _tag: 'Text', content: '# existing' },
      agentInstructions: [
        { path: 'AGENTS.md', file: { _tag: 'Text', content: '# Guide\n' } },
        { path: 'CLAUDE.md', file: { _tag: 'Symlink' } },
      ],
    });
    expect(plan.files.map(file => file.path)).toEqual([CODETINDER_WORKFLOW_PATH, 'AGENTS.md']);
    expect(plan.untouched.map(entry => entry.path)).toEqual(['CLAUDE.md']);
    expect(plan.notices[0]).toContain(PRINCIPLES_PATH);
  });

  it('includes publicKey in new config and adds it to existing config without overwriting fields', () => {
    const publicKey = formatRepoPublicKey('K'.repeat(43));
    const created = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [],
      publicKey,
    });
    const createdConfig = created.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(createdConfig?.content).toContain(`"publicKey": "${publicKey}"`);

    const existingJson = JSON.stringify(
      {
        version: 1,
        install: 'pnpm install',
        test: 'pnpm test',
        proposal: 'pull-request',
        tone: 'plain',
        futureSetting: { keep: true },
      },
      null,
      2,
    );
    const updated = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Text', content: renderGitHubWorkflow() },
      existingConfig: { _tag: 'Text', content: existingJson },
      existingPrinciples: { _tag: 'Text', content: '# existing' },
      agentInstructions: [],
      publicKey,
    });
    const configUpdate = updated.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(configUpdate?.action).toBe('update');
    expect(configUpdate?.content).toContain(`"publicKey": "${publicKey}"`);
    expect(configUpdate?.content).toContain('"tone": "plain"');
    expect(configUpdate?.content).toContain('"futureSetting"');

    const rotatedKey = formatRepoPublicKey('R'.repeat(43));
    const rotated = withConfigPublicKey(configUpdate?.content ?? '', rotatedKey);
    expect(rotated).toContain(`"publicKey": "${rotatedKey}"`);
    expect(rotated).toContain('"tone": "plain"');
    expect(rotated).toContain('"futureSetting"');
    expect(rotateKeyPullRequestDescription(rotatedKey)).toContain(REPO_PRIVATE_KEY_SECRET_NAME);
  });

  it('renders a thin workflow invoking the composite GitHub Action with repo-wide concurrency and only CODETINDER_REPO_PRIVATE_KEY', () => {
    const yaml = renderGitHubWorkflow({ actionRef: 'codetinder/codetinder@v0' });
    const parsed = parseYaml(yaml, { strict: true }) as {
      readonly concurrency?: { readonly group?: string; readonly queue?: string };
      readonly jobs?: {
        readonly codetinder?: {
          readonly if?: string;
          readonly steps?: readonly {
            readonly name?: string;
            readonly uses?: string;
            readonly with?: Readonly<Record<string, string>>;
          }[];
        };
      };
    };
    expect(parsed.concurrency?.group).toBe('codetinder');
    expect(parsed.concurrency?.queue).toBe('max');
    const checkoutStep = parsed.jobs?.codetinder?.steps?.find(
      ({ name }) => name === 'Checkout repository',
    );
    expect(checkoutStep?.uses).toBe('actions/checkout@v6');
    expect(yaml).not.toContain('actions/checkout@v4');
    const jobIf = parsed.jobs?.codetinder?.if ?? '';
    expect(jobIf).not.toContain("contains(github.event.comment.body, 'round')");
    const needles = [...jobIf.matchAll(/contains\(github\.event\.comment\.body, '([^']+)'\)/g)].map(
      match => match[1]?.toLowerCase() ?? '',
    );
    expect(needles).toEqual(['@codetinder round', '@codetinder[bot] round', '/codetinder round']);
    const matchesTrigger = (body: string) =>
      needles.some(needle => body.toLowerCase().includes(needle));
    for (const trigger of [
      '@codetinder round',
      '@CODETINDER ROUND please',
      '@codetinder[bot] round',
      '/codetinder round',
    ]) {
      expect(matchesTrigger(trigger)).toBe(true);
    }
    for (const noise of [
      'looks good all around',
      'runs in the background',
      'try it in the playground',
      'worked around a bug in @codetinder/wizard',
    ]) {
      expect(matchesTrigger(noise)).toBe(false);
    }
    const runStep = parsed.jobs?.codetinder?.steps?.find(({ name }) => name === 'Run CodeTinder');
    expect(runStep?.uses).toBe('codetinder/codetinder@v0');
    expect(runStep?.with).toEqual({
      'repo-private-key': `\${{ secrets.${REPO_PRIVATE_KEY_SECRET_NAME} }}`,
    });
    expect(CODETINDER_ACTION_REF).toBe('codetinder/codetinder@v0');
    expect(WIZARD_COMMAND).toBe('npx @codetinder/wizard@latest');
    expect(yaml).toContain('contents: read');
    expect(yaml).toContain('id-token: write');
    expect(yaml).toContain('persist-credentials: false');
    expect(yaml).toContain('group: codetinder');
    expect(yaml).toContain('queue: max');
    expect(yaml.match(/secrets\.\w+/g)).toEqual([`secrets.${REPO_PRIVATE_KEY_SECRET_NAME}`]);
    expect(yaml).not.toContain('CODETINDER_AUTH_KEY');
    expect(yaml).not.toContain('CODETINDER_AGENT');
    expect(yaml).not.toContain('vars.');
    expect(yaml).not.toContain('Persist rotated agent auth');
  });

  it('builds a removal plan deleting workflow, config, and optional test helper', () => {
    expect(removalGitHubPlan({ hasWorkflow: true, hasConfig: true }).filesToDelete).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
    ]);
    expect(
      removalGitHubPlan({ hasWorkflow: true, hasConfig: true, hasTestHelper: true }).filesToDelete,
    ).toEqual([CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH, PROJECT_TEST_HELPER_PATH]);
  });

  it('builds a prefilled GitHub compare URL and drops oversized bodies', () => {
    const shortUrl = githubComparePrUrl({
      repoFullName: 'ada/engine',
      baseBranch: 'main',
      headBranch: 'codetinder/setup',
      title: 'Add CodeTinder',
      body: 'Hello world',
    });
    expect(shortUrl).toBe(
      'https://github.com/ada/engine/compare/main...codetinder/setup?expand=1&title=Add%20CodeTinder&body=Hello%20world',
    );
    const longUrl = githubComparePrUrl({
      repoFullName: 'ada/engine',
      baseBranch: 'release/1.0',
      headBranch: 'codetinder/setup',
      title: 'Add CodeTinder',
      body: 'x'.repeat(7000),
    });
    expect(longUrl).toBe(
      'https://github.com/ada/engine/compare/release/1.0...codetinder/setup?expand=1&title=Add%20CodeTinder',
    );
  });
  it('renders manager-specific workspace test helper commands', () => {
    expect(renderWorkspaceTestHelper('pnpm')).toContain(
      "['pnpm', ['--filter', packageName, 'test']]",
    );
    expect(renderWorkspaceTestHelper('npm')).toContain(
      "['npm', ['--workspace', packageName, 'test']]",
    );
    expect(renderWorkspaceTestHelper('yarn')).toContain(
      "['yarn', ['workspace', packageName, 'test']]",
    );
  });
});
