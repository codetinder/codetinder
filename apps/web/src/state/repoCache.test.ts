import type { GitHubUserId, ListReposSuccess, RepoDetailSuccess } from '@codetinder/api/github';
import { describe, expect, it } from 'vitest';
import { makeRepo } from '../test-support';
import {
  CACHE_VERSION,
  clearCachedRepoDetails,
  clearRepoCache,
  MAX_CACHED_REPO_DETAILS,
  readActiveCacheUser,
  readCachedRepoDetail,
  readCachedRepos,
  reconcileCacheUser,
  removeCachedRepoDetail,
  removeCachedReposList,
  writeCachedRepoDetail,
  writeCachedRepos,
} from './repoCache';

const ADA: GitHubUserId = 'gh:1';
const BOB: GitHubUserId = 'gh:2';
const APP_INSTALL_URL = 'https://github.com/apps/codetinder/installations/new';

const makeMemoryStorage = (
  options: { readonly maxValueLength?: number; readonly shouldThrowOnSet?: boolean } = {},
): Storage & { readonly entries: Map<string, string> } => {
  const entries = new Map<string, string>();
  return {
    entries,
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
      if (
        options.shouldThrowOnSet ||
        (options.maxValueLength !== undefined && value.length > options.maxValueLength)
      ) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      entries.set(key, value);
    },
  };
};

const makeList = (name = 'shop'): ListReposSuccess => ({
  appInstallUrl: APP_INSTALL_URL,
  repos: [makeRepo({ name, fullName: `octo/${name}` })],
});

const makeDetail = (
  name = 'shop',
  overrides: {
    readonly repo?: Partial<ReturnType<typeof makeRepo>>;
    readonly principles?: RepoDetailSuccess['principles'];
    readonly recentRounds?: RepoDetailSuccess['recentRounds'];
  } = {},
): RepoDetailSuccess => ({
  repo: makeRepo({ name, fullName: `octo/${name}`, ...overrides.repo }),
  principles: overrides.principles ?? { _tag: 'Missing' },
  recentRounds: overrides.recentRounds ?? [],
});

