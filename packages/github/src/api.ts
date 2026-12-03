import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as Option from 'effect/Option';
import type * as Redacted from 'effect/Redacted';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';

export const GITHUB_API_URL = 'https://api.github.com';
export const GITHUB_WEB_URL = 'https://github.com';
export const GITHUB_API_VERSION = '2026-03-10';
export const USER_AGENT = 'codetinder';

/** The budget for one attempt of one call, headers and body. */
export const REQUEST_TIMEOUT = '10 seconds';

/** GitHub didn't answer, asked us to slow down, or failed: the call may or may not have landed. */
export class GitHubUnavailableError extends Schema.TaggedError<GitHubUnavailableError>()(
  'GitHubUnavailableError',
  { message: Schema.String },
) {}

/** GitHub no longer accepts the token (or app JWT) the call was made with. */
export class GitHubTokenRejectedError extends Schema.TaggedError<GitHubTokenRejectedError>()(
  'GitHubTokenRejectedError',
  { message: Schema.String },
) {}

/** GitHub refused the call: it did nothing. */
export class GitHubRefusedError extends Schema.TaggedError<GitHubRefusedError>()(
  'GitHubRefusedError',
  { status: Schema.Int, message: Schema.String },
) {}

export type GitHubError = GitHubUnavailableError | GitHubTokenRejectedError | GitHubRefusedError;

const ErrorBodySchema = Schema.Struct({ message: Schema.String });

const isRateLimited = ({ status, headers }: HttpClientResponse.HttpClientResponse) =>
  status === 429 ||
  (status === 403 &&
    (headers['retry-after'] !== undefined || headers['x-ratelimit-remaining'] === '0'));

const failureOf = Effect.fnUntraced(function* (
  call: string,
  response: HttpClientResponse.HttpClientResponse,
) {
  const reason = yield* HttpClientResponse.schemaBodyJson(ErrorBodySchema)(response).pipe(
    Effect.map(body => body.message),
    Effect.orElseSucceed(() => 'no reason given'),
  );
  const message = `${call} answered ${response.status}: ${reason}`;
  if (response.status === 401) return yield* new GitHubTokenRejectedError({ message });
  if (response.status >= 500 || response.status === 408 || isRateLimited(response)) {
    return yield* new GitHubUnavailableError({ message });
  }
  return yield* new GitHubRefusedError({ status: response.status, message });
});

/**
 * Sends `request` once, as CodeTinder, and reads its 2xx answer with `read`. The error names the
 * path only: a query string can carry a secret.
 */
export const sendOnce = <A, E extends { readonly _tag: string }>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
): Effect.Effect<A, GitHubError> => {
  const call = `${request.method} ${request.url.split('?')[0]}`;
  return client.execute(HttpClientRequest.setHeader(request, 'user-agent', USER_AGENT)).pipe(
    Effect.catchTag(
      'HttpClientError',
      ({ reason }) =>
        new GitHubUnavailableError({ message: `${call} got no answer (${reason._tag})` }),
    ),
    Effect.flatMap(response =>
      response.status >= 200 && response.status < 300
        ? Effect.mapError(
            read(response),
            ({ _tag }) =>
              new GitHubUnavailableError({
                message: `${call} answered something unreadable (${_tag})`,
              }),
          )
        : failureOf(call, response),
    ),
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new GitHubUnavailableError({ message: `${call} took over ${REQUEST_TIMEOUT}` }),
        ),
    }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
};

/** Calls to GitHub's REST and GraphQL APIs. Only a GET is sent again when GitHub falters. */
export const makeGitHubApi = (client: HttpClient.HttpClient) => {
  const send = <A, E extends { readonly _tag: string }>(
    token: Redacted.Redacted<string>,
    request: HttpClientRequest.HttpClientRequest,
    read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
  ) => {
    const attempt = sendOnce(
      client,
      request.pipe(
        HttpClientRequest.prependUrl(GITHUB_API_URL),
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.accept('application/vnd.github+json'),
        HttpClientRequest.setHeader('x-github-api-version', GITHUB_API_VERSION),
      ),
      read,
    );
    if (request.method !== 'GET') return attempt;
    return Effect.retry(attempt, {
      times: 2,
      while: error => error._tag === 'GitHubUnavailableError',
      schedule: Schedule.exponential('200 millis'),
    });
  };

  const json = <S extends Schema.ConstraintDecoder<unknown>>(
    token: Redacted.Redacted<string>,
    request: HttpClientRequest.HttpClientRequest,
    schema: S,
  ) => send(token, request, HttpClientResponse.schemaBodyJson(schema));

  return {
    send,
    json,
    noContent: (token: Redacted.Redacted<string>, request: HttpClientRequest.HttpClientRequest) =>
      send(token, request, () => Effect.void),
    /** Every page of a list, 100 items at a time, until a page isn't full. */
    pages: <S extends Schema.ConstraintDecoder<unknown>, Item>(
      token: Redacted.Redacted<string>,
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
      itemsOf: (page: S['Type']) => readonly Item[],
    ): Effect.Effect<readonly Item[], GitHubError> =>
      Stream.paginate(1, page =>
        json(
          token,
          HttpClientRequest.setUrlParams(request, { per_page: PAGE_SIZE, page }),
          schema,
        ).pipe(
          Effect.map(answer => {
            const items = itemsOf(answer);
            return [
              items,
              items.length < PAGE_SIZE ? Option.none<number>() : Option.some(page + 1),
            ] as const;
          }),
        ),
      ).pipe(Stream.runCollect),
  };
};

const PAGE_SIZE = 100;

export type GitHubApi = ReturnType<typeof makeGitHubApi>;

/** A 404 as `none`: to GitHub, what a token can't see doesn't exist. */
export const missingAsNone = <A, R>(
  call: Effect.Effect<A, GitHubError, R>,
): Effect.Effect<Option.Option<A>, GitHubError, R> =>
  call.pipe(
    Effect.asSome,
    Effect.catchTag('GitHubRefusedError', error =>
      error.status === 404 ? Effect.succeedNone : Effect.fail(error),
    ),
  );

/** A repository, and the token to reach it with. */
export type RepoAccess = {
  readonly token: Redacted.Redacted<string>;
  readonly owner: string;
  readonly repo: string;
};

export const repoPath = ({ owner, repo }: Pick<RepoAccess, 'owner' | 'repo'>) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const encodeSegments = (path: string) => path.split('/').map(encodeURIComponent).join('/');
