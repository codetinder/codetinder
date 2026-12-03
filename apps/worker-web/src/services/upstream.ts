// GitHub's failures as the API's errors, logged on the way.
import { UnauthorizedError, UpstreamError } from '@codetinder/api/github';
import {
  type GitHubError,
  GitHubRefusedError,
  GitHubTokenRejectedError,
  GitHubUnavailableError,
} from '@codetinder/github';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';

const isGitHubError = <E>(error: E): error is Extract<E, GitHubError> =>
  error instanceof GitHubUnavailableError ||
  error instanceof GitHubRefusedError ||
  error instanceof GitHubTokenRejectedError;

const logGitHubError = (error: GitHubError) =>
  Effect.logWarning('GitHub call failed', Cause.fail(error));

const upstreamError = ({ message }: GitHubError) =>
  new UpstreamError({ message: `GitHub didn't do its part: ${message}. Try again shortly.` });

/** For a call made as the app. Any error that isn't GitHub's passes through. */
export const asAppCall = <A, E, R>(
  call: Effect.Effect<A, E, R>,
): Effect.Effect<A, Exclude<E, GitHubError> | UpstreamError, R> =>
  call.pipe(
    Effect.tapError(error => (isGitHubError(error) ? logGitHubError(error) : Effect.void)),
    Effect.mapError(error =>
      // TypeScript doesn't narrow a generic `E` by what it isn't.
      isGitHubError(error) ? upstreamError(error) : (error as Exclude<E, GitHubError>),
    ),
  );

/** For a call made as the signed-in user, whose token GitHub may have stopped accepting. */
export const asUserCall = <A, R>(call: Effect.Effect<A, GitHubError, R>) =>
  call.pipe(
    Effect.tapError(logGitHubError),
    Effect.mapError(error =>
      error._tag === 'GitHubTokenRejectedError'
        ? new UnauthorizedError({
            message: 'GitHub no longer accepts this sign-in. Sign in again.',
          })
        : upstreamError(error),
    ),
  );
