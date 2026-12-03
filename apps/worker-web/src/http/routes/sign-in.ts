// Signing in with GitHub and out: pages a browser navigates to, so raw routes and not the API's.
import { SESSION_COOKIE_NAME } from '@codetinder/api/github';
import {
  deriveCodeChallenge,
  GitHubOAuth,
  generateCodeVerifier,
  generateState,
} from '@codetinder/github';
import { errorResponse, sessionMaySign } from '@internal/effect-worker';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { OriginConfig } from '../../platform/config';
import { Sessions } from '../../services/sessions';
import {
  clearSessionCookie,
  clearSignInCookie,
  SIGN_IN_COOKIE_NAME,
  setSessionCookie,
  setSignInCookie,
} from '../cookies';

const DEFAULT_RETURN_TO = '/projects';

/** What the visitor's own browser keeps while they are at GitHub. */
const PendingSignInSchema = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(
      Schema.Struct({
        state: Schema.NonEmptyString,
        codeVerifier: Schema.NonEmptyString,
        returnTo: Schema.String,
      }),
    ),
  ),
);

const StartQuerySchema = Schema.Struct({ returnTo: Schema.optionalKey(Schema.String) });
const CallbackQuerySchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
});

/**
 * `returnTo` if it is a path of ours, else the projects page. It is read as a browser reads it, since
 * `//host`, `///host`, `/\host` and a tab between the slashes can all leave the site.
 */
export const safeReturnTo = (returnTo: string | undefined, origin: string): string => {
  if (returnTo === undefined || !returnTo.startsWith('/')) return DEFAULT_RETURN_TO;
  const target = URL.parse(returnTo, origin);
  if (target === null || target.origin !== origin || target.pathname.startsWith('//')) {
    return DEFAULT_RETURN_TO;
  }
  return `${target.pathname}${target.search}${target.hash}`;
};

/** `explanation` is our own HTML, never the request's. */
const signInFailed = (origin: string, status: number, explanation: string) =>
  HttpServerResponse.text(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in didn't finish · CodeTinder</title><style>body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:#fff1f5;color:#2c1420;font:16px/1.55 system-ui,-apple-system,sans-serif}main{max-width:28rem;background:#fff;padding:32px;border-radius:20px;box-shadow:0 16px 40px -24px rgba(105,22,55,.28)}h1{margin:0 0 12px;font-size:1.5rem;line-height:1.2;color:#5a1632}p{margin:0 0 24px;color:#5c3d4a}a.btn{display:inline-flex;align-items:center;padding:12px 22px;border-radius:999px;background:#d62849;color:#fff;font-weight:700;text-decoration:none}a.btn:hover{background:#b91d3b}a.home{margin-left:16px;color:#5a1632;font-weight:600;text-decoration:none}</style></head><body><main><h1>Sign-in didn't finish</h1><p>${explanation}</p><a class="btn" href="/auth/github/start">Sign in with GitHub</a><a class="home" href="/">Back home</a></main></body></html>`,
    { status, contentType: 'text/html; charset=utf-8' },
  ).pipe(clearSignInCookie(origin));

export const SignInRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const oauth = yield* GitHubOAuth;
    const sessions = yield* Sessions;
    const origin = yield* OriginConfig;
    const redirectUri = `${origin}/auth/github/callback`;

    const start = HttpRouter.add(
      'GET',
      '/auth/github/start',
      Effect.gen(function* () {
        const query = yield* HttpServerRequest.schemaSearchParams(StartQuerySchema).pipe(
          Effect.orElseSucceed(() => ({ returnTo: undefined })),
        );
        const state = generateState();
        const codeVerifier = generateCodeVerifier();
        const codeChallenge = yield* deriveCodeChallenge(codeVerifier);
        const pending = yield* Schema.encodeEffect(PendingSignInSchema)({
          state,
          codeVerifier,
          returnTo: safeReturnTo(query.returnTo, origin),
        }).pipe(Effect.orDie);
        return HttpServerResponse.redirect(
          oauth.authorizeUrl({ redirectUri, state, codeChallenge }),
        ).pipe(setSignInCookie(origin, pending));
      }),
    );

    const callback = HttpRouter.add(
      'GET',
      '/auth/github/callback',
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const { code, state } = yield* HttpServerRequest.schemaSearchParams(
          CallbackQuerySchema,
        ).pipe(Effect.orElseSucceed(() => ({ code: undefined, state: undefined })));
        // Installing the app can send people here too, with a code nobody's browser asked for.
        if (code !== undefined && state === undefined) {
          return HttpServerResponse.redirect('/auth/github/start');
        }
        const pending = Schema.decodeUnknownOption(PendingSignInSchema)(
          request.cookies[SIGN_IN_COOKIE_NAME],
        );
        if (code === undefined || Option.isNone(pending) || pending.value.state !== state) {
          return signInFailed(
            origin,
            400,
            'This sign-in was cancelled, took too long, or was started in another browser.',
          );
        }

        const { codeVerifier, returnTo } = pending.value;
        const signedIn = yield* Effect.gen(function* () {
          const tokens = yield* oauth.exchangeCode({ code, codeVerifier, redirectUri });
          const user = yield* oauth.fetchUser(tokens.accessToken);
          return yield* sessions.create({ user, tokens });
        }).pipe(Effect.result);
        if (Result.isFailure(signedIn)) {
          yield* Effect.logWarning('sign-in failed', Cause.fail(signedIn.failure));
          return signedIn.failure._tag === 'OAuthGrantRefusedError'
            ? signInFailed(
                origin,
                400,
                'This sign-in expired or was already used. Nothing changed.',
              )
            : signInFailed(origin, 502, "GitHub isn't answering right now.");
        }
        const previousSecret = request.cookies[SESSION_COOKIE_NAME];
        if (previousSecret !== undefined && previousSecret !== '') {
          yield* sessions.end(Redacted.make(previousSecret));
        }
        return HttpServerResponse.redirect(new URL(returnTo, origin).href).pipe(
          clearSignInCookie(origin),
          setSessionCookie(origin, signedIn.success),
        );
      }),
    );

    const signOut = HttpRouter.add(
      'POST',
      '/auth/logout',
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!sessionMaySign(request, new Set([origin]))) {
          return errorResponse(403, {
            code: 'ForbiddenError',
            message: "Only CodeTinder's own pages can sign you out.",
          });
        }
        const secret = request.cookies[SESSION_COOKIE_NAME];
        if (secret !== undefined) yield* sessions.end(Redacted.make(secret));
        return HttpServerResponse.redirect('/', { status: 303 }).pipe(clearSessionCookie(origin));
      }),
    );

    return Layer.mergeAll(start, callback, signOut);
  }),
);
