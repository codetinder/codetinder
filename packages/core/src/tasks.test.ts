import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  MAX_AGENT_TEST_COMMAND_LENGTH,
  normalizeAgentTestCommand,
  RewriteAnswerSchema,
  TestCommandAnswerSchema,
} from './tasks';

describe('normalizeAgentTestCommand', () => {
  it('treats null, undefined, empty, and whitespace-only values as None', () => {
    for (const raw of [null, undefined, '', '   ', '\t  \t', ' \n\r ']) {
      expect(normalizeAgentTestCommand(raw)).toEqual({ _tag: 'None' });
    }
  });

  it('trims valid single-line commands up to the max length', () => {
    expect(normalizeAgentTestCommand('  pnpm test src/foo.test.ts  ')).toEqual({
      _tag: 'Command',
      command: 'pnpm test src/foo.test.ts',
    });
    const atLimit = 'x'.repeat(MAX_AGENT_TEST_COMMAND_LENGTH);
    expect(normalizeAgentTestCommand(atLimit)).toEqual({
      _tag: 'Command',
      command: atLimit,
    });
  });

  it('rejects multiline commands, NUL bytes, and commands over the max length', () => {
    for (const raw of [
      'pnpm test\necho hi',
      'pnpm test\recho hi',
      'pnpm test\r\necho hi',
      'pnpm test\0echo hi',
      '\0',
    ]) {
      expect(normalizeAgentTestCommand(raw)._tag).toBe('Invalid');
    }
    const overLimit = 'x'.repeat(MAX_AGENT_TEST_COMMAND_LENGTH + 1);
    expect(normalizeAgentTestCommand(overLimit)._tag).toBe('Invalid');
  });
});

describe('agent testCommand schemas', () => {
  it('accepts optional string or null on RewriteAnswerSchema and rejects empty string', () => {
    const decode = Schema.decodeUnknownResult(RewriteAnswerSchema);
    const base = { summary: 'Returns early.', appliedPrincipleIds: ['guard-clauses'] };
    expect(Result.isSuccess(decode(base))).toBe(true);
    expect(Result.isSuccess(decode({ ...base, testCommand: null }))).toBe(true);
    expect(Result.isSuccess(decode({ ...base, testCommand: 'pnpm test' }))).toBe(true);
    expect(Result.isFailure(decode({ ...base, testCommand: '' }))).toBe(true);
  });

  it('requires explicit string or null on TestCommandAnswerSchema', () => {
    const decode = Schema.decodeUnknownResult(TestCommandAnswerSchema);
    expect(Result.isSuccess(decode({ testCommand: 'vitest run a.test.ts' }))).toBe(true);
    expect(Result.isSuccess(decode({ testCommand: null }))).toBe(true);
    expect(Result.isFailure(decode({}))).toBe(true);
    expect(Result.isFailure(decode({ testCommand: '' }))).toBe(true);
  });
});
