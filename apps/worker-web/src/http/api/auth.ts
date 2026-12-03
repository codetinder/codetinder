/** `/api/auth` (`Sessions`). */
import {
  CurrentSessionUser,
  GitHubApi,
  SESSION_COOKIE_NAME,
  UnauthorizedError,
} from '@codetinder/api/github';
import { sessionMaySign } from '@internal/effect-worker';
import * as Effect from 'effect/Effect';
import * as HttpEffect from 'effect/http/HttpEffect';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import * as Redacted from 'effect/Redacted';
import { AppInstallUrlConfig, OriginConfig } from '../../platform/config';
import { Sessions } from '../../services/sessions';
import { clearSessionCookie } from '../cookies';

export const AuthHandlers = HttpApiBuilder.group(
  GitHubApi,
  'auth',
  Effect.fn(function* (handlers) {
    const sessions = yield* Sessions;
    const origin = yield* OriginConfig;
    const origins = new Set([origin]);
    const appInstallUrl = yield* AppInstallUrlConfig;
    return handlers.handleAll({
      me: Effect.fn(function* () {
        const { userId, username } = yield* CurrentSessionUser;
        return { userId, username, appInstallUrl };
      }),
      // Sign-out always clears the cookie and removes the local row, even if GitHub is down or the
      // session already expired, while still requiring our own Origin.
      logout: Effect.fn(function* ({ request }) {
        if (!sessionMaySign(request, origins)) {
          return yield* new UnauthorizedError({
            message: "This session only writes from CodeTinder's own pages.",
          });
        }
        const secret = request.cookies[SESSION_COOKIE_NAME];
        if (secret !== undefined && secret !== '') {
          yield* sessions.end(Redacted.make(secret));
        }
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(clearSessionCookie(origin)(response)),
        );
      }),
    });
  }),
);
