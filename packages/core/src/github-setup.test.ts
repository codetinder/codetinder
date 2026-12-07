import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { formatRepoPublicKey, REPO_PRIVATE_KEY_SECRET_NAME } from './agent-auth';
import { pointerSection } from './agent-instructions';
import {
  AGENT_INSTALL_PROMPT,
  agentInstallPrompt,
  CODETINDER_ACTION_REF,
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_INSTALL_GUIDE_URL,
  CODETINDER_WORKFLOW_PATH,
  defaultGitHubProjectSettings,
  renderGitHubWorkflow,
  rotateKeyPullRequestDescription,
  setupGitHubPlan,
  setupPullRequestDescription,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
  WIZARD_INIT_COMMAND,
  WIZARD_STATUS_COMMAND,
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
    expect(description).toContain(WIZARD_CONNECT_AGENT_COMMAND);
    expect(description).toContain(CODETINDER_GITHUB_APP_URL);
    expect(description).toContain('.cursor/rules/');
    expect(description).toContain(
      `Once this PR is merged, the [CodeTinder GitHub App](${CODETINDER_GITHUB_APP_URL}) is installed, and \`${REPO_PRIVATE_KEY_SECRET_NAME}\` is set`,
    );
  });

  it('omits agent instruction edits when includeAgentInstructions is false and explains adding the rule', () => {
    const plan = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [{ path: 'AGENTS.md', file: { _tag: 'Text', content: '# Guide\n' } }],
      includeAgentInstructions: false,
    });
    expect(plan.files.map(file => file.path)).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
      PRINCIPLES_PATH,
    ]);
    expect(plan.untouched).toEqual([]);
    const description = setupPullRequestDescription(plan);
    expect(description).toContain('Add a rule pointing your coding agents to');
    expect(description).toContain(PRINCIPLES_PATH);
  });

  it('notes when an instruction file mentions the principles path without markers', () => {
    const plan = setupGitHubPlan({
      toolchain,
      existingWorkflow: { _tag: 'Missing' },
      existingConfig: { _tag: 'Missing' },
      existingPrinciples: { _tag: 'Missing' },
      agentInstructions: [
        {
          path: 'AGENTS.md',
          file: { _tag: 'Text', content: `# Guide\n\nSee ${PRINCIPLES_PATH}.\n` },
        },
      ],
    });
    expect(plan.files.map(file => file.path)).not.toContain('AGENTS.md');
    expect(plan.notices).toContain(
      `\`AGENTS.md\` already mentions \`${PRINCIPLES_PATH}\`, so CodeTinder left it untouched. Make sure it tells coding agents to read and follow it.`,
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

  it('omits test by default without creating .codetinder/test.mjs, and writes an explicit test override', () => {
    const monorepo = guessToolchain(['pnpm-lock.yaml', 'pnpm-workspace.yaml']);
    const defaults = defaultGitHubProjectSettings(monorepo);
    expect(defaults).toEqual({
      install: 'pnpm install --frozen-lockfile',
      proposal: 'pull-request',
      tone: 'mischievous',
    });
    expect(Object.hasOwn(defaults, 'test')).toBe(false);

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
      PRINCIPLES_PATH,
      'AGENTS.md',
    ]);
    const configFile = created.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(JSON.parse(configFile?.content ?? '{}')).toEqual({
      version: 1,
      install: 'pnpm install --frozen-lockfile',
      proposal: 'pull-request',
      tone: 'mischievous',
    });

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
    expect(customSettings.files.map(file => file.path)).not.toContain('.codetinder/test.mjs');
    const customConfig = customSettings.files.find(file => file.path === PROJECT_CONFIG_PATH);
    expect(JSON.parse(customConfig?.content ?? '{}')).toEqual({
      version: 1,
      install: 'pnpm install',
      test: 'pnpm turbo test',
      proposal: 'push',
      tone: 'plain',
    });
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
    expect(WIZARD_STATUS_COMMAND).toBe('npx @codetinder/wizard@latest status');
    expect(WIZARD_INIT_COMMAND).toBe('npx @codetinder/wizard@latest init');
    expect(WIZARD_CONNECT_AGENT_COMMAND).toBe('npx @codetinder/wizard@latest connect-agent');
    expect(CODETINDER_INSTALL_GUIDE_URL).toBe('https://codetinder.dev/install.md');
    expect(AGENT_INSTALL_PROMPT).toContain(CODETINDER_INSTALL_GUIDE_URL);
    expect(agentInstallPrompt('octo/shop')).toBe(
      `Set up CodeTinder for octo/shop using ${CODETINDER_INSTALL_GUIDE_URL}`,
    );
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
});
