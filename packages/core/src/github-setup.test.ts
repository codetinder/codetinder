import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { formatRepoPublicKey, REPO_PRIVATE_KEY_SECRET_NAME } from './agent-auth';
import {
  CODETINDER_CLI_VERSION,
  CODETINDER_WORKFLOW_PATH,
  githubComparePrUrl,
  removalGitHubPlan,
  renderGitHubWorkflow,
  rotateKeyPullRequestDescription,
  setupGitHubPlan,
  setupPullRequestDescription,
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
    expect(setupPullRequestDescription(plan)).toContain('npx codetinder auth');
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

  it('renders a workflow with repo-wide concurrency, secret-free prepare step, and only CODETINDER_REPO_PRIVATE_KEY', () => {
    const yaml = renderGitHubWorkflow({ cliVersion: '0.4.0' });
    const parsed = parseYaml(yaml, { strict: true }) as {
      readonly concurrency?: { readonly group?: string; readonly queue?: string };
      readonly jobs?: {
        readonly codetinder?: {
          readonly steps?: readonly {
            readonly name?: string;
            readonly env?: Readonly<Record<string, string>>;
          }[];
        };
      };
    };
    expect(parsed.concurrency?.group).toBe('codetinder');
    expect(parsed.concurrency?.queue).toBe('max');
    const prepareStep = parsed.jobs?.codetinder?.steps?.find(
      ({ name }) => name === 'Prepare coding agent',
    );
    expect(prepareStep).toBeDefined();
    expect(prepareStep?.env).not.toHaveProperty(REPO_PRIVATE_KEY_SECRET_NAME);
    expect(CODETINDER_CLI_VERSION).toBe('0.4.0');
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
    expect(yaml).toContain('Prepare coding agent');
    expect(yaml).toContain('codetinder" prepare');
    expect(yaml).toContain('codetinder@0.4.0');
    expect(yaml).toContain('NPM_CONFIG_USERCONFIG: /dev/null');
  });

  it('builds a removal plan deleting only workflow and config', () => {
    expect(removalGitHubPlan({ hasWorkflow: true, hasConfig: true }).filesToDelete).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
    ]);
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
});
