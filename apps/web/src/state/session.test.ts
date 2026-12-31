import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { location, storageEntries } = vi.hoisted(() => {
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
  const stub = { origin: 'https://codetinder.test', assign: vi.fn() };
  vi.stubGlobal('window', { location: stub, localStorage });
  return { location: stub, storageEntries: entries };
});

import { siteUrl } from '../config';
import { makeRepo } from '../test-support';
import { readCachedRepos, reconcileCacheUser, writeCachedRepos } from './repoCache';
import { logoutAtom, signInUrl, startSignIn } from './session';
import { toastManager } from './toasts';

let respond: () => Response;
Atom.runtime.addGlobalLayer(Layer.succeed(FetchHttpClient.Fetch, async () => respond()));

const logout = async () => {
  const registry = AtomRegistry.make();
  registry.mount(logoutAtom);
  registry.set(logoutAtom, undefined);
  await Effect.runPromiseExit(
    AtomRegistry.getResult(registry, logoutAtom, { suspendOnWaiting: true }),
  );
};

beforeEach(() => {
  location.assign.mockReset();
  storageEntries.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const seedCache = () => {
  reconcileCacheUser('gh:1');
  writeCachedRepos('gh:1', {
    appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
    repos: [makeRepo()],
  });
};

describe('startSignIn', () => {
  it("leaves for the Worker's sign-in, to come back to the page it began on", () => {
    seedCache();
    startSignIn('/rounds/AAAAbbbb1234');

    expect(storageEntries.size).toBe(0);
    expect(location.assign).toHaveBeenCalledExactlyOnceWith(
      '/auth/github/start?returnTo=%2Frounds%2FAAAAbbbb1234',
    );
  });

  it('never asks to come back to another origin', () => {
    for (const elsewhere of ['https://evil.test', '//evil.test', '/\\evil.test', 'projects', '']) {
      expect(signInUrl(elsewhere)).toBe('/auth/github/start?returnTo=%2Fprojects');
    }
  });
});

describe('logoutAtom', () => {
  it('leaves for the landing page once signed out and clears cached repos', async () => {
    seedCache();
    respond = () => new Response(null, { status: 204 });
    await logout();
    expect(storageEntries.size).toBe(0);
    expect(location.assign).toHaveBeenCalledExactlyOnceWith(siteUrl('/'));
  });

  it('counts a session that already ended as signed out and clears cached repos', async () => {
    seedCache();
    respond = () => Response.json({ code: 'UnauthorizedError', message: 'gone' }, { status: 401 });
    await logout();
    expect(storageEntries.size).toBe(0);
    expect(location.assign).toHaveBeenCalledExactlyOnceWith(siteUrl('/'));
  });

  it('stays, keeps the cache, and says so when the sign-out was not answered', async () => {
    seedCache();
    const addToast = vi.spyOn(toastManager, 'add').mockReturnValue('toast');
    respond = () => new Response('down', { status: 503 });
    await logout();
    expect(readCachedRepos('gh:1')).toBeDefined();
    expect(location.assign).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Couldn't sign out",
        description: "CodeTinder didn't respond. Try again.",
      }),
    );
  });
});
