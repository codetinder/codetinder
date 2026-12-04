import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import { SiteAssets } from '../../platform/site-assets';

/**
 * The swiping app's pages, all one HTML file: its client router draws the page. The headers are
 * _headers' own, which Cloudflare puts only on what it serves itself, but for `/cli`'s referrer policy.
 */
export const AppShellRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const { appShell } = yield* SiteAssets;
    const servePage = (referrerPolicy: 'no-referrer' | 'strict-origin-when-cross-origin') =>
      appShell.pipe(
        Effect.map(html =>
          HttpServerResponse.text(html, {
            contentType: 'text/html; charset=utf-8',
            headers: {
              // So a deploy shows at once.
              'cache-control': 'no-cache',
              'content-security-policy':
                "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
              'x-content-type-options': 'nosniff',
              'referrer-policy': referrerPolicy,
            },
          }),
        ),
      );
    // `/projects/*` is `/projects` too.
    return Layer.mergeAll(
      HttpRouter.add('GET', '/projects/*', servePage('strict-origin-when-cross-origin')),
      HttpRouter.add('GET', '/rounds/*', servePage('strict-origin-when-cross-origin')),
      // Its URL names a pending credential upload, which no other request needs to carry.
      HttpRouter.add('GET', '/cli/*', servePage('no-referrer')),
    );
  }),
);
