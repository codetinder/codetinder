// `/api/waitlist` takes a POST (`../api/waitlist.ts`); every other method is told so.
import { errorResponse } from '@internal/effect-worker';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';

const methodNotAllowed = HttpServerResponse.setHeader(
  errorResponse(405, { code: 'MethodNotAllowed', message: 'Send the signup as a POST.' }),
  'allow',
  'POST',
);

export const WaitlistMethodRoutes = HttpRouter.addAll(
  (['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const).map(method =>
    HttpRouter.route(method, '/api/waitlist', methodNotAllowed),
  ),
);
