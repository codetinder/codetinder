import {
  type GitHubUserId,
  GitHubUserIdSchema,
  type ListReposSuccess,
  ListReposSuccessSchema,
  type RepoDetailSuccess,
  RepoDetailSuccessSchema,
} from '@codetinder/api/github';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

export const CACHE_VERSION = 1;
export const MAX_CACHED_REPO_DETAILS = 20;

const CACHE_PREFIX = 'codetinder:cache:';
const VERSION_PREFIX = `${CACHE_PREFIX}v${CACHE_VERSION}:`;
const ACTIVE_USER_KEY = `${VERSION_PREFIX}active-user`;

export type RepoCacheTarget = {
  readonly owner: string;
  readonly repo: string;
};

const ActiveUserEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(CACHE_VERSION),
    userId: GitHubUserIdSchema,
  }),
);

const ReposEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(CACHE_VERSION),
    data: ListReposSuccessSchema,
  }),
);

const RepoDetailEntrySchema = Schema.Struct({
  key: Schema.String,
  detail: RepoDetailSuccessSchema,
});
type RepoDetailEntry = typeof RepoDetailEntrySchema.Type;

const RepoDetailsEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(CACHE_VERSION),
    entries: Schema.Array(RepoDetailEntrySchema),
  }),
);

const decodeActiveUser = Schema.decodeUnknownOption(ActiveUserEnvelopeSchema);
const encodeActiveUser = Schema.encodeOption(ActiveUserEnvelopeSchema);
const decodeRepos = Schema.decodeUnknownOption(ReposEnvelopeSchema);
const encodeRepos = Schema.encodeOption(ReposEnvelopeSchema);
const decodeRepoDetails = Schema.decodeUnknownOption(RepoDetailsEnvelopeSchema);
const encodeRepoDetails = Schema.encodeOption(RepoDetailsEnvelopeSchema);

