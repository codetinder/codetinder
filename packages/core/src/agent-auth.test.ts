import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  AGENT_AUTH_USER_CODE_BYTES,
  AgentAuthCiphertextSchema,
  AgentAuthPayloadSchema,
  AgentAuthUserCodeSchema,
  agentAuthAad,
  formatAgentAuthUserCode,
  formatRepoPrivateKey,
  formatRepoPublicKey,
  MIN_AGENT_AUTH_CIPHERTEXT_CHARS,
  parseRepoPrivateKey,
  parseRepoPublicKey,
  sealedBoxInfo,
} from './agent-auth';

describe('repo public and private key formatting and parsing', () => {
  const sampleKey = 'B'.repeat(43);

  it('round-trips valid v1 public and private keys and trims surrounding whitespace', () => {
    const pub = formatRepoPublicKey(sampleKey);
    const priv = formatRepoPrivateKey(sampleKey);
    expect(pub).toBe(`v1.${sampleKey}`);
    expect(priv).toBe(`v1.${sampleKey}`);
    expect(parseRepoPublicKey(`  ${pub}\n`)).toEqual({
      version: 'v1',
      keyBase64Url: sampleKey,
    });
    expect(parseRepoPrivateKey(`  ${priv}\n`)).toEqual({
      version: 'v1',
      keyBase64Url: sampleKey,
    });
  });

  it.each([
    '',
    `v2.${'B'.repeat(43)}`,
    `v1.${'B'.repeat(42)}`,
    `v1.${'B'.repeat(44)}`,
    `v1.${'A'.repeat(22)}.${'B'.repeat(43)}`,
    `v1.${'B'.repeat(42)}+`,
  ])('rejects malformed key %s', candidate => {
    expect(parseRepoPublicKey(candidate)).toBeUndefined();
    expect(parseRepoPrivateKey(candidate)).toBeUndefined();
  });
});

describe('sealedBoxInfo and agentAuthAad', () => {
  it('domain-separates sealed-box HKDF info by purpose', () => {
    expect(sealedBoxInfo('agent-auth')).toBe('codetinder-sealed-box:v1|agent-auth');
  });

  it('binds version, agent, epoch, generation, and recipient public key in canonical order', () => {
    const publicKey = formatRepoPublicKey('C'.repeat(43));
    expect(
      agentAuthAad({
        agent: 'codex',
        epoch: 'epoch12345678901234567',
        generation: 3,
        publicKey,
      }),
    ).toBe(`codetinder-agent-auth:v1|codex|epoch12345678901234567|3|${publicKey}`);
  });
});

describe('formatAgentAuthUserCode', () => {
  it('formats 8 bytes as XXXX-XXXX matching AgentAuthUserCodeSchema without ambiguous glyphs', () => {
    const first = formatAgentAuthUserCode(new Uint8Array([0, 1, 2, 3, 28, 29, 30, 31]));
    expect(first).toBe('2345-WXYZ');
    expect(Schema.is(AgentAuthUserCodeSchema)(first)).toBe(true);
    for (let offset = 0; offset < 32; offset += 8) {
      const sample = new Uint8Array(
        Array.from({ length: AGENT_AUTH_USER_CODE_BYTES }, (_unused, index) => offset + index),
      );
      const code = formatAgentAuthUserCode(sample);
      expect(code).not.toMatch(/[01IO]/);
      expect(Schema.is(AgentAuthUserCodeSchema)(code)).toBe(true);
    }
  });

  it('throws when given fewer than 8 bytes', () => {
    expect(() => formatAgentAuthUserCode(new Uint8Array(7))).toThrow(RangeError);
  });
});

describe('agent-auth schemas', () => {
  it('accepts a valid payload and rejects empty secrets', () => {
    expect(
      Schema.is(AgentAuthPayloadSchema)({
        v: 1,
        agent: 'claude',
        mode: 'subscription',
        secret: 'token-value',
      }),
    ).toBe(true);
    expect(
      Schema.is(AgentAuthPayloadSchema)({
        v: 1,
        agent: 'claude',
        mode: 'subscription',
        secret: '',
      }),
    ).toBe(false);
  });

  it('bounds versioned sealed-box ciphertext length and rejects unprefixed legacy base64', () => {
    expect(MIN_AGENT_AUTH_CIPHERTEXT_CHARS).toBe(87);
    expect(Schema.is(AgentAuthCiphertextSchema)(`v1.${'A'.repeat(84)}`)).toBe(true);
    expect(Schema.is(AgentAuthCiphertextSchema)(`v1.${'A'.repeat(83)}`)).toBe(false);
    expect(Schema.is(AgentAuthCiphertextSchema)('A'.repeat(100))).toBe(false);
    expect(Schema.is(AgentAuthCiphertextSchema)(`v1.${'A'.repeat(89_998)}`)).toBe(false);
  });
});
