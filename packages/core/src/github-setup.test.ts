import { describe, expect, it } from 'vitest';
import { MANAGED_SECRET_NAMES } from './github-commands';
import {
  CODETINDER_WORKFLOW_PATH,
  removalGitHubPlan,
  renderGitHubWorkflow,
  setupGitHubPlan,
  setupPullRequestDescription,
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

  it('renders a workflow with read-only contents permission and persist-credentials disabled', () => {
    const yaml = renderGitHubWorkflow({ cliVersion: '0.1.0' });
    expect(yaml).toContain('contents: read');
    expect(yaml).toContain('id-token: write');
    expect(yaml).toContain('persist-credentials: false');
    for (const name of MANAGED_SECRET_NAMES) expect(yaml).toContain(`secrets.${name} }}`);
    expect(yaml).toContain('SECRET_NAME="CODETINDER_AGY_AUTH_JSON"');
    expect(yaml.match(/secrets\.(?!CODETINDER_)\w+/g)).toBeNull();
    expect(yaml).toContain('Install Antigravity CLI');
    expect(yaml).toContain('antigravity.google/cli/install.sh');
    expect(yaml).toContain('GITHUB_PATH');
    expect(yaml).toContain('codetinder@0.1.0');
    expect(yaml).toContain('NPM_CONFIG_USERCONFIG: /dev/null');
  });

  it('builds a removal plan deleting only workflow and config', () => {
    expect(removalGitHubPlan({ hasWorkflow: true, hasConfig: true }).filesToDelete).toEqual([
      CODETINDER_WORKFLOW_PATH,
      PROJECT_CONFIG_PATH,
    ]);
  });
});
