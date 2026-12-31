import type { GitHubUserId, UnauthorizedError } from '@codetinder/api/github';
import { faultsAsDefects } from '@internal/effect-api';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import { ApiClient } from './client';
import {
  readActiveCacheUser,
  readCachedRepoDetail,
  readCachedRepos,
  removeCachedRepoDetail,
  removeCachedReposList,
  writeCachedRepoDetail,
  writeCachedRepos,
} from './repoCache';
import { meAtom } from './session';

/** What names a repo in the API and in the app's URLs. */
export type RepoName = { readonly owner: string; readonly repo: string };

/**
 * Reactivity key of where CodeTinder stands in the visitor's repos: closing a setup PR, and deciding
 * on or removing a credential, name it, as does a refusal that how the repo stands now explains.
 */
export const REPOS = 'repos';

/**
 * The repos CodeTinder can see, each with where it stands. They are read again when the visitor
 * comes back to the tab: installing the app and merging its PRs happen away from it.
 */
export const reposAtom = ApiClient.query('repos', 'list', { reactivityKeys: [REPOS] }).pipe(
  Atom.refreshOnWindowFocus,
);

/** One repo: where it stands and what its principles doc holds. Read again as `reposAtom` is. */
export const repoAtom = Atom.family(({ owner, repo }: RepoName) =>
  ApiClient.query('repos', 'get', {
    params: { owner, repo },
    reactivityKeys: [REPOS],
  }).pipe(Atom.refreshOnWindowFocus),
);

/**
 * Stale-while-revalidate overlay backed by `repoCache`: serves a cached snapshot while the initial
 * fetch is waiting (or after a transient failure), and persists live responses only once `meAtom`
 * confirms who owns them.
 */
const withUserScopedCache = <Value extends object, Failure extends { readonly _tag: string }>(
  sourceAtom: Atom.Atom<AsyncResult.AsyncResult<Value, Failure>>,
  {
    read,
    write,
    shouldDropOnError,
    onDropError,
  }: {
    readonly read: (userId: GitHubUserId) => Value | undefined;
    readonly write: (userId: GitHubUserId, value: Value) => void;
    readonly shouldDropOnError: (error: Failure) => boolean;
    readonly onDropError?: () => void;
  },
): Atom.Atom<AsyncResult.AsyncResult<Value, Failure | UnauthorizedError>> => {
  const persistedOwners = new WeakMap<object, GitHubUserId>();
  const droppedFailures = new WeakSet<object>();

  return Atom.readable(
    get => {
      const meResult = get(meAtom);
      const sourceResult = get(sourceAtom);

      const meError = Option.getOrUndefined(AsyncResult.error(meResult));
      if (
        AsyncResult.isFailure(meResult) &&
        !meResult.waiting &&
        meError?._tag === 'UnauthorizedError'
      ) {
        return AsyncResult.fail(meError);
      }

      const verifiedUserId = Option.getOrUndefined(
        Option.map(AsyncResult.value(meResult), ({ userId }) => userId),
      );
      const isMeSettled = AsyncResult.isSuccess(meResult) && !meResult.waiting;
      const cacheUserId = verifiedUserId ?? readActiveCacheUser();

      if (AsyncResult.isInitial(sourceResult)) {
        const cached = cacheUserId === undefined ? undefined : read(cacheUserId);
        return cached === undefined ? sourceResult : AsyncResult.success(cached, { waiting: true });
      }

      if (AsyncResult.isSuccess(sourceResult)) {
        const previousOwner = persistedOwners.get(sourceResult.value);
        if (
          previousOwner !== undefined &&
          verifiedUserId !== undefined &&
          previousOwner !== verifiedUserId
        ) {
          return AsyncResult.initial(true);
        }
        if (previousOwner === undefined && !sourceResult.waiting && isMeSettled) {
          persistedOwners.set(sourceResult.value, meResult.value.userId);
          write(meResult.value.userId, sourceResult.value);
        }
        return sourceResult;
      }

      if (Option.exists(AsyncResult.error(sourceResult), shouldDropOnError)) {
        if (
          !sourceResult.waiting &&
          onDropError !== undefined &&
          !droppedFailures.has(sourceResult)
        ) {
          droppedFailures.add(sourceResult);
          onDropError();
        }
        return AsyncResult.failure(sourceResult.cause, { waiting: sourceResult.waiting });
      }

      const existingPrevious = Option.getOrUndefined(sourceResult.previousSuccess);
      if (existingPrevious !== undefined) {
        const previousOwner = persistedOwners.get(existingPrevious.value);
        if (
          previousOwner !== undefined &&
          verifiedUserId !== undefined &&
          previousOwner !== verifiedUserId
        ) {
          return AsyncResult.failure(sourceResult.cause, { waiting: sourceResult.waiting });
        }
        return sourceResult;
      }

      const cached = cacheUserId === undefined ? undefined : read(cacheUserId);
      if (cached === undefined) return sourceResult;
      return AsyncResult.failure(sourceResult.cause, {
        previousSuccess: Option.some(AsyncResult.success(cached)),
        waiting: sourceResult.waiting,
      });
    },
    refresh => {
      refresh(meAtom);
      refresh(sourceAtom);
    },
  );
};

