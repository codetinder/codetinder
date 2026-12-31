import { describe, expect, it } from 'vitest';
import { makeRepo, renderWithRouter } from '../test-support';
import {
  ProjectCallToAction,
  ProjectStatus,
  projectCallToAction,
  projectStatus,
} from './ProjectStatus';

const AGENT_AUTH = { agent: 'claude' as const, updatedAt: '2026-12-04T12:00:00.000Z' };
const SETUP_PR_URL = 'https://github.com/octo/shop/pull/12';
const REMOVAL_PR_URL = 'https://github.com/octo/shop/pull/18';

describe('projectStatus', () => {
  it('distinguishes Ready readiness by agent connection and push access', () => {
    expect(projectStatus(makeRepo({ setupState: 'Ready', agentAuth: AGENT_AUTH }))).toEqual({
      tone: '[&>svg]:text-hot-pink',
      message: 'Swiping on pull requests',
    });

    expect(projectStatus(makeRepo({ setupState: 'Ready', canManage: true }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'No coding agent connected. Connect one to start.',
    });

    expect(projectStatus(makeRepo({ setupState: 'Ready', canManage: false }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'No coding agent connected. Someone with push access needs to connect one.',
    });
  });

  it('reflects SetupOpen PR number and agent connection state', () => {
    expect(
      projectStatus(
        makeRepo({ setupState: 'SetupOpen', setupPrUrl: SETUP_PR_URL, agentAuth: AGENT_AUTH }),
      ),
    ).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Merge setup PR #12 to start.',
    });

    expect(projectStatus(makeRepo({ setupState: 'SetupOpen', agentAuth: AGENT_AUTH }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Merge the setup PR to start.',
    });

    expect(projectStatus(makeRepo({ setupState: 'SetupOpen', setupPrUrl: SETUP_PR_URL }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Merge setup PR #12 and connect a coding agent to start.',
    });

    expect(projectStatus(makeRepo({ setupState: 'SetupOpen' }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Merge the setup PR and connect a coding agent to start.',
    });

    expect(
      projectStatus(
        makeRepo({
          setupState: 'SetupOpen',
          setupPrUrl: SETUP_PR_URL,
          agentAuth: AGENT_AUTH,
          canManage: false,
        }),
      ),
    ).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Setup PR #12 is open. Someone with push access needs to merge it.',
    });

    expect(
      projectStatus(
        makeRepo({ setupState: 'SetupOpen', setupPrUrl: SETUP_PR_URL, canManage: false }),
      ),
    ).toEqual({
      tone: '[&>svg]:text-petal',
      message:
        'Setup PR #12 is open. Someone with push access needs to merge it and connect a coding agent.',
    });
  });

  it('covers Removing and NotAdded states', () => {
    expect(
      projectStatus(makeRepo({ setupState: 'Removing', removalPrUrl: REMOVAL_PR_URL })),
    ).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Removing. Merge #18 to finish.',
    });

    expect(projectStatus(makeRepo({ setupState: 'Removing' }))).toEqual({
      tone: '[&>svg]:text-petal',
      message: 'Removing. Merge the removal PR to finish.',
    });

    expect(projectStatus(makeRepo({ setupState: 'NotAdded' }))).toEqual({
      tone: 'font-semibold text-wine [&>svg]:text-lipstick',
      message: 'Not added yet',
    });
  });
});

describe('projectCallToAction', () => {
  it('offers Connect agent only on Ready repos without an agent when manageable and allowed', () => {
    const readyNoAuthManage = makeRepo({ setupState: 'Ready', canManage: true });
    expect(projectCallToAction({ repo: readyNoAuthManage, showConnectAction: true })).toEqual({
      kind: 'connect',
      label: 'Connect agent',
      owner: 'octo',
      repo: 'shop',
    });
    expect(
      projectCallToAction({ repo: readyNoAuthManage, showConnectAction: false }),
    ).toBeUndefined();
    expect(projectCallToAction({ repo: readyNoAuthManage })).toBeUndefined();

    expect(
      projectCallToAction({
        repo: makeRepo({ setupState: 'Ready', canManage: false }),
        showConnectAction: true,
      }),
    ).toBeUndefined();
    expect(
      projectCallToAction({
        repo: makeRepo({ setupState: 'Ready', canManage: true, agentAuth: AGENT_AUTH }),
        showConnectAction: true,
      }),
    ).toBeUndefined();
  });

  it('offers external PR pills on SetupOpen and Removing regardless of showConnectAction', () => {
    for (const showConnectAction of [false, true]) {
      expect(
        projectCallToAction({
          repo: makeRepo({ setupState: 'SetupOpen', setupPrUrl: SETUP_PR_URL }),
          showConnectAction,
        }),
      ).toEqual({ kind: 'external', label: 'Review setup PR', href: SETUP_PR_URL });

      expect(
        projectCallToAction({
          repo: makeRepo({
            setupState: 'SetupOpen',
            setupPrUrl: SETUP_PR_URL,
            agentAuth: AGENT_AUTH,
          }),
          showConnectAction,
        }),
      ).toEqual({ kind: 'external', label: 'Review setup PR', href: SETUP_PR_URL });

      expect(
        projectCallToAction({
          repo: makeRepo({ setupState: 'Removing', removalPrUrl: REMOVAL_PR_URL }),
          showConnectAction,
        }),
      ).toEqual({ kind: 'external', label: 'Review removal PR', href: REMOVAL_PR_URL });
    }
  });
});

describe('ProjectStatus and ProjectCallToAction rendering', () => {
  it('renders an internal /projects/$owner/$repo link for Connect agent without target="_blank"', async () => {
    const repo = makeRepo({ setupState: 'Ready', canManage: true });
    const markup = await renderWithRouter(
      <>
        <ProjectStatus repo={repo} />
        <ProjectCallToAction repo={repo} showConnectAction />
      </>,
    );

    expect(markup).toContain('No coding agent connected. Connect one to start.');
    expect(markup).toContain('href="/projects/octo/shop"');
    expect(markup).toContain('>Connect agent</a>');
    expect(markup).not.toContain('target="_blank"');
  });

  it('omits Connect agent on the repo detail page when showConnectAction is not set', async () => {
    const repo = makeRepo({ setupState: 'Ready', canManage: true });
    const markup = await renderWithRouter(<ProjectCallToAction repo={repo} />);

    expect(markup).toBe('');
  });

  it('renders an external link for Review setup PR', async () => {
    const repo = makeRepo({ setupState: 'SetupOpen', setupPrUrl: SETUP_PR_URL });
    const markup = await renderWithRouter(<ProjectCallToAction repo={repo} showConnectAction />);

    expect(markup).toContain(`href="${SETUP_PR_URL}"`);
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('Review setup PR');
  });
});
