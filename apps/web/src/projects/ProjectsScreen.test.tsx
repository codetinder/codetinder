import { UpstreamError } from '@codetinder/api/github';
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

import { reconcileCacheUser, writeCachedRepos } from '../state/repoCache';
import { reposAtom } from '../state/repos';
import { meAtom } from '../state/session';
import { makeRepo, renderMarkup } from '../test-support';
import { ProjectsPage } from './ProjectsPage';
import { ProjectsScreen } from './ProjectsScreen';

beforeEach(() => {
  storageEntries.clear();
});

const appInstallUrl = 'https://github.com/apps/codetinder/installations/new';

describe('ProjectsScreen', () => {
  it('asks to install the app while it can see no repo', async () => {
    const markup = await renderMarkup(<ProjectsScreen appInstallUrl={appInstallUrl} repos={[]} />);
    expect(markup).toContain('Install CodeTinder on GitHub');
    expect(markup).toContain(`href="${appInstallUrl}"`);
    expect(markup).not.toContain('Add a repo');
  });

  it('asks to add a repo once the app is installed on one', async () => {
    const markup = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[makeRepo({ setupState: 'NotAdded' })]}
      />,
    );
    expect(markup).toContain('No matches yet');
    expect(markup).toContain('Add a repo');
    expect(markup).toContain('Manage repos on GitHub');
  });

  it('lists the matches, each with the one PR it waits on, and leaves out repos not added', async () => {
    const markup = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[
          makeRepo(),
          makeRepo({
            id: 'gh:2',
            name: 'setting-up',
            setupState: 'SetupOpen',
            setupPrUrl: 'https://github.com/octo/setting-up/pull/3',
          }),
          makeRepo({
            id: 'gh:3',
            name: 'leaving',
            setupState: 'Removing',
            removalPrUrl: 'https://github.com/octo/leaving/pull/9',
          }),
          makeRepo({ id: 'gh:4', name: 'single', setupState: 'NotAdded' }),
        ]}
      />,
    );
    expect(markup).toContain('Your matches');
    expect(markup).toContain('href="/projects/octo/shop"');
    expect(markup).toContain('Swiping on your pull requests');
    expect(markup).toContain('href="https://github.com/octo/setting-up/pull/3"');
    expect(markup).toContain('Removing. Merge #9 to finish.');
    expect(markup).toContain('Review removal PR');
    expect(markup).not.toContain('single');
  });

  it('shows Refresh idle, Refreshing… while revalidating, and a non-destructive error notice', async () => {
    const idle = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[makeRepo()]}
        onRefresh={() => undefined}
      />,
    );
    expect(idle).toContain('Refresh');
    expect(idle).not.toContain('Refreshing…');

    const refreshing = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[makeRepo()]}
        isRefreshing
        hasRefreshError
        onRefresh={() => undefined}
      />,
    );
    expect(refreshing).toContain('Refreshing…');
    expect(refreshing).toContain('aria-disabled="true"');
    expect(refreshing).not.toContain('showing your saved snapshot');

    const stale = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[makeRepo()]}
        hasRefreshError
        onRefresh={() => undefined}
      />,
    );
    expect(stale).toContain('Your matches');
    expect(stale).toContain('showing your saved snapshot');
  });
});

describe('ProjectsPage SWR rendering', () => {
  it('renders cached repos immediately while the initial fetch is waiting', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', { appInstallUrl, repos: [makeRepo({ name: 'instant-repo' })] });

    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [meAtom, AsyncResult.initial(true)],
          [reposAtom, AsyncResult.initial(true)],
        ]}
      >
        <ProjectsPage signIn={false} />
      </RegistryProvider>,
    );

    expect(markup).toContain('instant-repo');
    expect(markup).toContain('Refreshing…');
    expect(markup).not.toContain('Fetching your repos…');
  });

  it('keeps the loading notice on a first visit with no cache', async () => {
    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [meAtom, AsyncResult.initial(true)],
          [reposAtom, AsyncResult.initial(true)],
        ]}
      >
        <ProjectsPage signIn={false} />
      </RegistryProvider>,
    );

    expect(markup).toContain('Fetching your repos…');
  });

  it('waits for session confirmation instead of flashing cached repos when signIn is requested', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', { appInstallUrl, repos: [makeRepo({ name: 'private-repo' })] });

    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [meAtom, AsyncResult.initial(true)],
          [reposAtom, AsyncResult.initial(true)],
        ]}
      >
        <ProjectsPage signIn />
      </RegistryProvider>,
    );

    expect(markup).toContain('Fetching your repos…');
    expect(markup).not.toContain('private-repo');
  });

  it('keeps cached repos visible with a warning when revalidation fails transiently', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', { appInstallUrl, repos: [makeRepo({ name: 'cached-repo' })] });

    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [meAtom, AsyncResult.success({ userId: 'gh:1', username: 'ada', appInstallUrl })],
          [reposAtom, AsyncResult.failure(Cause.fail(new UpstreamError({ message: 'down' })))],
        ]}
      >
        <ProjectsPage signIn={false} />
      </RegistryProvider>,
    );

    expect(markup).toContain('cached-repo');
    expect(markup).toContain('showing your saved snapshot');
    expect(markup).not.toContain("Couldn't load your repos");
  });
});
