import {
  AGENT_AUTH_IV_BYTES,
  AGENT_AUTH_MODES,
  AGENT_AUTH_TAG_BYTES,
  AGENT_NAMES,
  AgentAuthCiphertextSchema,
  type AgentAuthPayload,
  MAX_AGENT_AUTH_PLAINTEXT_BYTES,
  parseAgentAuthKey,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import { decryptAgentAuth, encryptAgentAuth, generateAgentAuthKey } from './agent-auth-crypto';

const { epoch, keyBase64Url } = generateAgentAuthKey();

const BINDING = { keyBase64Url, projectId: 'gh:42', agent: 'codex', epoch, generation: 3 } as const;

const PAYLOAD: AgentAuthPayload = {
  v: 1,
  agent: 'codex',
  mode: 'subscription',
  secret: '{"refresh_token":"secret-refresh"}',
};

const seal = (payload: AgentAuthPayload = PAYLOAD) => encryptAgentAuth({ ...BINDING, payload });

/** A payload whose JSON takes exactly `byteLength` bytes, of characters that take three each. */
const payloadOfSize = (byteLength: number): AgentAuthPayload => {
  const room =
    byteLength - new TextEncoder().encode(JSON.stringify({ ...PAYLOAD, secret: '' })).length;
  return { ...PAYLOAD, secret: '…'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3) };
};

describe('generateAgentAuthKey', () => {
  it('makes a key that parses back, new each time', () => {
    const generated = generateAgentAuthKey();
    assert.deepStrictEqual(parseAgentAuthKey(Redacted.value(generated.rawKey)), {
      version: 'v1',
      epoch: generated.epoch,
      keyBase64Url: generated.keyBase64Url,
    });
    assert.notStrictEqual(generated.epoch, epoch);
    assert.notStrictEqual(generated.keyBase64Url, keyBase64Url);
    assert.notInclude(JSON.stringify(generated.rawKey), generated.keyBase64Url);
  });
});

describe('encryptAgentAuth and decryptAgentAuth', () => {
  for (const agent of AGENT_NAMES) {
    for (const mode of AGENT_AUTH_MODES) {
      it.effect(`round-trips ${agent} by ${mode}`, () =>
        Effect.gen(function* () {
          const payload: AgentAuthPayload = { v: 1, agent, mode, secret: 'sécret\n💘' };
          const ciphertext = yield* encryptAgentAuth({ ...BINDING, agent, payload });
          assert.isTrue(Schema.is(AgentAuthCiphertextSchema)(ciphertext));
          assert.deepStrictEqual(
            yield* decryptAgentAuth({ ...BINDING, agent, ciphertext }),
            payload,
          );
        }),
      );
    }
  }

  it.effect('never uses an IV twice', () =>
    Effect.gen(function* () {
      const ciphertexts = yield* Effect.forEach(Array.from({ length: 50 }), () => seal());
      const ivs = ciphertexts.map(ciphertext =>
        Uint8Array.fromBase64(ciphertext).subarray(0, AGENT_AUTH_IV_BYTES).toHex(),
      );
      assert.strictEqual(new Set(ivs).size, ciphertexts.length);
    }),
  );

  for (const [name, change] of Object.entries({
    key: { keyBase64Url: generateAgentAuthKey().keyBase64Url },
    projectId: { projectId: 'gh:43' },
    agent: { agent: 'grok' },
    epoch: { epoch: generateAgentAuthKey().epoch },
    generation: { generation: 4 },
  } as const)) {
    it.effect(`refuses to open with another ${name}`, () =>
      Effect.gen(function* () {
        const ciphertext = yield* seal();
        const error = yield* decryptAgentAuth({ ...BINDING, ...change, ciphertext }).pipe(
          Effect.flip,
        );
        assert.strictEqual(error.reason, 'DecryptFailed');
      }),
    );
  }

  it.effect('refuses a ciphertext changed in its IV, its body or its tag', () =>
    Effect.gen(function* () {
      const sealed = Uint8Array.fromBase64(yield* seal());
      yield* Effect.forEach([0, AGENT_AUTH_IV_BYTES, sealed.length - 1], changedIndex =>
        Effect.gen(function* () {
          const tampered = sealed.map((byte, index) => (index === changedIndex ? byte ^ 1 : byte));
          const error = yield* decryptAgentAuth({
            ...BINDING,
            ciphertext: tampered.toBase64(),
          }).pipe(Effect.flip);
          assert.strictEqual(error.reason, 'DecryptFailed');
        }),
      );
    }),
  );

  it.effect('refuses a ciphertext cut short, or that is no base64', () =>
    Effect.gen(function* () {
      const sealed = Uint8Array.fromBase64(yield* seal());
      const ciphertexts = [
        sealed.subarray(0, -1).toBase64(),
        sealed.subarray(0, AGENT_AUTH_IV_BYTES + AGENT_AUTH_TAG_BYTES).toBase64(),
        '',
        '*not base64*',
      ];
      yield* Effect.forEach(ciphertexts, ciphertext =>
        Effect.gen(function* () {
          const error = yield* decryptAgentAuth({ ...BINDING, ciphertext }).pipe(Effect.flip);
          assert.strictEqual(error.reason, 'DecryptFailed');
        }),
      );
    }),
  );

  it.effect('refuses a key of another length', () =>
    Effect.gen(function* () {
      const shortKey = new Uint8Array(16).toBase64({ alphabet: 'base64url', omitPadding: true });
      const error = yield* encryptAgentAuth({
        ...BINDING,
        keyBase64Url: shortKey,
        payload: PAYLOAD,
      }).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'MalformedKey');
    }),
  );

  it.effect('takes a payload up to the limit, counted in bytes, and none over it', () =>
    Effect.gen(function* () {
      const largest = payloadOfSize(MAX_AGENT_AUTH_PLAINTEXT_BYTES);
      const ciphertext = yield* seal(largest);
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
      const ciphertext = yield* seal({ ...PAYLOAD, agent: 'grok' });
      const error = yield* decryptAgentAuth({ ...BINDING, ciphertext }).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'AgentMismatch');
    }),
  );

  it.effect('quotes neither the credential nor the key in an error', () =>
    Effect.gen(function* () {
      const error = yield* seal({ ...PAYLOAD, secret: '' }).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'InvalidPayload');
      const tooLarge = yield* seal(payloadOfSize(MAX_AGENT_AUTH_PLAINTEXT_BYTES + 1)).pipe(
        Effect.flip,
      );
      assert.notInclude(JSON.stringify([error, tooLarge]), '…');
      assert.notInclude(JSON.stringify([error, tooLarge]), keyBase64Url);
    }),
  );
});
