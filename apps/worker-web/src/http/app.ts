// The Worker answers the APIs, the sign-in and the app's pages; the site is static assets beside it, on
// the same origin, so nothing here needs CORS.
import { GitHubApi } from '@codetinder/api/github';
import { WaitlistApi } from '@codetinder/api/waitlist';
import { ErrorContract } from '@internal/effect-worker';
import * as HttpServer from 'effect/http/HttpServer';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import * as Layer from 'effect/Layer';
import { AuthHandlers } from './api/auth';
import { CiHandlers } from './api/ci';
import { CliAuthHandlers } from './api/cli-auth';
import { ReposHandlers } from './api/repos';
import { RoundsHandlers } from './api/rounds';
import { WaitlistHandlers } from './api/waitlist';
import { GuardsLive } from './guards';
import { RequestPolicy } from './request-policy';
import { AppShellRoutes } from './routes/app-shell';
import { RoundQrRoute } from './routes/round-qr';
import { SignInRoutes } from './routes/sign-in';
import { WaitlistMethodRoutes } from './routes/waitlist-methods';
import { WaitlistGuardsLive } from './waitlist-guards';

const ApiRoutes = HttpApiBuilder.layer(GitHubApi).pipe(
  Layer.provide(
    Layer.mergeAll(AuthHandlers, ReposHandlers, RoundsHandlers, CliAuthHandlers, CiHandlers).pipe(
      Layer.provideMerge(GuardsLive),
    ),
  ),
);

const WaitlistRoutes = HttpApiBuilder.layer(WaitlistApi).pipe(
  Layer.provide(WaitlistHandlers.pipe(Layer.provideMerge(WaitlistGuardsLive))),
);

export const HttpApp = Layer.mergeAll(
  ApiRoutes,
  WaitlistRoutes,
  WaitlistMethodRoutes,
  SignInRoutes,
  RoundQrRoute,
  AppShellRoutes,
).pipe(
  Layer.provide(RequestPolicy),
  Layer.provide(ErrorContract),
  Layer.provide(HttpServer.layerServices),
);
