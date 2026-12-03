import {
  type BadRequestError,
  type ConflictError,
  type ForbiddenError,
  GitHubApi,
  GitHubOidcAuth,
  type NotFoundError,
  type UnauthorizedError,
  type UpstreamError,
} from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientError from 'effect/http/HttpClientError';
import * as HttpApiMiddleware from 'effect/http-api/HttpApiMiddleware';
import * as Layer from 'effect/Layer';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomHttpApi from 'effect/reactivity/AtomHttpApi';
import * as Schema from 'effect/Schema';

// No request carries the b3 / traceparent headers HttpClient adds by default. A runtime reads its
// global layers when it first builds, so this runs before any atom can mount.
Atom.runtime.addGlobalLayer(Layer.succeed(HttpClient.TracerPropagationEnabled, false));

/** The API's CI endpoints sign in with a GitHub Actions token, which no browser has. */
const noCiAuth = HttpApiMiddleware.layerClient(GitHubOidcAuth, () =>
  Effect.die(new Error('The app called an endpoint only GitHub Actions can')),
);

/** The Worker's API on this origin, as the visitor: its session cookie goes with every call. */
export class ApiClient extends AtomHttpApi.Service<ApiClient>()('@codetinder/web/ApiClient', {
  api: GitHubApi,
  httpClient: Layer.merge(
    noCiAuth,
    Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: 'include' })),
    ),
  ),
  baseUrl: window.location.origin,
}) {}

/** What the API's browser endpoints fail with. */
export type ApiError =
  | BadRequestError
  | ConflictError
  | ForbiddenError
  | NotFoundError
  | UnauthorizedError
  | UpstreamError;

/**
 * A lost connection or a response that fails its schema is a fault, so it dies, as a query's does.
 * A write then fails only with the errors the API declares.
 */
export const faultsAsDefects = <A, E, R>(
  effect: Effect.Effect<A, E | HttpClientError.HttpClientError | Schema.SchemaError, R>,
): Effect.Effect<A, E, R> =>
  Effect.catchIf(
    effect,
    (error): error is HttpClientError.HttpClientError | Schema.SchemaError =>
      HttpClientError.isHttpClientError(error) || Schema.isSchemaError(error),
    Effect.die,
  );