/** `reposAtom` with a user-scoped `localStorage` snapshot shown while revalidating. */
export const cachedReposAtom = withUserScopedCache(reposAtom, {
  read: userId => readCachedRepos(userId),
  write: (userId, repos) => writeCachedRepos(userId, repos),
  shouldDropOnError: error => error._tag === 'UnauthorizedError',
});

/** `repoAtom` with a user-scoped `localStorage` snapshot shown while revalidating. */
export const cachedRepoAtom = Atom.family(({ owner, repo }: RepoName) =>
  withUserScopedCache(repoAtom({ owner, repo }), {
    read: userId => {
      const detail = readCachedRepoDetail(userId, { owner, repo });
      return detail?.repo.setupState === 'NotAdded' ? undefined : detail;
    },
    write: (userId, detail) => {
      if (detail.repo.setupState === 'NotAdded') {
        removeCachedRepoDetail({ owner, repo });
        return;
      }
      writeCachedRepoDetail(userId, { owner, repo }, detail);
    },
    shouldDropOnError: error =>
      error._tag === 'UnauthorizedError' ||
      error._tag === 'ForbiddenError' ||
      error._tag === 'NotFoundError',
    onDropError: () => removeCachedRepoDetail({ owner, repo }),
  }),
);

/** What the setup PR would add, as the default branch stands. */
export const setupPlanAtom = Atom.family(({ owner, repo }: RepoName) =>
  ApiClient.query('repos', 'setupPlan', { params: { owner, repo } }),
);

/** Closes the setup PR nobody has merged. */
export const closeSetupPrAtom = ApiClient.runtime.fn(
  ({ owner, repo }: RepoName) =>
    ApiClient.use(client => client.repos.closeSetupPr({ params: { owner, repo } })).pipe(
      faultsAsDefects,
      Effect.tap(() =>
        Effect.sync(() => {
          removeCachedReposList();
          removeCachedRepoDetail({ owner, repo });
        }),
      ),
    ),
  { reactivityKeys: [REPOS] },
);

/** Deletes the repo's stored encrypted credential, and any upload of one still waiting. */
export const clearAgentAuthAtom = ApiClient.runtime.fn(
  ({ owner, repo }: RepoName) =>
    ApiClient.use(client => client.repos.clearAgentAuth({ params: { owner, repo } })).pipe(
      faultsAsDefects,
      Effect.tap(() =>
        Effect.sync(() => {
          removeCachedReposList();
          removeCachedRepoDetail({ owner, repo });
        }),
      ),
    ),
  { reactivityKeys: [REPOS] },
);
