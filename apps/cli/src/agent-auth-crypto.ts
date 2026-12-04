import { createPrivateKey, createPublicKey } from 'node:crypto';
import {
  AGENT_AUTH_EPHEMERAL_KEY_BYTES,
  AGENT_AUTH_EPOCH_BYTES,
  AGENT_AUTH_IV_BYTES,
  AGENT_AUTH_TAG_BYTES,
  type AgentAuthPayload,
  AgentAuthPayloadSchema,
  agentAuthAad,
  formatRepoPrivateKey,
  formatRepoPublicKey,
  MAX_AGENT_AUTH_PLAINTEXT_BYTES,
  parseRepoPrivateKey,
  parseRepoPublicKey,
  REPO_KEY_BYTES,
  type RepoPrivateKey,
  type RepoPublicKey,
  SEALED_BOX_CIPHERTEXT_PREFIX,
  sealedBoxInfo,
} from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';

/** Its message never quotes the credential or the private key, so it may be logged. */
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

/** What a ciphertext is bound to besides the repository's key: it opens only for the same of each. */
type AgentAuthBinding = Omit<Parameters<typeof agentAuthAad>[0], 'publicKey'>;

/** A repository's key pair: the public half is committed, the private one goes to GitHub Secrets. */
export type RepoKeyPair = {
  readonly publicKey: RepoPublicKey;
  readonly privateKey: Redacted.Redacted<RepoPrivateKey>;
};

const PayloadJsonSchema = Schema.fromJsonString(AgentAuthPayloadSchema);

/** The DER that comes before the 32 raw bytes of every X25519 private key in PKCS#8 (RFC 8410). */
const X25519_PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

const X25519 = { name: 'X25519' } as const;

const toBase64Url = (bytes: Uint8Array): string =>
  bytes.toBase64({ alphabet: 'base64url', omitPadding: true });

const fromBase64Url = (text: string) => Uint8Array.fromBase64(text, { alphabet: 'base64url' });

const malformedPrivateKey = () =>
  new AgentAuthCryptoError({
    reason: 'MalformedKey',
    message: "the private key isn't a CodeTinder repository key",
  });

const malformedPublicKey = () =>
  new AgentAuthCryptoError({
    reason: 'MalformedKey',
    message: "the public key isn't a CodeTinder repository key",
  });

const decryptFailed = () =>
  new AgentAuthCryptoError({
    reason: 'DecryptFailed',
    message: 'the stored credential was changed, or was encrypted with another key',
  });

const generateX25519 = () => crypto.subtle.generateKey(X25519, true, ['deriveBits']);

const exportPublicKey = async (publicKey: CryptoKey) =>
  new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));

const toPkcs8 = (rawPrivateKey: Uint8Array) =>
  new Uint8Array([...X25519_PKCS8_PREFIX, ...rawPrivateKey]);

/** A new key pair for a repository. */
export const generateRepoKeyPair = Effect.fn('agentAuthCrypto.generateRepoKeyPair')(function* () {
  return yield* Effect.promise(async (): Promise<RepoKeyPair> => {
    const { publicKey, privateKey } = await generateX25519();
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey));
    const hasKnownLayout =
      pkcs8.length === X25519_PKCS8_PREFIX.length + REPO_KEY_BYTES &&
      X25519_PKCS8_PREFIX.every((byte, index) => pkcs8[index] === byte);
    if (!hasKnownLayout) throw new Error('Unexpected PKCS#8 layout for an X25519 private key');
    return {
      publicKey: formatRepoPublicKey(toBase64Url(await exportPublicKey(publicKey))),
      privateKey: Redacted.make(formatRepoPrivateKey(toBase64Url(pkcs8.subarray(-REPO_KEY_BYTES)))),
    };
  });
});

const decodePrivateKey = (privateKey: string) =>
  Effect.fromNullishOr(parseRepoPrivateKey(privateKey)).pipe(
    Effect.mapError(malformedPrivateKey),
    Effect.map(({ keyBase64Url }) => fromBase64Url(keyBase64Url)),
  );

const rawPublicKeyOf = (rawPrivateKey: Uint8Array) =>
  Effect.try({
    try: () => {
      const key = createPrivateKey({
        key: Buffer.from(toPkcs8(rawPrivateKey)),
        format: 'der',
        type: 'pkcs8',
      });
      const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
      return new Uint8Array(spki.subarray(-REPO_KEY_BYTES));
    },
    catch: malformedPrivateKey,
  });

/** The public half of a private key: what a job trusts, rather than the checkout's configuration. */
export const deriveRepoPublicKey = Effect.fn('agentAuthCrypto.deriveRepoPublicKey')(function* (
  privateKey: string,
) {
  const rawPublicKey = yield* rawPublicKeyOf(yield* decodePrivateKey(privateKey));
  return formatRepoPublicKey(toBase64Url(rawPublicKey));
});

/** Tells the ciphertexts of one `npx codetinder auth` from those of another. */
export const generateAgentAuthEpoch = (): string =>
  toBase64Url(crypto.getRandomValues(new Uint8Array(AGENT_AUTH_EPOCH_BYTES)));

/**
 * The AES key of one sealed box, from our private key and the other side's public one. Its salt binds
 * it to both public keys of the box, whichever side derives it.
 */
