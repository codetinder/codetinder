import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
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

import { makeRepo } from '../test-support';
import {
  readActiveCacheUser,
  readCachedRepoDetail,
  readCachedRepos,
  reconcileCacheUser,
  writeCachedRepoDetail,
  writeCachedRepos,
} from './repoCache';
import {
  cachedRepoAtom,
  cachedReposAtom,
  clearAgentAuthAtom,
  closeSetupPrAtom,
  repoAtom,
  reposAtom,
} from './repos';

type Call = {
  readonly path: string;
  readonly method: string;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Headers;
};
let calls: Call[] = [];
let respond: (call: Call) => Response | Promise<Response>;

Atom.runtime.addGlobalLayer(
  Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
    const call = {
      path: new URL(input.toString()).pathname.replace(/\/$/, ''),
      method: init?.method ?? 'GET',
      credentials: init?.credentials,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    return respond(call);
  }),
);

const SHOP = { owner: 'octo', repo: 'shop' };
const appInstallUrl = 'https://github.com/apps/codetinder/installations/new';
const pullRequest = {
  pullRequestNumber: 7,
  pullRequestUrl: 'https://github.com/octo/shop/pull/7',
};

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => Effect.runPromiseExit(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }));

const write = async <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Writable<AsyncResult.AsyncResult<A, E>, W>,
  value: W,
) => {
  registry.mount(atom);
  registry.set(atom, value);
  await settled(registry, atom);
};

const readsOf = (path: string) =>
  calls.filter(call => call.method === 'GET' && call.path === path).length;

const writePaths = () => calls.filter(({ method }) => method === 'POST').map(({ path }) => path);

beforeEach(() => {
  calls = [];
  storageEntries.clear();
});

describe('the repos', () => {
  it("are read with the visitor's session cookie and no tracing headers", async () => {
    respond = () => Response.json({ appInstallUrl, repos: [] });
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    await settled(registry, reposAtom);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.credentials).toBe('include');
    expect(calls[0]?.headers.has('b3')).toBe(false);
    expect(calls[0]?.headers.has('traceparent')).toBe(false);
  });

  it('are read again, the list and the repo, once the setup PR is closed', async () => {
    respond = ({ method, path }) => {
      if (method === 'POST') return Response.json(pullRequest);
      if (path === '/api/repos') return Response.json({ appInstallUrl, repos: [makeRepo()] });
      return Response.json({
        repo: makeRepo(),
        principles: { _tag: 'Missing' },
        recentRounds: [],
      });
    };
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    registry.mount(repoAtom(SHOP));
    await Promise.all([settled(registry, reposAtom), settled(registry, repoAtom(SHOP))]);

    await write(registry, closeSetupPrAtom, SHOP);

    await vi.waitFor(() => {
      expect(readsOf('/api/repos')).toBe(2);
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
    });
    expect(writePaths()).toEqual(['/api/repos/octo/shop/setup/close']);
  });

  it('are read again, the list and the repo, once the stored credential is removed', async () => {
    respond = ({ method, path }) => {
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (path === '/api/repos') return Response.json({ appInstallUrl, repos: [makeRepo()] });
      return Response.json({
        repo: makeRepo(),
        principles: { _tag: 'Missing' },
        recentRounds: [],
      });
    };
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    registry.mount(repoAtom(SHOP));
    await Promise.all([settled(registry, reposAtom), settled(registry, repoAtom(SHOP))]);

    await write(registry, clearAgentAuthAtom, SHOP);

    await vi.waitFor(() => {
      expect(readsOf('/api/repos')).toBe(2);
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
    });
    expect(calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path)).toEqual([
      '/api/repos/octo/shop/agent-auth',
    ]);
  });
});

const meResponse = (userId: 'gh:1' | 'gh:2', username = 'ada') =>
  Response.json({ userId, username, appInstallUrl });

const shopDetail = (
  fields: Parameters<typeof makeRepo>[0] = {},
  agentAuth?: { readonly agent: 'claude'; readonly updatedAt: string },
) => ({
  repo: makeRepo(fields),
  principles: { _tag: 'Missing' as const },
  recentRounds: [],
  ...(agentAuth !== undefined && { agentAuth }),
});

