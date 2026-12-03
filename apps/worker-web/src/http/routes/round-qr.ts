import { RoundIdSchema } from '@codetinder/api';
import { encodeQrPng } from '@codetinder/github';
import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { OriginConfig, roundUrl } from '../../platform/config';

/**
 * `GET /rounds/<id>/qr.png`: a QR code of the round's URL, for the pull request's comment, so a
 * developer can swipe on their phone. Public and unchecked: it says only what the URL itself does.
 */
export const RoundQrRoute = Layer.unwrap(
  Effect.gen(function* () {
    const origin = yield* OriginConfig;
    return HttpRouter.add(
      'GET',
      '/rounds/:id/qr.png',
      Effect.gen(function* () {
        const { id } = yield* HttpRouter.params;
        const roundId = Schema.decodeUnknownOption(RoundIdSchema)(id);
        if (Option.isNone(roundId)) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.uint8Array(encodeQrPng(roundUrl(origin, roundId.value)), {
          contentType: 'image/png',
          // A round's URL never changes, so neither does its code.
          headers: { 'cache-control': 'public, max-age=31536000, immutable' },
        });
      }),
    );
  }),
);
