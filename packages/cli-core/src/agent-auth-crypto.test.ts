import {
  AGENT_AUTH_EPHEMERAL_KEY_BYTES,
  AGENT_AUTH_IV_BYTES,
  AGENT_AUTH_MODES,
  AGENT_AUTH_TAG_BYTES,
  AGENT_NAMES,
  AgentAuthCiphertextSchema,
  AgentAuthEpochSchema,
  type AgentAuthPayload,
  MAX_AGENT_AUTH_PLAINTEXT_BYTES,
  RepoPrivateKeySchema,
  RepoPublicKeySchema,
  SEALED_BOX_CIPHERTEXT_PREFIX,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import {
  decryptAgentAuth,
  deriveRepoPublicKey,
  encryptAgentAuth,
  generateAgentAuthEpoch,
  generateRepoKeyPair,
} from './agent-auth-crypto';

const { publicKey, privateKey: redactedPrivateKey } = await Effect.runPromise(
  generateRepoKeyPair(),
);
const privateKey = Redacted.value(redactedPrivateKey);
const epoch = generateAgentAuthEpoch();

const BINDING = { agent: 'codex', epoch, generation: 3 } as const;

const PAYLOAD: AgentAuthPayload = {
  v: 1,
  agent: 'codex',
  mode: 'subscription',
  secret: '{"refresh_token":"secret-refresh"}',
};

const seal = (payload: AgentAuthPayload = PAYLOAD) =>
  encryptAgentAuth({ ...BINDING, publicKey, payload });

const open = (ciphertext: string, change: Partial<Parameters<typeof decryptAgentAuth>[0]> = {}) =>
  decryptAgentAuth({ ...BINDING, privateKey, ciphertext, ...change });

/** A payload whose JSON takes exactly `byteLength` bytes, of characters that take three each. */
const payloadOfSize = (byteLength: number): AgentAuthPayload => {
  const room =
    byteLength - new TextEncoder().encode(JSON.stringify({ ...PAYLOAD, secret: '' })).length;
  return { ...PAYLOAD, secret: '…'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3) };
};

const versionedKeyOf = (bytes: Uint8Array) =>
  `v1.${bytes.toBase64({ alphabet: 'base64url', omitPadding: true })}`;

const rawBoxOf = (ciphertext: string): Uint8Array => {
  assert.isTrue(ciphertext.startsWith(SEALED_BOX_CIPHERTEXT_PREFIX));
  return Uint8Array.fromBase64(ciphertext.slice(SEALED_BOX_CIPHERTEXT_PREFIX.length));
};

const formatBox = (bytes: Uint8Array): string =>
  `${SEALED_BOX_CIPHERTEXT_PREFIX}${bytes.toBase64()}`;

describe('generateRepoKeyPair', () => {
  it.effect('makes a pair whose private half derives the public one, new each time', () =>
    Effect.gen(function* () {
      const pair = yield* generateRepoKeyPair();
      const rawPrivateKey = Redacted.value(pair.privateKey);
      assert.isTrue(Schema.is(RepoPublicKeySchema)(pair.publicKey));
      assert.isTrue(Schema.is(RepoPrivateKeySchema)(rawPrivateKey));
      assert.strictEqual(yield* deriveRepoPublicKey(rawPrivateKey), pair.publicKey);
      assert.notStrictEqual(pair.publicKey, publicKey);
      assert.notInclude(JSON.stringify(pair), rawPrivateKey);
    }),
  );
});

describe('generateAgentAuthEpoch', () => {
  it('makes one of the form the API takes, new each time', () => {
    assert.isTrue(Schema.is(AgentAuthEpochSchema)(epoch));
    assert.notStrictEqual(generateAgentAuthEpoch(), epoch);
  });
});

