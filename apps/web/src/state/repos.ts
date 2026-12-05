import { faultsAsDefects } from '@internal/effect-api';
import * as Atom from 'effect/reactivity/Atom';
import { ApiClient } from './client';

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

/** What the setup PR would add, as the default branch stands. */
export const setupPlanAtom = Atom.family(({ owner, repo }: RepoName) =>
  ApiClient.query('repos', 'setupPlan', { params: { owner, repo } }),
);

/** Closes the setup PR nobody has merged. */
export const closeSetupPrAtom = ApiClient.runtime.fn(
  ({ owner, repo }: RepoName) =>
    ApiClient.use(client => client.repos.closeSetupPr({ params: { owner, repo } })).pipe(
      faultsAsDefects,
    ),
  { reactivityKeys: [REPOS] },
);

/** Deletes the repo's stored encrypted credential, and any upload of one still waiting. */
export const clearAgentAuthAtom = ApiClient.runtime.fn(
  ({ owner, repo }: RepoName) =>
    ApiClient.use(client => client.repos.clearAgentAuth({ params: { owner, repo } })).pipe(
      faultsAsDefects,
    ),
  { reactivityKeys: [REPOS] },
);