const reposStorageKey = (userId: GitHubUserId) => `${VERSION_PREFIX}${userId}:repos`;
const repoDetailsStorageKey = (userId: GitHubUserId) => `${VERSION_PREFIX}${userId}:repo-details`;
const repoEntryKey = ({ owner, repo }: RepoCacheTarget) =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}`;

// Read via `window.localStorage` rather than `globalThis.localStorage` to avoid Node's experimental
// storage warning in unit tests that stub `window`.
const resolveStorage = (storage?: Storage): Storage | undefined => {
  if (storage !== undefined) return storage;
  try {
    if (typeof window === 'undefined') return undefined;
    const candidate = window.localStorage;
    return typeof candidate?.getItem === 'function' &&
      typeof candidate.setItem === 'function' &&
      typeof candidate.removeItem === 'function'
      ? candidate
      : undefined;
  } catch {
    return undefined;
  }
};

const safeGet = (storage: Storage, key: string): string | null => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

const safeRemove = (storage: Storage, key: string): void => {
  try {
    storage.removeItem(key);
  } catch {
    // Storage locked or unavailable (e.g. private browsing).
  }
};

const safeSet = (storage: Storage, key: string, encoded: string): boolean => {
  try {
    storage.setItem(key, encoded);
    return true;
  } catch {
    // Drop any previous snapshot so a failed overwrite (e.g. QuotaExceededError) cannot leave stale data behind.
    safeRemove(storage, key);
    return false;
  }
};

const listCacheKeys = (storage: Storage): readonly string[] => {
  try {
    if (typeof storage.key !== 'function' || typeof storage.length !== 'number') return [];
    const allKeys = Array.from({ length: storage.length }, (_slot, index) => storage.key(index));
    return allKeys.filter((key): key is string => key !== null && key.startsWith(CACHE_PREFIX));
  } catch {
    return [];
  }
};

const readDecoded = <Value>(
  storage: Storage,
  key: string,
  decode: (input: unknown) => Option.Option<Value>,
): Value | undefined => {
  const raw = safeGet(storage, key);
  if (raw === null) return undefined;
  const decoded = decode(raw);
  if (Option.isNone(decoded)) {
    safeRemove(storage, key);
    return undefined;
  }
  return decoded.value;
};

const writeRepoDetailEntries = (
  storage: Storage,
  key: string,
  entries: readonly RepoDetailEntry[],
): boolean => {
  if (entries.length === 0) {
    safeRemove(storage, key);
    return true;
  }
  const encoded = encodeRepoDetails({ version: CACHE_VERSION, entries });
  if (Option.isNone(encoded)) {
    safeRemove(storage, key);
    return false;
  }
  return safeSet(storage, key, encoded.value);
};

export const readActiveCacheUser = (storage?: Storage): GitHubUserId | undefined => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return undefined;
  return readDecoded(resolved, ACTIVE_USER_KEY, decodeActiveUser)?.userId;
};

/** Keeps only `userId`'s current-version cache entries, clearing any prior user or older version. */
export const reconcileCacheUser = (userId: GitHubUserId, storage?: Storage): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const ownPrefix = `${VERSION_PREFIX}${userId}:`;
  for (const key of listCacheKeys(resolved)) {
    if (key !== ACTIVE_USER_KEY && !key.startsWith(ownPrefix)) {
      safeRemove(resolved, key);
    }
  }
  if (readActiveCacheUser(resolved) === userId) return;
  const encoded = encodeActiveUser({ version: CACHE_VERSION, userId });
  if (Option.isSome(encoded)) {
    safeSet(resolved, ACTIVE_USER_KEY, encoded.value);
  }
};

export const readCachedRepos = (
  userId: GitHubUserId,
  storage?: Storage,
): ListReposSuccess | undefined => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return undefined;
  return readDecoded(resolved, reposStorageKey(userId), decodeRepos)?.data;
};

export const writeCachedRepos = (
  userId: GitHubUserId,
  repos: ListReposSuccess,
  storage?: Storage,
): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const encoded = encodeRepos({ version: CACHE_VERSION, data: repos });
  if (Option.isNone(encoded)) return;
  safeSet(resolved, reposStorageKey(userId), encoded.value);
};

export const readCachedRepoDetail = (
  userId: GitHubUserId,
  target: RepoCacheTarget,
  storage?: Storage,
): RepoDetailSuccess | undefined => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return undefined;
  const envelope = readDecoded(resolved, repoDetailsStorageKey(userId), decodeRepoDetails);
  if (envelope === undefined) return undefined;
  const targetKey = repoEntryKey(target);
  return envelope.entries.find(({ key }) => key === targetKey)?.detail;
};

export const writeCachedRepoDetail = (
  userId: GitHubUserId,
  target: RepoCacheTarget,
  detail: RepoDetailSuccess,
  storage?: Storage,
): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const storageKey = repoDetailsStorageKey(userId);
  const targetKey = repoEntryKey(target);
  const existingEntries = readDecoded(resolved, storageKey, decodeRepoDetails)?.entries ?? [];
  const nextEntry: RepoDetailEntry = { key: targetKey, detail };
  const nextEntries = [nextEntry, ...existingEntries.filter(({ key }) => key !== targetKey)].slice(
    0,
    MAX_CACHED_REPO_DETAILS,
  );
  if (!writeRepoDetailEntries(resolved, storageKey, nextEntries) && nextEntries.length > 1) {
    // Under tight storage quota, prefer keeping the actively viewed repo over dropping everything.
    writeRepoDetailEntries(resolved, storageKey, [nextEntry]);
  }
};

export const removeCachedReposList = (storage?: Storage): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const keys = listCacheKeys(resolved).filter(key => key.endsWith(':repos'));
  for (const key of keys) safeRemove(resolved, key);
  const activeUser = readActiveCacheUser(resolved);
  if (activeUser !== undefined) safeRemove(resolved, reposStorageKey(activeUser));
};

export const removeCachedRepoDetail = (target: RepoCacheTarget, storage?: Storage): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const targetKey = repoEntryKey(target);
  const detailKeys = new Set(listCacheKeys(resolved).filter(key => key.endsWith(':repo-details')));
  const activeUser = readActiveCacheUser(resolved);
  if (activeUser !== undefined) detailKeys.add(repoDetailsStorageKey(activeUser));
  for (const storageKey of detailKeys) {
    const envelope = readDecoded(resolved, storageKey, decodeRepoDetails);
    if (envelope === undefined) continue;
    const remaining = envelope.entries.filter(({ key }) => key !== targetKey);
    if (remaining.length !== envelope.entries.length) {
      writeRepoDetailEntries(resolved, storageKey, remaining);
    }
  }
};

export const clearCachedRepoDetails = (storage?: Storage): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const keys = listCacheKeys(resolved).filter(key => key.endsWith(':repo-details'));
  for (const key of keys) safeRemove(resolved, key);
  const activeUser = readActiveCacheUser(resolved);
  if (activeUser !== undefined) safeRemove(resolved, repoDetailsStorageKey(activeUser));
};

export const clearRepoCache = (storage?: Storage): void => {
  const resolved = resolveStorage(storage);
  if (resolved === undefined) return;
  const activeUser = readActiveCacheUser(resolved);
  for (const key of listCacheKeys(resolved)) safeRemove(resolved, key);
  safeRemove(resolved, ACTIVE_USER_KEY);
  if (activeUser !== undefined) {
    safeRemove(resolved, reposStorageKey(activeUser));
    safeRemove(resolved, repoDetailsStorageKey(activeUser));
  }
};
