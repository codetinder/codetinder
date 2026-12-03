import type { SetupPlanSuccess } from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as Atom from 'effect/reactivity/Atom';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { ApiClient, faultsAsDefects } from './client';

/** What names a repo in the API and in the app's URLs. */
export type RepoName = { readonly owner: string; readonly repo: string };

/**
 * Reactivity key of where CodeTinder stands in the visitor's repos: adding and removing name it, and
 * a refusal that how the repo stands now explains.
 */
export const REPOS = 'repos';
const setupPlanKey = ({ owner, repo }: RepoName) => `setup-plan:${owner}/${repo}`;

/**
 * The repos CodeTinder can see, each with where it stands. They are read again when the visitor
 * comes back to the tab: installing the app and merging its PRs happen on GitHub, in another one.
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

/** What the setup PR would add, read at one commit of the default branch, its `baseSha`. */
export const setupPlanAtom = Atom.family(({ owner, repo }: RepoName) =>
  ApiClient.query('repos', 'setupPlan', {
    params: { owner, repo },
    reactivityKeys: [setupPlanKey({ owner, repo })],
  }),
);

/**
 * Opens the setup PR with the files the plan read at `baseSha` showed. Refused because the repo has
 * changed since, the plan is read again, so the next press is of what the visitor then sees.
 */
export const createSetupPrAtom = ApiClient.runtime.fn(
  ({ owner, repo, baseSha }: RepoName & Pick<SetupPlanSuccess, 'baseSha'>) =>
    ApiClient.use(client =>
      client.repos.createSetupPr({ params: { owner, repo }, payload: { baseSha } }),
    ).pipe(
      faultsAsDefects,
      Effect.tapErrorTag('ConflictError', () =>
        Reactivity.invalidate([setupPlanKey({ owner, repo })]),
      ),
    ),
  { reactivityKeys: [REPOS] },
);

/** Closes the setup PR if it is open, and opens the PR that removes CodeTinder. */
export const createRemovalPrAtom = ApiClient.runtime.fn(
  ({ owner, repo }: RepoName) =>
    ApiClient.use(client => client.repos.createRemovalPr({ params: { owner, repo } })).pipe(
      faultsAsDefects,
    ),
  { reactivityKeys: [REPOS] },
);
