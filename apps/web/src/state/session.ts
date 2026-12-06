import { faultsAsDefects } from '@internal/effect-api';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Atom from 'effect/reactivity/Atom';
import { siteUrl } from '../config';
import { ApiClient } from './client';
import { clearRepoCache, reconcileCacheUser } from './repoCache';
import { toastManager } from './toasts';

const DEFAULT_RETURN_PATH = '/projects';

/** Whether `path` stays on this origin: a browser reads `//host` and `/\host` as another one. */
const isOwnPath = (path: string) => /^\/(?![/\\])/u.test(path);

/** The Worker's sign-in, which comes back to `returnTo` once GitHub has answered. */
export const signInUrl = (returnTo: string): string =>
  `/auth/github/start?returnTo=${encodeURIComponent(isOwnPath(returnTo) ? returnTo : DEFAULT_RETURN_PATH)}`;

/** Leaves for GitHub's sign-in, a full page load, so nothing of an ended session stays in memory. */
export const startSignIn = (returnTo: string): void => {
  clearRepoCache();
  window.location.assign(signInUrl(returnTo));
};

/** Signs out, then leaves for the landing page as a full page load, so every read goes with it. */
export const logoutAtom = ApiClient.runtime.fn<void>()(() =>
  ApiClient.use(client => client.auth.logout()).pipe(
    faultsAsDefects,
    // A session that already ended is signed out.
    Effect.catchTag('UnauthorizedError', () => Effect.void),
    Effect.andThen(
      Effect.sync(() => {
        clearRepoCache();
        window.location.assign(siteUrl('/'));
      }),
    ),
    Effect.tapCause(cause =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() =>
            toastManager.add({
              type: 'error',
              title: "Couldn't sign you out",
              description: "CodeTinder didn't answer this time. Try again.",
              timeout: 0,
              priority: 'high',
            }),
          ),
    ),
  ),
);

/** The signed-in visitor, and where they give the GitHub App its access. */
export const meAtom = ApiClient.runtime
  .atom(
    ApiClient.use(client => client.auth.me()).pipe(
      faultsAsDefects,
      Effect.tap(({ userId }) => Effect.sync(() => reconcileCacheUser(userId))),
    ),
  )
  .pipe(Atom.refreshOnWindowFocus, Atom.keepAlive);
