import {
  AGENT_AUTH_EPOCH_BYTES,
  AGENT_AUTH_IV_BYTES,
  AGENT_AUTH_KEY_BYTES,
  AGENT_AUTH_TAG_BYTES,
  type AgentAuthPayload,
  AgentAuthPayloadSchema,
  agentAuthAad,
  formatAgentAuthKey,
  MAX_AGENT_AUTH_PLAINTEXT_BYTES,
} from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';

/** Its message never quotes the credential or the key, so it may be logged. */
export class AgentAuthCryptoError extends Schema.TaggedError<AgentAuthCryptoError>()(
  'AgentAuthCryptoError',
  {
    reason: Schema.Literals([
      'TooLarge',
      'MalformedKey',
      'DecryptFailed',
      'InvalidPayload',
      'AgentMismatch',
    ]),
    message: Schema.String,
  },
) {}

/** What a ciphertext is bound to: it opens only for the same repository, agent, key and rotation. */
type AgentAuthBinding = Parameters<typeof agentAuthAad>[0];

const PayloadJsonSchema = Schema.fromJsonString(AgentAuthPayloadSchema);

const randomBase64Url = (byteLength: number): string =>
  crypto
    .getRandomValues(new Uint8Array(byteLength))
    .toBase64({ alphabet: 'base64url', omitPadding: true });

/** A new key, and the epoch that tells the ciphertexts made with it from those of an earlier one. */
export const generateAgentAuthKey = (): {
  readonly rawKey: Redacted.Redacted<string>;
  readonly epoch: string;
  readonly keyBase64Url: string;
} => {
  const epoch = randomBase64Url(AGENT_AUTH_EPOCH_BYTES);
  const keyBase64Url = randomBase64Url(AGENT_AUTH_KEY_BYTES);
  return {
    rawKey: Redacted.make(formatAgentAuthKey({ epoch, keyBase64Url })),
    epoch,
    keyBase64Url,
  };
};

const importKey = (keyBase64Url: string, usage: 'encrypt' | 'decrypt') =>
  Effect.tryPromise({
    try: async () => {
      const keyBytes = Uint8Array.fromBase64(keyBase64Url, { alphabet: 'base64url' });
      // AES-GCM would take a 16-byte key too, as the weaker AES-128.
      if (keyBytes.length !== AGENT_AUTH_KEY_BYTES) throw new RangeError('Wrong key length');
      return await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, [usage]);
    },
    catch: () =>
      new AgentAuthCryptoError({
        reason: 'MalformedKey',
        message: `the key isn't ${AGENT_AUTH_KEY_BYTES} bytes of base64url`,
      }),
  });

const additionalData = ({ projectId, agent, epoch, generation }: AgentAuthBinding) =>
  new TextEncoder().encode(agentAuthAad({ projectId, agent, epoch, generation }));

/** Seals an agent's credential with AES-256-GCM, as the base64 of `iv || ciphertext || tag`. */
export const encryptAgentAuth = Effect.fn('agentAuthCrypto.encrypt')(function* ({
  keyBase64Url,
  payload,
  ...binding
}: AgentAuthBinding & {
  readonly keyBase64Url: string;
  readonly payload: AgentAuthPayload;
}) {
  const json = yield* Schema.encodeEffect(PayloadJsonSchema)(payload).pipe(
    Effect.mapError(
      () =>
        new AgentAuthCryptoError({
          reason: 'InvalidPayload',
          message: 'the credential is empty or malformed',
        }),
    ),
  );
  const plaintext = new TextEncoder().encode(json);
  if (plaintext.length > MAX_AGENT_AUTH_PLAINTEXT_BYTES) {
    return yield* new AgentAuthCryptoError({
      reason: 'TooLarge',
      message: `the credential takes ${plaintext.length} bytes, over the limit of ${MAX_AGENT_AUTH_PLAINTEXT_BYTES}`,
    });
  }
  const key = yield* importKey(keyBase64Url, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(AGENT_AUTH_IV_BYTES));
  const sealed = yield* Effect.promise(() =>
    crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: additionalData(binding) },
      key,
      plaintext,
    ),
  );
  return new Uint8Array([...iv, ...new Uint8Array(sealed)]).toBase64();
});

const decryptFailed = () =>
  new AgentAuthCryptoError({
    reason: 'DecryptFailed',
    message:
      'the stored credential was changed, or was encrypted with another key or for another repository',
  });

/** Opens what `encryptAgentAuth` sealed under the same key and binding. */
export const decryptAgentAuth = Effect.fn('agentAuthCrypto.decrypt')(function* ({
  keyBase64Url,
  ciphertext,
  ...binding
}: AgentAuthBinding & { readonly keyBase64Url: string; readonly ciphertext: string }) {
  const sealed = yield* Effect.try({
    try: () => Uint8Array.fromBase64(ciphertext),
    catch: decryptFailed,
  });
  if (sealed.length < AGENT_AUTH_IV_BYTES + 1 + AGENT_AUTH_TAG_BYTES) return yield* decryptFailed();
  const key = yield* importKey(keyBase64Url, 'decrypt');
  const plaintext = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: sealed.subarray(0, AGENT_AUTH_IV_BYTES),
          additionalData: additionalData(binding),
        },
        key,
        sealed.subarray(AGENT_AUTH_IV_BYTES),
      ),
    catch: decryptFailed,
  });
  const payload = yield* Schema.decodeEffect(PayloadJsonSchema)(
    new TextDecoder().decode(plaintext),
  ).pipe(
    Effect.mapError(
      () =>
        new AgentAuthCryptoError({
          reason: 'InvalidPayload',
          message: "the decrypted credential isn't in a form this version of CodeTinder knows",
        }),
    ),
  );
  if (payload.agent !== binding.agent) {
    return yield* new AgentAuthCryptoError({
      reason: 'AgentMismatch',
      message: `the decrypted credential is for ${payload.agent}, not ${binding.agent}`,
    });
  }
  return payload;
});
