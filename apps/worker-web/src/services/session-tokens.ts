// GitHub tokens at rest: AES-256-GCM under a key derived from `SESSION_SECRET`, so the database on
// its own opens nothing.
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';

const IV_BYTES = 12;

const SessionSecretConfig = Config.schema(
  Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(32))),
  'SESSION_SECRET',
);

/** A sealed token opens only in the row and column it was sealed for. */
type Place = { readonly sessionId: string; readonly kind: 'access' | 'refresh' };

const placeBytes = ({ sessionId, kind }: Place) => new TextEncoder().encode(`${sessionId}:${kind}`);

/** The sealed token can't be opened: the secret changed, or the row was tampered with. */
export class TokenSealBrokenError extends Schema.TaggedError<TokenSealBrokenError>()(
  'TokenSealBrokenError',
  {},
) {}

export const makeTokenSeal = Effect.gen(function* () {
  const secret = yield* SessionSecretConfig;

  // Derived per use: a Worker can't share one request's pending promise with another.
  const deriveKey = async () =>
    crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(),
        info: new TextEncoder().encode('codetinder session tokens'),
      },
      await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(Redacted.value(secret)),
        'HKDF',
        false,
        ['deriveKey'],
      ),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );

  return {
    seal: (token: Redacted.Redacted<string>, place: Place) =>
      Effect.promise(async () => {
        const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
        const sealed = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: placeBytes(place) },
          await deriveKey(),
          new TextEncoder().encode(Redacted.value(token)),
        );
        return new Uint8Array([...iv, ...new Uint8Array(sealed)]).toBase64();
      }),
    open: (sealed: string, place: Place) =>
      Effect.tryPromise({
        try: async () => {
          const bytes = Uint8Array.fromBase64(sealed);
          const token = await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: bytes.subarray(0, IV_BYTES),
              additionalData: placeBytes(place),
            },
            await deriveKey(),
            bytes.subarray(IV_BYTES),
          );
          return Redacted.make(new TextDecoder().decode(token));
        },
        catch: () => new TokenSealBrokenError(),
      }),
  };
});
