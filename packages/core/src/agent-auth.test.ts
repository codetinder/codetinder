import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  AGENT_AUTH_USER_CODE_BYTES,
  AgentAuthCiphertextSchema,
  AgentAuthPayloadSchema,
  AgentAuthUserCodeSchema,
  agentAuthAad,
  formatAgentAuthKey,
  formatAgentAuthUserCode,
  parseAgentAuthKey,
} from './agent-auth';

describe('agent-auth key formatting and parsing', () => {
  const sampleEpoch = 'A'.repeat(22);
  const sampleKey = 'B'.repeat(43);

  it('round-trips a valid v1 key and trims surrounding whitespace', () => {
    const formatted = formatAgentAuthKey({ epoch: sampleEpoch, keyBase64Url: sampleKey });
    expect(formatted).toBe(`v1.${sampleEpoch}.${sampleKey}`);
    expect(parseAgentAuthKey(`  ${formatted}\n`)).toEqual({
      version: 'v1',
      epoch: sampleEpoch,
      keyBase64Url: sampleKey,
    });
  });

  it.each([
    '',
    'v2.' + 'A'.repeat(22) + '.' + 'B'.repeat(43),
    'v1.' + 'A'.repeat(21) + '.' + 'B'.repeat(43),
    'v1.' + 'A'.repeat(22) + '.' + 'B'.repeat(42),
    'v1.' + 'A'.repeat(22) + '.' + 'B'.repeat(43) + '.extra',
    'v1.' + 'A'.repeat(21) + '+.' + 'B'.repeat(43),
  ])('rejects malformed key %s', candidate => {
    expect(parseAgentAuthKey(candidate)).toBeUndefined();
  });
});

describe('agentAuthAad', () => {
  it('binds version, projectId, agent, epoch, and generation in canonical order', () => {
    expect(
      agentAuthAad({
        projectId: 'gh:42',
        agent: 'codex',
        epoch: 'epoch12345678901234567',
        generation: 3,
      }),
    ).toBe('codetinder-agent-auth:v1|gh:42|codex|epoch12345678901234567|3');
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

  it('bounds base64 ciphertext length', () => {
    expect(Schema.is(AgentAuthCiphertextSchema)('A'.repeat(40))).toBe(true);
    expect(Schema.is(AgentAuthCiphertextSchema)('A'.repeat(39))).toBe(false);
    expect(Schema.is(AgentAuthCiphertextSchema)('A'.repeat(90_001))).toBe(false);
  });
});