const deriveBoxKey = async ({
  privateKey,
  peerPublicKey,
  ephemeralPublicKey,
  recipientPublicKey,
  usage,
}: {
  readonly privateKey: CryptoKey;
  readonly peerPublicKey: Uint8Array<ArrayBuffer>;
  readonly ephemeralPublicKey: Uint8Array;
  readonly recipientPublicKey: Uint8Array;
  readonly usage: 'encrypt' | 'decrypt';
}): Promise<CryptoKey> => {
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { ...X25519, public: await crypto.subtle.importKey('raw', peerPublicKey, X25519, false, []) },
      privateKey,
      REPO_KEY_BYTES * 8,
    ),
  );
  // A low-order public key makes a secret anyone knows. WebCrypto refuses it too (RFC 7748).
  if (sharedSecret.every(byte => byte === 0)) throw new RangeError('All-zero shared secret');
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array([...ephemeralPublicKey, ...recipientPublicKey]),
      info: new TextEncoder().encode(sealedBoxInfo('agent-auth')),
    },
    await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
};

const additionalData = (binding: Parameters<typeof agentAuthAad>[0]) =>
  new TextEncoder().encode(agentAuthAad(binding));

/**
 * Seals an agent's credential to a repository's public key, as the base64 of
 * `ephemeral public key || iv || ciphertext || tag`. Only the repository's private key opens it.
 */
export const encryptAgentAuth = Effect.fn('agentAuthCrypto.encrypt')(function* ({
  publicKey,
  payload,
  agent,
  epoch,
  generation,
}: AgentAuthBinding & {
  readonly publicKey: string;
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
  const { keyBase64Url } = yield* Effect.fromNullishOr(parseRepoPublicKey(publicKey)).pipe(
    Effect.mapError(malformedPublicKey),
  );
  const recipientPublicKey = fromBase64Url(keyBase64Url);
  const ephemeral = yield* Effect.promise(generateX25519);
  const ephemeralPublicKey = yield* Effect.promise(() => exportPublicKey(ephemeral.publicKey));
  const boxKey = yield* Effect.tryPromise({
    try: () =>
      deriveBoxKey({
        privateKey: ephemeral.privateKey,
        peerPublicKey: recipientPublicKey,
        ephemeralPublicKey,
        recipientPublicKey,
        usage: 'encrypt',
      }),
    catch: malformedPublicKey,
  });
  const iv = crypto.getRandomValues(new Uint8Array(AGENT_AUTH_IV_BYTES));
  const sealed = yield* Effect.promise(() =>
    crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: additionalData({
          agent,
          epoch,
          generation,
          // Encoded anew: base64url spells the same key in several ways, and the job derives this one.
          publicKey: formatRepoPublicKey(toBase64Url(recipientPublicKey)),
        }),
      },
      boxKey,
      plaintext,
    ),
  );
  return `${SEALED_BOX_CIPHERTEXT_PREFIX}${new Uint8Array([...ephemeralPublicKey, ...iv, ...new Uint8Array(sealed)]).toBase64()}`;
});

const BODY_OFFSET = AGENT_AUTH_EPHEMERAL_KEY_BYTES + AGENT_AUTH_IV_BYTES;

/** Opens what `encryptAgentAuth` sealed to this key's public half under the same binding. */
export const decryptAgentAuth = Effect.fn('agentAuthCrypto.decrypt')(function* ({
  privateKey,
  ciphertext,
  agent,
  epoch,
  generation,
}: AgentAuthBinding & { readonly privateKey: string; readonly ciphertext: string }) {
  if (!ciphertext.startsWith(SEALED_BOX_CIPHERTEXT_PREFIX)) return yield* decryptFailed();
  const sealed = yield* Effect.try({
    try: () => Uint8Array.fromBase64(ciphertext.slice(SEALED_BOX_CIPHERTEXT_PREFIX.length)),
    catch: decryptFailed,
  });
  if (sealed.length < BODY_OFFSET + 1 + AGENT_AUTH_TAG_BYTES) return yield* decryptFailed();
  const rawPrivateKey = yield* decodePrivateKey(privateKey);
  const recipientPublicKey = yield* rawPublicKeyOf(rawPrivateKey);
  const ephemeralPublicKey = sealed.subarray(0, AGENT_AUTH_EPHEMERAL_KEY_BYTES);
  const plaintext = yield* Effect.tryPromise({
    try: async () => {
      const boxKey = await deriveBoxKey({
        privateKey: await crypto.subtle.importKey('pkcs8', toPkcs8(rawPrivateKey), X25519, false, [
          'deriveBits',
        ]),
        peerPublicKey: ephemeralPublicKey,
        ephemeralPublicKey,
        recipientPublicKey,
        usage: 'decrypt',
      });
      return await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: sealed.subarray(AGENT_AUTH_EPHEMERAL_KEY_BYTES, BODY_OFFSET),
          additionalData: additionalData({
            agent,
            epoch,
            generation,
            publicKey: formatRepoPublicKey(toBase64Url(recipientPublicKey)),
          }),
        },
        boxKey,
        sealed.subarray(BODY_OFFSET),
      );
    },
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
  if (payload.agent !== agent) {
    return yield* new AgentAuthCryptoError({
      reason: 'AgentMismatch',
      message: `the decrypted credential is for ${payload.agent}, not ${agent}`,
    });
  }
  return payload;
});
