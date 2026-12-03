// The Worker answers the API, the sign-in and the app's pages; the site is static assets beside it, on
// the same origin, so nothing here needs CORS.
import { GitHubApi } from '@codetinder/api/github';
import { ErrorContract } from '@internal/effect-worker';
import * as HttpServer from 'effect/http/HttpServer';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import * as Layer from 'effect/Layer';
import { AuthHandlers } from './api/auth';
import { CiHandlers } from './api/ci';
import { ReposHandlers } from './api/repos';
import { RoundsHandlers } from './api/rounds';
import { GuardsLive } from './guards';
import { RequestPolicy } from './request-policy';
import { AppShellRoutes } from './routes/app-shell';
import { RoundQrRoute } from './routes/round-qr';
import { SignInRoutes } from './routes/sign-in';

const ApiRoutes = HttpApiBuilder.layer(GitHubApi).pipe(
  Layer.provide(
    Layer.mergeAll(AuthHandlers, ReposHandlers, RoundsHandlers, CiHandlers).pipe(
      Layer.provideMerge(GuardsLive),
    ),
  ),
);

export const HttpApp = Layer.mergeAll(ApiRoutes, SignInRoutes, RoundQrRoute, AppShellRoutes).pipe(
  Layer.provide(RequestPolicy),
  Layer.provide(ErrorContract),
  Layer.provide(HttpServer.layerServices),
);
