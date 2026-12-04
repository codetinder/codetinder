// What holds for every request to /api and /auth, whichever route answers it.
import { errorResponse } from '@internal/effect-worker';
import * as Effect from 'effect/Effect';
import * as HttpEffect from 'effect/http/HttpEffect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import type * as Types from 'effect/Types';
import { ApiLimit, clientKey } from '../platform/api-limit';

const KIB = 1024;
const MIB = 1024 * KIB;

/** A round is at most 900 KB, with its envelope well inside a mebibyte. */
const DEFAULT_MAX_BODY_BYTES = MIB;
const MAX_BODY_BYTES: Readonly<Record<string, number>> = {
  // Every file a learn run changed, whole.
  '/api/ci/learn/propose': 4 * MIB,
  // An encrypted credential is at most 90,000 characters.
  '/api/cli/agent-auth/requests': 128 * KIB,
  '/api/ci/agent-auth': 128 * KIB,
};

const CONTENT_LENGTH = /^\d+$/u;

const hasBody = ({ source }: HttpServerRequest.HttpServerRequest) =>
  source instanceof Request && source.body !== null;

/** Mirrors Effect router matching: decode valid percent-escapes, collapse slashes, and lowercase. */
const normalizeRequestPath = (rawPath: string): string => {
  let decoded = rawPath;
  try {
    decoded = decodeURI(rawPath);
  } catch {
    // Malformed escapes never match a valid route; keep the raw path for prefix checks.
  }
  return decoded.replace(/\/{2,}/gu, '/').toLowerCase();
};

const maxBodyBytesFor = (path: string): number => {
  const normalizedPath = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return MAX_BODY_BYTES[normalizedPath] ?? DEFAULT_MAX_BODY_BYTES;
};

/**
 * Cloudflare's runtime refuses a body longer than its Content-Length, so the header can be believed.
 * A body sent without one (chunked) is refused: no client of ours sends one that way.
 */
const isTooLarge = (request: HttpServerRequest.HttpServerRequest, path: string) => {
  const contentLength = request.headers['content-length'];
  if (contentLength === undefined) return hasBody(request);
  return !CONTENT_LENGTH.test(contentLength) || Number(contentLength) > maxBodyBytesFor(path);
};

/**
 * Nothing under /api or /auth is cached; each client address gets its allowance of requests; and a
 * body over its route's size is refused unread.
 */
export const RequestPolicy = HttpRouter.middleware(
  Effect.gen(function* () {
    const limit = yield* ApiLimit;
    // Annotated: a generic `Effect.fn` takes no parameter type from the middleware's signature.
    return Effect.fn(function* (
      httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
    ) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = normalizeRequestPath(request.url.split('?')[0] ?? '');
      if (!path.startsWith('/api/') && !path.startsWith('/auth/')) return yield* httpEffect;

      yield* HttpEffect.appendPreResponseHandler((_request, response) =>
        Effect.succeed(HttpServerResponse.setHeader(response, 'cache-control', 'no-store')),
      );
      if (!(yield* limit.allows(clientKey(request.headers['cf-connecting-ip'])))) {
        return errorResponse(429, {
          code: 'RateLimitedError',
          message: 'Too many requests from this connection. Wait a minute and try again.',
        });
      }
      if (isTooLarge(request, path)) {
        return errorResponse(413, {
          code: 'PayloadTooLargeError',
          message: `The body must be at most ${maxBodyBytesFor(path)} bytes and sent with a Content-Length.`,
        });
      }
      return yield* httpEffect;
    });
  }),
  { global: true },
);
