import type { AgentAuthRequestId } from '@codetinder/core';
import { faultsAsDefects } from '@internal/effect-api';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { ApiClient } from './client';
import { clearCachedRepoDetails, removeCachedRepoDetail, removeCachedReposList } from './repoCache';
import { REPOS } from './repos';

export type CliAuthDecision = 'approve' | 'reject';

const cliAuthRequestKey = (id: AgentAuthRequestId) => `cli-auth:${id}`;

/**
 * An encrypted agent credential `npx @codetinder/wizard@latest` asks to save. Read again when the
 * visitor comes back to the tab: they may have installed the app on GitHub, or the request may have expired.
 */
export const cliAuthRequestAtom = Atom.family((id: AgentAuthRequestId) =>
  ApiClient.query('cliAuth', 'getRequest', {
    params: { id },
    reactivityKeys: [cliAuthRequestKey(id)],
  }).pipe(Atom.refreshOnWindowFocus),
);

const evictApprovedRepoCache = (repoFullName: string | undefined): void => {
  removeCachedReposList();
  if (repoFullName === undefined) {
    clearCachedRepoDetails();
    return;
  }
  const [owner, repo] = repoFullName.split('/');
  if (owner !== undefined && repo !== undefined && owner !== '' && repo !== '') {
    removeCachedRepoDetail({ owner, repo });
    return;
  }
  clearCachedRepoDetails();
};

/**
 * Approves or rejects the upload. Refused, the request is read again before this ends, so the page
 * shows where it really stands.
 */
export const decideCliAuthAtom = Atom.family((id: AgentAuthRequestId) =>
  ApiClient.runtime.fn(
    (decision: CliAuthDecision, get) =>
      ApiClient.use(({ cliAuth }) =>
        decision === 'approve'
          ? cliAuth.approveRequest({ params: { id } })
          : cliAuth.rejectRequest({ params: { id } }),
      ).pipe(
        faultsAsDefects,
        Effect.tap(() => {
          if (decision !== 'approve') return Effect.void;
          const current = Option.getOrUndefined(AsyncResult.value(get(cliAuthRequestAtom(id))));
          return Effect.sync(() => evictApprovedRepoCache(current?.repoFullName));
        }),
        Effect.tapCause(cause =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Reactivity.invalidate([cliAuthRequestKey(id)]).pipe(
                Effect.andThen(get.result(cliAuthRequestAtom(id), { suspendOnWaiting: true })),
                Effect.tap(refreshed =>
                  refreshed.status === 'approved'
                    ? Effect.sync(() => evictApprovedRepoCache(refreshed.repoFullName))
                    : Effect.void,
                ),
                Effect.ignoreCause,
              ),
        ),
      ),
    { reactivityKeys: [REPOS] },
  ),
);
