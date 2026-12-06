import {
  type RepoDetailSuccess,
  type RepoPrinciplesView,
  type RepoSetupState,
  UpstreamError,
} from '@codetinder/api/github';
import { WIZARD_COMMAND } from '@codetinder/core';
import { RegistryProvider } from '@effect/atom-react';
import * as Cause from 'effect/Cause';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storageEntries = vi.hoisted(() => {
  const entries = new Map<string, string>();
  const localStorage: Storage = {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: key => entries.get(key) ?? null,
    key: index => [...entries.keys()][index] ?? null,
    removeItem: key => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
  vi.stubGlobal('window', {
    location: { origin: 'https://codetinder.test' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    localStorage,
  });
  return entries;
});

import { reconcileCacheUser, writeCachedRepoDetail } from '../state/repoCache';
import { repoAtom } from '../state/repos';
import { meAtom } from '../state/session';
import { makeRepo, renderMarkup } from '../test-support';
import { agentSetupDisplay } from './agentSetup';
import { ProjectPage } from './ProjectPage';
import { ProjectScreen } from './ProjectScreen';

beforeEach(() => {
  storageEntries.clear();
});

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

describe('ProjectPage SWR rendering', () => {
  const cachedDetail: RepoDetailSuccess = {
    repo: makeRepo(),
    principles: learned,
    recentRounds: [],
  };

  it('renders cached repo detail immediately while refreshing in the background', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepoDetail('gh:1', { owner: 'octo', repo: 'shop' }, cachedDetail);

    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [meAtom, AsyncResult.initial(true)],
          [repoAtom({ owner: 'octo', repo: 'shop' }), AsyncResult.initial(true)],
        ]}
      >
        <ProjectPage owner="octo" repo="shop" />
      </RegistryProvider>,
    );

    expect(markup).toContain('Handle special cases with early returns.');
    expect(markup).toContain('Refreshing…');
    expect(markup).not.toContain('Fetching your match…');
  });

  it('keeps cached detail visible with a warning on transient revalidation error', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepoDetail('gh:1', { owner: 'octo', repo: 'shop' }, cachedDetail);

    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [
            meAtom,
            AsyncResult.success({
              userId: 'gh:1',
              username: 'ada',
              appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
            }),
          ],
          [
            repoAtom({ owner: 'octo', repo: 'shop' }),
            AsyncResult.failure(Cause.fail(new UpstreamError({ message: 'down' }))),
          ],
        ]}
      >
        <ProjectPage owner="octo" repo="shop" />
      </RegistryProvider>,
    );

    expect(markup).toContain('Handle special cases with early returns.');
    expect(markup).toContain('showing your saved snapshot');
    expect(markup).not.toContain("Couldn't load this repo");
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
