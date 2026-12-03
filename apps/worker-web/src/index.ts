import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as Layer from 'effect/Layer';
import { HttpApp } from './http/app';
import { WorkerLive } from './runtime';
import { Sessions } from './services/sessions';

// Built once per isolate, at module load: `toWebHandler` builds the app layer (and the services
// under it) right away, so no layer may do I/O while it builds.
const { handler } = HttpRouter.toWebHandler(HttpApp.pipe(Layer.provideMerge(WorkerLive)), {
  disableLogger: true,
});

export default {
  // Not `fetch: handler`: the handler's 2nd parameter is an Effect `Context`, not the Workers
  // `env`. Only the API, the sign-in and the app's pages reach this Worker (wrangler.jsonc); the rest
  // is static assets.
  fetch: request => handler(request),
  scheduled: (_controller, _env, ctx) => {
    ctx.waitUntil(
      Effect.runPromise(
        Effect.flatMap(Sessions, sessions => sessions.pruneExpired()).pipe(
          Effect.provide(WorkerLive),
        ),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
