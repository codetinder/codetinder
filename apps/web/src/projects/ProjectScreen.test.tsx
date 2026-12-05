import type { RepoDetailSuccess, RepoPrinciplesView, RepoSetupState } from '@codetinder/api/github';
import { WIZARD_COMMAND } from '@codetinder/core';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { makeRepo, renderMarkup } from '../test-support';
import { agentSetupDisplay } from './agentSetup';
import { ProjectScreen } from './ProjectScreen';

const docUrl = 'https://github.com/octo/shop/blob/main/.codetinder/principles.md';
const learned: RepoPrinciplesView = {
  _tag: 'Parsed',
  docUrl,
  principles: [
    {
      id: 'guard-clauses',
      section: 'General',
      strength: 'strong',
      statement: 'Handle special cases with early returns.',
    },
  ],
};
const empty: RepoPrinciplesView = { _tag: 'Empty', docUrl };

const render = ({
  principles,
  agentAuth,
  ...repo
}: Pick<RepoDetailSuccess, 'principles' | 'agentAuth'> & Parameters<typeof makeRepo>[0]) =>
  renderMarkup(
    <ProjectScreen
      detail={{
        repo: makeRepo(repo),
        principles,
        recentRounds: [],
        ...(agentAuth !== undefined && { agentAuth }),
      }}
    />,
  );

describe('ProjectScreen', () => {
  it('puts setting up first until a round has been learned', async () => {
    const markup = await render({ principles: empty });
    expect(markup.indexOf('Run rounds')).toBeGreaterThan(-1);
    expect(markup.indexOf('Run rounds')).toBeLessThan(markup.indexOf('Your taste so far'));
    expect(markup).toContain(WIZARD_COMMAND);
    expect(markup).toContain('href="https://github.com/octo/shop/settings/secrets/actions"');
    expect(markup).toContain('Connect a coding agent');
    expect(markup).not.toContain('Connected:');
    expect(markup).toContain('Nothing learned yet');
  });

  it('says which agent is connected, and since when', async () => {
    const markup = await render({
      principles: empty,
      agentAuth: { agent: 'claude', updatedAt: '2026-12-04T12:00:00.000Z' },
    });
    expect(markup).toMatch(/Connected: Claude \(encrypted\) · updated [^<]*2026/u);
  });

  it('offers Remove credential only to someone who can push, once an agent is connected', async () => {
    const agentAuth = { agent: 'claude', updatedAt: '2026-12-04T12:00:00.000Z' } as const;
    expect(await render({ principles: empty, agentAuth })).toContain('>Remove credential</button>');
    expect(await render({ principles: empty })).not.toContain('Remove credential');
    expect(await render({ principles: empty, agentAuth, canManage: false })).not.toContain(
      'Remove credential',
    );
  });

  it('puts what it learned first after that, the setup folded into one row under it', async () => {
    const markup = await render({ principles: learned });
    expect(markup).toContain('Handle special cases with early returns.');
    expect(markup).toContain(`href="${docUrl}"`);
    expect(markup.indexOf('Agent setup &amp; commands')).toBeGreaterThan(
      markup.indexOf('Your taste so far'),
    );
    expect(markup).not.toContain(WIZARD_COMMAND);
  });

  it('offers Remove only to someone who can push', async () => {
    expect(await render({ principles: learned })).toContain('More for shop');
    expect(await render({ principles: learned, canManage: false })).not.toContain('More for shop');
  });
});

describe('agentSetupDisplay', () => {
  const displays = (principles: RepoPrinciplesView) =>
    (['SetupOpen', 'Ready', 'Removing'] satisfies RepoSetupState[]).map(setupState =>
      agentSetupDisplay({ setupState, principles }),
    );

  it('stays open while setup is unfinished, and goes with CodeTinder', () => {
    expect(displays(empty)).toEqual(['open', 'open', 'hidden']);
    expect(displays(learned)).toEqual(['open', 'folded', 'hidden']);
    expect(displays({ _tag: 'Parsed', principles: [], docUrl })).toEqual([
      'open',
      'open',
      'hidden',
    ]);
  });
});
