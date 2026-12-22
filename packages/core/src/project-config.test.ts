import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { ProjectConfigSchema } from './project-config';

const decode = Schema.decodeUnknownResult(ProjectConfigSchema);

const config = {
  version: 1,
  install: 'npm ci',
  test: 'npm test',
  proposal: 'merge-request',
  tone: 'mischievous',
};

describe('ProjectConfigSchema', () => {
  it('decodes a complete config', () => {
    expect(decode(config)).toEqual(Result.succeed(config));
    expect(Result.isSuccess(decode({ ...config, proposal: 'pull-request', agent: 'claude' }))).toBe(
      true,
    );
    expect(Result.isSuccess(decode({ ...config, proposal: 'push', tone: 'plain' }))).toBe(true);
    expect(decode({ ...config, format: 'pnpm biome format --write' })).toEqual(
      Result.succeed({ ...config, format: 'pnpm biome format --write' }),
    );
    const withAcpx = {
      ...config,
      acpx: {
        model: 'gemini-helium',
        configOptions: { thought_level: 'xhigh', 'fast-mode': 'on' },
      },
    };
    expect(decode(withAcpx)).toEqual(Result.succeed(withAcpx));
    expect(decode({ ...config, acpx: {} })).toEqual(Result.succeed({ ...config, acpx: {} }));
    const { test: _test, ...withoutTest } = config;
    expect(decode(withoutTest)).toEqual(Result.succeed(withoutTest));
  });

  it('still decodes a config from before the doc had a fixed path, ignoring its `principles`', () => {
    expect(decode({ ...config, principles: 'docs/code.md' })).toEqual(Result.succeed(config));
  });

  it('rejects a missing or empty field, an unknown option, or another version', () => {
    const { install: _, ...withoutInstall } = config;
    for (const invalid of [
      withoutInstall,
      { ...config, install: '' },
      { ...config, test: '' },
      { ...config, format: '' },
      { ...config, proposal: 'apply' },
      { ...config, tone: 'corporate' },
      { ...config, version: 2 },
      { ...config, acpx: { model: '' } },
      { ...config, acpx: { model: '  gemini-helium' } },
      { ...config, acpx: { model: 'gemini-helium\n--approve-all' } },
      { ...config, acpx: { model: '\u0000bad' } },
      { ...config, acpx: { model: 'bad\u0000' } },
      { ...config, acpx: { model: '\u001b[31mgemini-helium' } },
      { ...config, acpx: { model: 'gemini\u2028helium' } },
      { ...config, acpx: { configOptions: { mode: 'auto' } } },
      { ...config, acpx: { configOptions: { MODE: 'auto' } } },
      { ...config, acpx: { configOptions: { model: 'gemini-helium' } } },
      { ...config, acpx: { configOptions: { 'thought=level': 'xhigh' } } },
      { ...config, acpx: { configOptions: { 'thought level': 'xhigh' } } },
      { ...config, acpx: { configOptions: { '': 'xhigh' } } },
      { ...config, acpx: { configOptions: { thought_level: '' } } },
      { ...config, acpx: { configOptions: { thought_level: 'xhigh\n' } } },
    ]) {
      expect(Result.isFailure(decode(invalid))).toBe(true);
    }
  });
});
