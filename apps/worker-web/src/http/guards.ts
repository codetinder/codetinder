// Declared with the API (`@codetinder/api/github`) so a client types their errors; implemented here.
import {
  BadRequestError,
  CurrentOidcRun,
  CurrentSessionUser,
  ForbiddenError,
  GitHubOidcAuth,
  GitHubRequestValidation,
  GitHubSessionAuth,
  UnauthorizedError,
} from '@codetinder/api/github';
import { GitHubApp, GitHubOidcVerifier } from '@codetinder/github';
import { errorResponse, sessionMaySign } from '@internal/effect-worker';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpApiMiddleware from 'effect/http-api/HttpApiMiddleware';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Result from 'effect/Result';
import { OriginConfig } from '../platform/config';
import { toProjectId } from '../services/repositories';
import { Sessions } from '../services/sessions';

/** GitHub can't say who is asking. A guard may fail only as a refusal, which this isn't. */
const unverifiable = () =>
  errorResponse(502, {
    code: 'UpstreamError',
    message: "GitHub isn't answering, so this request can't be verified. Try again shortly.",
  });

const SessionAuthLive = Layer.effect(
  GitHubSessionAuth,
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const origins = new Set([yield* OriginConfig]);
    return GitHubSessionAuth.of({
      sessionCookie: Effect.fn(function* (httpEffect, { credential }) {
        if (Redacted.value(credential) === '') {
          return yield* new UnauthorizedError({ message: 'Sign in with GitHub first.' });
        }
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!sessionMaySign(request, origins)) {
          return yield* new UnauthorizedError({
            message: "This session only writes from CodeTinder's own pages.",
          });
        }
        const user = yield* sessions.authenticate(credential).pipe(
          Effect.asSome,
          Effect.catchTags({
            SessionEndedError: () =>
              new UnauthorizedError({ message: 'Your session has ended. Sign in again.' }),
            GitHubUnavailableError: error =>
              Effect.logWarning('session refresh failed', Cause.fail(error)).pipe(
                Effect.as(Option.none()),
              ),
          }),
        );
        if (Option.isNone(user)) return unverifiable();
        return yield* Effect.provideService(httpEffect, CurrentSessionUser, user.value);
      }),
    });
  }),
);

/** A run of CodeTinder's workflow, in a repository the app is installed on. */
const OidcAuthLive = Layer.effect(
  GitHubOidcAuth,
  Effect.gen(function* () {
    const verifier = yield* GitHubOidcVerifier;
    const app = yield* GitHubApp;
    return GitHubOidcAuth.of({
      bearer: Effect.fn(function* (httpEffect, { credential }) {
        const verified = yield* verifier.verify(Redacted.value(credential)).pipe(
          Effect.asSome,
          Effect.catchTags({
            OidcTokenRejectedError: ({ reason }) =>
              Effect.logInfo('OIDC token rejected').pipe(
                Effect.annotateLogs({ reason }),
                Effect.andThen(
                  new UnauthorizedError({
                    message:
                      "Send the OIDC token of a run of .github/workflows/codetinder.yml, with this site's URL as its audience.",
                  }),
                ),
              ),
            SigningKeysUnavailableError: ({ reason }) =>
              Effect.logWarning('OIDC keys unavailable').pipe(
                Effect.annotateLogs({ reason }),
                Effect.as(Option.none()),
              ),
          }),
        );
        if (Option.isNone(verified)) return unverifiable();
        const { repositoryId, owner, repo, runId, runAttempt, eventName, workflowRef, sha } =
          verified.value;
        const fullName = `${owner}/${repo}`;

        const installation = yield* Effect.result(app.getRepoInstallationById(repositoryId));
        if (Result.isFailure(installation)) {
          yield* Effect.logWarning('installation lookup failed', Cause.fail(installation.failure));
          return unverifiable();
        }
        if (Option.isNone(installation.success)) {
          return yield* new ForbiddenError({
            message: `CodeTinder's GitHub App isn't installed on ${fullName}.`,
          });
        }
        return yield* Effect.provideService(httpEffect, CurrentOidcRun, {
          projectId: toProjectId(repositoryId),
          repositoryId,
          owner,
          repo,
          fullName,
          workflowRunId: runId,
          workflowRunAttempt: runAttempt,
          eventName,
          workflowRef,
          sha,
        });
      }),
    });
  }),
);

// A request that fails its schema is a `400`; a response that fails ITS schema is our bug, so it
// stays a defect (→ 500).
const RequestValidationLive = HttpApiMiddleware.layerSchemaErrorTransform(
  GitHubRequestValidation,
  ({ kind, cause }) =>
    kind === 'Body' || kind === 'ResponseHeaders'
      ? Effect.die(cause)
      : Effect.fail(
          new BadRequestError({ message: `The request's ${kind} is invalid: ${cause.message}` }),
        ),
);

export const GuardsLive = Layer.mergeAll(SessionAuthLive, OidcAuthLive, RequestValidationLive);