describe('user-scoped SWR cache atoms', () => {
  it('renders cached repos immediately while revalidating and overwrites with fresh data', async () => {
    const cached = { appInstallUrl, repos: [makeRepo({ name: 'cached-shop' })] };
    const fresh = { appInstallUrl, repos: [makeRepo({ name: 'fresh-shop' })] };
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', cached);

    const pendingRepos = Promise.withResolvers<Response>();
    respond = ({ path }) => (path === '/api/auth/me' ? meResponse('gh:1') : pendingRepos.promise);

    const registry = AtomRegistry.make();
    registry.mount(cachedReposAtom);

    const initial = registry.get(cachedReposAtom);
    expect(AsyncResult.isSuccess(initial)).toBe(true);
    expect(initial.waiting).toBe(true);
    if (AsyncResult.isSuccess(initial)) expect(initial.value).toEqual(cached);

    pendingRepos.resolve(Response.json(fresh));
    await settled(registry, cachedReposAtom);

    const updated = registry.get(cachedReposAtom);
    expect(AsyncResult.isSuccess(updated) && updated.value).toEqual(fresh);
    expect(updated.waiting).toBe(false);
    expect(readCachedRepos('gh:1')).toEqual(fresh);
  });

  it('drops the previous user cache when another user signs in', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', { appInstallUrl, repos: [makeRepo({ name: 'ada-private' })] });

    const pendingRepos = Promise.withResolvers<Response>();
    respond = ({ path }) =>
      path === '/api/auth/me' ? meResponse('gh:2', 'bob') : pendingRepos.promise;

    const registry = AtomRegistry.make();
    registry.mount(cachedReposAtom);

    await vi.waitFor(() => {
      expect(AsyncResult.isInitial(registry.get(cachedReposAtom))).toBe(true);
    });
    expect(readActiveCacheUser()).toBe('gh:2');
    expect(readCachedRepos('gh:1')).toBeUndefined();

    const bobRepos = { appInstallUrl, repos: [makeRepo({ name: 'bob-repo' })] };
    pendingRepos.resolve(Response.json(bobRepos));
    await settled(registry, cachedReposAtom);
    expect(readCachedRepos('gh:2')).toEqual(bobRepos);
  });

  it('clears all cached snapshots on 401 Unauthorized', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', { appInstallUrl, repos: [makeRepo()] });
    writeCachedRepoDetail('gh:1', SHOP, shopDetail());

    respond = () =>
      Response.json({ code: 'UnauthorizedError', message: 'expired' }, { status: 401 });

    const registry = AtomRegistry.make();
    registry.mount(cachedReposAtom);
    await settled(registry, cachedReposAtom);

    const failed = registry.get(cachedReposAtom);
    expect(AsyncResult.isFailure(failed)).toBe(true);
    expect(AsyncResult.value(failed)._tag).toBe('None');
    expect(storageEntries.size).toBe(0);
  });

  it('keeps cached data attached on transient upstream failure', async () => {
    const cached = { appInstallUrl, repos: [makeRepo({ name: 'saved-shop' })] };
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', cached);

    respond = ({ path }) =>
      path === '/api/auth/me'
        ? meResponse('gh:1')
        : Response.json({ code: 'UpstreamError', message: 'GitHub is down' }, { status: 502 });

    const registry = AtomRegistry.make();
    registry.mount(cachedReposAtom);
    await settled(registry, cachedReposAtom);

    const failed = registry.get(cachedReposAtom);
    expect(AsyncResult.isFailure(failed)).toBe(true);
    expect(AsyncResult.value(failed)).toMatchObject({ _tag: 'Some', value: cached });
  });

  it('evicts cached repo detail on 404 without falling back to stale data', async () => {
    reconcileCacheUser('gh:1');
    writeCachedRepoDetail('gh:1', SHOP, shopDetail());

    respond = ({ path }) =>
      path === '/api/auth/me'
        ? meResponse('gh:1')
        : Response.json({ code: 'NotFoundError', message: 'gone' }, { status: 404 });

    const detailAtom = cachedRepoAtom(SHOP);
    const registry = AtomRegistry.make();
    registry.mount(detailAtom);
    await settled(registry, detailAtom);

    const failed = registry.get(detailAtom);
    expect(AsyncResult.isFailure(failed)).toBe(true);
    expect(AsyncResult.value(failed)._tag).toBe('None');
    expect(readCachedRepoDetail('gh:1', SHOP)).toBeUndefined();
  });

  it('evicts stale cached detail on clearAgentAuth and overwrites with fresh state', async () => {
    let hasAuth = true;
    const auth = { agent: 'claude' as const, updatedAt: '2026-12-04T12:00:00.000Z' };
    reconcileCacheUser('gh:1');
    writeCachedRepoDetail('gh:1', SHOP, shopDetail({}, auth));

    respond = ({ method, path }) => {
      if (path === '/api/auth/me') return meResponse('gh:1');
      if (method === 'DELETE') {
        hasAuth = false;
        return new Response(null, { status: 204 });
      }
      return Response.json(shopDetail({}, hasAuth ? auth : undefined));
    };

    const detailAtom = cachedRepoAtom(SHOP);
    const registry = AtomRegistry.make();
    registry.mount(detailAtom);
    await settled(registry, detailAtom);
    expect(readCachedRepoDetail('gh:1', SHOP)?.agentAuth).toEqual(auth);

    await write(registry, clearAgentAuthAtom, SHOP);

    await vi.waitFor(() => {
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
      expect(readCachedRepoDetail('gh:1', SHOP)?.agentAuth).toBeUndefined();
    });
  });

  it('evicts cached list and does not re-cache NotAdded detail after closeSetupPr', async () => {
    let isOpen = true;
    reconcileCacheUser('gh:1');
    writeCachedRepos('gh:1', {
      appInstallUrl,
      repos: [makeRepo({ setupState: 'SetupOpen', setupPrUrl: pullRequest.pullRequestUrl })],
    });
    writeCachedRepoDetail(
      'gh:1',
      SHOP,
      shopDetail({ setupState: 'SetupOpen', setupPrUrl: pullRequest.pullRequestUrl }),
    );

    respond = ({ method, path }) => {
      if (path === '/api/auth/me') return meResponse('gh:1');
      if (method === 'POST') {
        isOpen = false;
        return Response.json(pullRequest);
      }
      if (path === '/api/repos') {
        return Response.json({
          appInstallUrl,
          repos: [makeRepo({ setupState: isOpen ? 'SetupOpen' : 'NotAdded' })],
        });
      }
      return Response.json(shopDetail({ setupState: isOpen ? 'SetupOpen' : 'NotAdded' }));
    };

    const detailAtom = cachedRepoAtom(SHOP);
    const registry = AtomRegistry.make();
    registry.mount(detailAtom);
    await settled(registry, detailAtom);

    await write(registry, closeSetupPrAtom, SHOP);

    expect(readCachedRepos('gh:1')).toBeUndefined();
    await vi.waitFor(() => {
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
    });
    expect(readCachedRepoDetail('gh:1', SHOP)).toBeUndefined();
  });

  it('revalidates both session and repos on manual refresh', async () => {
    let version = 1;
    respond = ({ path }) =>
      path === '/api/auth/me'
        ? meResponse('gh:1')
        : Response.json({ appInstallUrl, repos: [makeRepo({ name: `shop-v${version}` })] });

    const registry = AtomRegistry.make();
    registry.mount(cachedReposAtom);
    await settled(registry, cachedReposAtom);
    expect(readCachedRepos('gh:1')?.repos[0]?.name).toBe('shop-v1');

    version = 2;
    registry.refresh(cachedReposAtom);
    await settled(registry, cachedReposAtom);

    expect(readsOf('/api/auth/me')).toBe(2);
    expect(readsOf('/api/repos')).toBe(2);
    expect(readCachedRepos('gh:1')?.repos[0]?.name).toBe('shop-v2');
  });
});
