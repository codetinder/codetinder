import { GitHubApi, GitHubOidcAuth } from '@codetinder/api/github';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as HttpApiClient from 'effect/http-api/HttpApiClient';
import * as HttpApiMiddleware from 'effect/http-api/HttpApiMiddleware';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { userError } from './user-error';

/** Where rounds live; `CODETINDER_URL` overrides it. */
export const CODETINDER_URL = 'https://codetinder.dev';

export const readOrigin = Config.URL('CODETINDER_URL').pipe(
  Config.withDefault(new URL(CODETINDER_URL)),
  Effect.map(({ origin }) => origin),
  Effect.catchTag('ConfigError', () => userError('CODETINDER_URL is not a URL.')),
);

const OidcTokenSchema = Schema.Struct({ value: Schema.RedactedFromValue(Schema.NonEmptyString) });

/**
 * Mints the job's OIDC token for `audience`. GitHub's token is short-lived and a run takes longer
 * than one lasts, so each request mints its own.
 */
const makeMintToken = Effect.fn('workerClient.makeMintToken')(function* (audience: string) {
  const override = yield* Config.option(Config.Redacted('CODETINDER_OIDC_TOKEN'));
  if (Option.isSome(override)) return { mintToken: Effect.succeed(override.value) };

  const requestUrl = yield* Config.option(Config.URL('ACTIONS_ID_TOKEN_REQUEST_URL'));
  const requestToken = yield* Config.option(Config.Redacted('ACTIONS_ID_TOKEN_REQUEST_TOKEN'));
  if (Option.isNone(requestUrl) || Option.isNone(requestToken)) {
    return yield* userError(
      'GitHub gave this job no OIDC token. Run this in GitHub Actions, in a job with `permissions: id-token: write`.',
    );
  }
  // GitHub's URL already has a query string, so the audience joins it.
  const url = new URL(requestUrl.value);
  url.searchParams.set('audience', audience);
  const client = yield* HttpClient.HttpClient;
  const mintToken = client
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(requestToken.value)))
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OidcTokenSchema)),
      Effect.map(({ value }) => value),
      Effect.catchTag('SchemaError', Effect.die),
    );
  return { mintToken };
});

const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

const retryPolicy = { schedule: Schedule.exponential('500 millis'), times: 2 };

/** codetinder.dev's CI endpoints, each request signed with a fresh OIDC token of the job. */
export class WorkerClient extends Context.Service<
  WorkerClient,
  HttpApiClient.ForApi<typeof GitHubApi>
>()('@codetinder/cli/WorkerClient') {
  static readonly layer = Layer.effect(
    WorkerClient,
    Effect.gen(function* () {
      const origin = yield* readOrigin;
      const { mintToken } = yield* makeMintToken(origin).pipe(
        Effect.catchTag('ConfigError', () =>
          userError("The job's OIDC variables (ACTIONS_ID_TOKEN_REQUEST_*) are malformed."),
        ),
      );
      return yield* HttpApiClient.make(GitHubApi, { baseUrl: origin }).pipe(
        Effect.provide(
          HttpApiMiddleware.layerClient(GitHubOidcAuth, ({ next, request }) =>
            // The endpoints are safe to repeat: a run id or an ask id names the caller.
            mintToken.pipe(
              Effect.flatMap(token => next(HttpClientRequest.bearerToken(request, token))),
              Effect.retry(retryPolicy),
              Effect.repeat({
                ...retryPolicy,
                while: ({ status }) => UNAVAILABLE_STATUSES.has(status),
              }),
            ),
          ),
        ),
      );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