describe('repoCache', () => {
  it('uses cache version 2 so pre-v2 snapshots are invalidated', () => {
    expect(CACHE_VERSION).toBe(2);
  });

  it('round-trips repos and case-insensitive repo details per user', () => {
    const storage = makeMemoryStorage();
    const list = makeList('shop');
    const detail = makeDetail('shop', {
      repo: { agentAuth: { agent: 'claude', updatedAt: '2026-12-04T12:00:00.000Z' } },
    });

    writeCachedRepos(ADA, list, storage);
    writeCachedRepoDetail(ADA, { owner: 'Octo', repo: 'Shop' }, detail, storage);

    expect(readCachedRepos(ADA, storage)).toEqual(list);
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'shop' }, storage)).toEqual(detail);
    expect(readCachedRepoDetail(ADA, { owner: 'OCTO', repo: 'SHOP' }, storage)).toEqual(detail);
  });

  it('isolates cached entries by user ID', () => {
    const storage = makeMemoryStorage();
    const adaList = makeList('ada-repo');
    const bobList = makeList('bob-repo');
    const adaDetail = makeDetail('ada-repo');

    writeCachedRepos(ADA, adaList, storage);
    writeCachedRepos(BOB, bobList, storage);
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'ada-repo' }, adaDetail, storage);

    expect(readCachedRepos(ADA, storage)).toEqual(adaList);
    expect(readCachedRepos(BOB, storage)).toEqual(bobList);
    expect(readCachedRepoDetail(BOB, { owner: 'octo', repo: 'ada-repo' }, storage)).toBeUndefined();
    expect(readCachedRepos('gh:999', storage)).toBeUndefined();
  });

  it('clears another user and old-version entries on user switch while leaving unrelated keys alone', () => {
    const storage = makeMemoryStorage();
    storage.setItem('unrelated-pref', 'keep-me');
    storage.setItem('codetinder:cache:v1:gh:1:repos', '{"legacy":true}');
    reconcileCacheUser(ADA, storage);
    writeCachedRepos(ADA, makeList('ada-repo'), storage);
    writeCachedRepoDetail(
      ADA,
      { owner: 'octo', repo: 'ada-repo' },
      makeDetail('ada-repo'),
      storage,
    );

    reconcileCacheUser(BOB, storage);

    expect(readActiveCacheUser(storage)).toBe(BOB);
    expect(readCachedRepos(ADA, storage)).toBeUndefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'ada-repo' }, storage)).toBeUndefined();
    expect(storage.getItem('codetinder:cache:v1:gh:1:repos')).toBeNull();
    expect(storage.getItem('unrelated-pref')).toBe('keep-me');
  });

  it('clears all cache keys on clearRepoCache without touching unrelated keys', () => {
    const storage = makeMemoryStorage();
    storage.setItem('theme', 'blush');
    storage.setItem('codetinder:cache:v0:stale', '1');
    reconcileCacheUser(ADA, storage);
    writeCachedRepos(ADA, makeList(), storage);
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'shop' }, makeDetail(), storage);

    clearRepoCache(storage);

    expect([...storage.entries.keys()]).toEqual(['theme']);
    expect(readActiveCacheUser(storage)).toBeUndefined();
    expect(readCachedRepos(ADA, storage)).toBeUndefined();
  });

  it('treats corrupted JSON, invalid schemas, and wrong cache versions as misses and drops them', () => {
    const storage = makeMemoryStorage();
    const reposKey = `codetinder:cache:v${CACHE_VERSION}:${ADA}:repos`;
    const detailsKey = `codetinder:cache:v${CACHE_VERSION}:${ADA}:repo-details`;
    const activeKey = `codetinder:cache:v${CACHE_VERSION}:active-user`;

    storage.setItem(reposKey, '{not json');
    expect(readCachedRepos(ADA, storage)).toBeUndefined();
    expect(storage.getItem(reposKey)).toBeNull();

    storage.setItem(reposKey, JSON.stringify({ version: CACHE_VERSION + 1, data: makeList() }));
    expect(readCachedRepos(ADA, storage)).toBeUndefined();
    expect(storage.getItem(reposKey)).toBeNull();

    storage.setItem(
      detailsKey,
      JSON.stringify({ version: CACHE_VERSION, entries: [{ key: 'x' }] }),
    );
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'shop' }, storage)).toBeUndefined();
    expect(storage.getItem(detailsKey)).toBeNull();

    storage.setItem(activeKey, JSON.stringify({ version: CACHE_VERSION, userId: 'not-a-gh-id' }));
    expect(readActiveCacheUser(storage)).toBeUndefined();
    expect(storage.getItem(activeKey)).toBeNull();
  });

  it('bounds stored repo details to the LRU cap and promotes updated repos', () => {
    const storage = makeMemoryStorage();
    for (let index = 0; index < MAX_CACHED_REPO_DETAILS; index++) {
      const name = `repo-${index}`;
      writeCachedRepoDetail(ADA, { owner: 'octo', repo: name }, makeDetail(name), storage);
    }

    // Re-write repo-0 so it moves to the most-recent slot; repo-1 is now oldest.
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'repo-0' }, makeDetail('repo-0'), storage);
    writeCachedRepoDetail(
      ADA,
      { owner: 'octo', repo: 'repo-new' },
      makeDetail('repo-new'),
      storage,
    );

    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'repo-0' }, storage)).toBeDefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'repo-new' }, storage)).toBeDefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'repo-1' }, storage)).toBeUndefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'repo-2' }, storage)).toBeDefined();
  });

  it('evicts targeted entries cleanly without disturbing sibling repos', () => {
    const storage = makeMemoryStorage();
    reconcileCacheUser(ADA, storage);
    writeCachedRepos(ADA, makeList(), storage);
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'shop' }, makeDetail('shop'), storage);
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'blog' }, makeDetail('blog'), storage);

    removeCachedRepoDetail({ owner: 'OCTO', repo: 'shop' }, storage);
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'shop' }, storage)).toBeUndefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'blog' }, storage)).toBeDefined();

    removeCachedReposList(storage);
    expect(readCachedRepos(ADA, storage)).toBeUndefined();

    clearCachedRepoDetails(storage);
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'blog' }, storage)).toBeUndefined();
  });

  it('degrades silently when storage is absent, throws QuotaExceededError, or throws on access', () => {
    expect(readActiveCacheUser()).toBeUndefined();
    expect(readCachedRepos(ADA)).toBeUndefined();
    expect(() => writeCachedRepos(ADA, makeList())).not.toThrow();

    const full = makeMemoryStorage({ shouldThrowOnSet: true });
    full.entries.set(
      `codetinder:cache:v${CACHE_VERSION}:${ADA}:repos`,
      JSON.stringify({ version: CACHE_VERSION, data: makeList('stale') }),
    );
    expect(() => writeCachedRepos(ADA, makeList('fresh'), full)).not.toThrow();
    // Stale snapshot is removed rather than retained after a failed overwrite.
    expect(readCachedRepos(ADA, full)).toBeUndefined();

    const singleEntrySize = JSON.stringify({
      version: CACHE_VERSION,
      entries: [{ key: 'octo/latest', detail: makeDetail('latest') }],
    }).length;
    const tight = makeMemoryStorage({ maxValueLength: singleEntrySize + 20 });
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'first' }, makeDetail('first'), tight);
    writeCachedRepoDetail(ADA, { owner: 'octo', repo: 'latest' }, makeDetail('latest'), tight);
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'first' }, tight)).toBeUndefined();
    expect(readCachedRepoDetail(ADA, { owner: 'octo', repo: 'latest' }, tight)).toBeDefined();

    const blockedWindow = {};
    Object.defineProperty(blockedWindow, 'localStorage', {
      get: () => {
        throw new DOMException('Access denied', 'SecurityError');
      },
    });
    const previousWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', { value: blockedWindow, configurable: true });
    try {
      expect(readActiveCacheUser()).toBeUndefined();
      expect(readCachedRepos(ADA)).toBeUndefined();
      expect(() => writeCachedRepos(ADA, makeList())).not.toThrow();
      expect(() => clearRepoCache()).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, 'window', { value: previousWindow, configurable: true });
    }
  });
});
