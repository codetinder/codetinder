import { RoundIdSchema } from '@codetinder/api';
import { encodeQrPng } from '@codetinder/github';
import { CODE_HEART_VIEWBOX, codeHeartSvgContent } from '@codetinder/ui';
import { generateQrSvg, type QrCenterMark } from '@internal/qr';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { OriginConfig, roundUrl } from '../../platform/config';

const QR_INK_FILL = '#141b30';
const QR_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const CODE_HEART_QR_MARK: QrCenterMark = {
  kind: 'svg',
  viewBox: CODE_HEART_VIEWBOX,
  content: codeHeartSvgContent(),
};

/**
 * `GET /rounds/<id>/qr.svg` (branded SVG with CodeHeart cutout) and `GET /rounds/<id>/qr.png`
 * (kept for already-posted PR comments): a QR code of the round's URL so a developer can swipe on
 * their phone. Public and unchecked: it says only what the URL itself does.
 */
export const RoundQrRoute = Layer.unwrap(
  Effect.gen(function* () {
    const origin = yield* OriginConfig;
    const decodeRoundId = Schema.decodeUnknownOption(RoundIdSchema);

    const serveQr = (respond: (url: string) => HttpServerResponse.HttpServerResponse) =>
      Effect.gen(function* () {
        const { id } = yield* HttpRouter.params;
        const roundId = decodeRoundId(id);
        if (Option.isNone(roundId)) return HttpServerResponse.empty({ status: 404 });
        return respond(roundUrl(origin, roundId.value));
      });

    return Layer.mergeAll(
      HttpRouter.add(
        'GET',
        '/rounds/:id/qr.svg',
        serveQr(url =>
          HttpServerResponse.text(
            generateQrSvg(url, {
              ink: QR_INK_FILL,
              quietZone: true,
              tile: true,
              mark: CODE_HEART_QR_MARK,
            }),
            {
              contentType: 'image/svg+xml; charset=utf-8',
              // A round's URL never changes, so neither does its code.
              headers: {
                'cache-control': QR_CACHE_CONTROL,
                'x-content-type-options': 'nosniff',
              },
            },
          ),
        ),
      ),
      HttpRouter.add(
        'GET',
        '/rounds/:id/qr.png',
        serveQr(url =>
          HttpServerResponse.uint8Array(encodeQrPng(url), {
            contentType: 'image/png',
            headers: {
              'cache-control': QR_CACHE_CONTROL,
              'x-content-type-options': 'nosniff',
            },
          }),
        ),
      ),
    );
  }),
);