describe('deriveRepoPublicKey', () => {
  it.effect('matches the test vector of RFC 7748', () =>
    Effect.gen(function* () {
      const vector = {
        privateKey: '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a',
        publicKey: '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
      };
      assert.strictEqual(
        yield* deriveRepoPublicKey(versionedKeyOf(Uint8Array.fromHex(vector.privateKey))),
        versionedKeyOf(Uint8Array.fromHex(vector.publicKey)),
      );
    }),
  );

  it.effect('refuses a malformed key, quoting none of it', () =>
    Effect.forEach(
      ['', 'v1.secret-short', privateKey.replace('v1.', 'v2.'), privateKey.slice(3)],
      key =>
        Effect.gen(function* () {
          const error = yield* deriveRepoPublicKey(key).pipe(Effect.flip);
          assert.strictEqual(error.reason, 'MalformedKey');
          if (key !== '') assert.notInclude(JSON.stringify(error), key);
        }),
    ),
  );
});

describe('encryptAgentAuth and decryptAgentAuth', () => {
  for (const agent of AGENT_NAMES) {
    for (const mode of AGENT_AUTH_MODES) {
      it.effect(`round-trips ${agent} by ${mode}`, () =>
        Effect.gen(function* () {
          const payload: AgentAuthPayload = { v: 1, agent, mode, secret: 'sécret\n💘' };
          const ciphertext = yield* encryptAgentAuth({ ...BINDING, publicKey, agent, payload });
          assert.isTrue(Schema.is(AgentAuthCiphertextSchema)(ciphertext));
          assert.deepStrictEqual(yield* open(ciphertext, { agent }), payload);
        }),
      );
    }
  }

  it.effect('never uses an ephemeral key or an IV twice', () =>
    Effect.gen(function* () {
      const boxes = yield* Effect.forEach(Array.from({ length: 50 }), () =>
        seal().pipe(Effect.map(rawBoxOf)),
      );
      const ephemeralKeys = boxes.map(box =>
        box.subarray(0, AGENT_AUTH_EPHEMERAL_KEY_BYTES).toHex(),
      );
      const ivs = boxes.map(box =>
        box
          .subarray(
            AGENT_AUTH_EPHEMERAL_KEY_BYTES,
            AGENT_AUTH_EPHEMERAL_KEY_BYTES + AGENT_AUTH_IV_BYTES,
          )
          .toHex(),
      );
      assert.strictEqual(new Set(ephemeralKeys).size, boxes.length);
      assert.strictEqual(new Set(ivs).size, boxes.length);
    }),
  );

  it.effect('refuses to open with another private key', () =>
    Effect.gen(function* () {
      const other = yield* generateRepoKeyPair();
      const error = yield* open(yield* seal(), {
        privateKey: Redacted.value(other.privateKey),
      }).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'DecryptFailed');
    }),
  );

  for (const [name, change] of Object.entries({
    agent: { agent: 'grok' },
    epoch: { epoch: generateAgentAuthEpoch() },
    generation: { generation: 4 },
  } as const)) {
    it.effect(`refuses to open with another ${name}`, () =>
      Effect.gen(function* () {
        const error = yield* open(yield* seal(), change).pipe(Effect.flip);
        assert.strictEqual(error.reason, 'DecryptFailed');
      }),
    );
  }

  it.effect('refuses a ciphertext changed in its ephemeral key, IV, body or tag', () =>
    Effect.gen(function* () {
      const sealed = rawBoxOf(yield* seal());
      const bodyOffset = AGENT_AUTH_EPHEMERAL_KEY_BYTES + AGENT_AUTH_IV_BYTES;
      yield* Effect.forEach(
        [0, AGENT_AUTH_EPHEMERAL_KEY_BYTES, bodyOffset, sealed.length - 1],
        changedIndex =>
          Effect.gen(function* () {
            const tampered = sealed.map((byte, index) =>
              index === changedIndex ? byte ^ 1 : byte,
            );
            const error = yield* open(formatBox(tampered)).pipe(Effect.flip);
            assert.strictEqual(error.reason, 'DecryptFailed');
          }),
      );
    }),
  );

  it.effect('refuses a ciphertext missing the version prefix, cut short, or not base64', () =>
    Effect.gen(function* () {
      const sealed = rawBoxOf(yield* seal());
      const emptyBoxLength =
        AGENT_AUTH_EPHEMERAL_KEY_BYTES + AGENT_AUTH_IV_BYTES + AGENT_AUTH_TAG_BYTES;
      const ciphertexts = [
        sealed.toBase64(),
        `v2.${sealed.toBase64()}`,
        formatBox(sealed.subarray(0, -1)),
        formatBox(sealed.subarray(0, emptyBoxLength)),
        '',
        'v1.*not base64*',
      ];
      yield* Effect.forEach(ciphertexts, ciphertext =>
        Effect.gen(function* () {
          const error = yield* open(ciphertext).pipe(Effect.flip);
          assert.strictEqual(error.reason, 'DecryptFailed');
        }),
      );
    }),
  );

  it.effect(
    'refuses the all-zero public key on either side, whose shared secret anyone knows',
    () =>
      Effect.gen(function* () {
        const lowOrderKey = new Uint8Array(AGENT_AUTH_EPHEMERAL_KEY_BYTES);
        const sealed = rawBoxOf(yield* seal());
        sealed.set(lowOrderKey);
        const opened = yield* open(formatBox(sealed)).pipe(Effect.flip);
        assert.strictEqual(opened.reason, 'DecryptFailed');
        const sealedTo = yield* encryptAgentAuth({
          ...BINDING,
          publicKey: versionedKeyOf(lowOrderKey),
          payload: PAYLOAD,
        }).pipe(Effect.flip);
        assert.strictEqual(sealedTo.reason, 'MalformedKey');
      }),
  );

  it.effect('refuses a malformed key on either side', () =>
    Effect.gen(function* () {
      const ciphertext = yield* seal();
      const shortKey = versionedKeyOf(new Uint8Array(16));
      const errors = [
        yield* open(ciphertext, { privateKey: shortKey }).pipe(Effect.flip),
        yield* encryptAgentAuth({ ...BINDING, publicKey: shortKey, payload: PAYLOAD }).pipe(
          Effect.flip,
        ),
      ];
      assert.deepStrictEqual(
        errors.map(({ reason }) => reason),
        ['MalformedKey', 'MalformedKey'],
      );
    }),
  );

  it.effect('seals to a public key spelled another way, as base64url allows', () =>
    Effect.gen(function* () {
      // The last of the 43 characters carries two unused bits.
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      const respelled = `${publicKey.slice(0, -1)}${alphabet[alphabet.indexOf(publicKey.at(-1) ?? '') + 1]}`;
      const ciphertext = yield* encryptAgentAuth({
        ...BINDING,
        publicKey: respelled,
        payload: PAYLOAD,
      });
      assert.deepStrictEqual(yield* open(ciphertext), PAYLOAD);
    }),
  );

  it.effect('takes a payload up to the limit, counted in bytes, and none over it', () =>
    Effect.gen(function* () {
      const ciphertext = yield* seal(payloadOfSize(MAX_AGENT_AUTH_PLAINTEXT_BYTES));
      // The API has to take what the CLI makes.
      assert.isTrue(Schema.is(AgentAuthCiphertextSchema)(ciphertext));
      const error = yield* seal(payloadOfSize(MAX_AGENT_AUTH_PLAINTEXT_BYTES + 1)).pipe(
        Effect.flip,
      );
      assert.strictEqual(error.reason, 'TooLarge');
    }),
  );

  it.effect('refuses a payload that names another agent than it was sealed for', () =>
    Effect.gen(function* () {
      const error = yield* open(yield* seal({ ...PAYLOAD, agent: 'grok' })).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'AgentMismatch');
    }),
  );

  it.effect('quotes neither the credential nor the private key in an error', () =>
    Effect.gen(function* () {
      const invalid = yield* seal({ ...PAYLOAD, secret: '' }).pipe(Effect.flip);
      assert.strictEqual(invalid.reason, 'InvalidPayload');
      const tooLarge = yield* seal(payloadOfSize(MAX_AGENT_AUTH_PLAINTEXT_BYTES + 1)).pipe(
        Effect.flip,
      );
      const unopened = yield* open(yield* seal(), { generation: 4 }).pipe(Effect.flip);
      const errors = JSON.stringify([invalid, tooLarge, unopened]);
      assert.notInclude(errors, '…');
      assert.notInclude(errors, 'secret-refresh');
      assert.notInclude(errors, privateKey.slice(3));
    }),
  );
});
