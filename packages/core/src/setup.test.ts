import { describe, expect, it } from 'vitest';
import { guessToolchain } from './setup';

const PNPM_COMMANDS = {
  install: 'pnpm install --frozen-lockfile',
  test: 'pnpm test',
};

describe('guessToolchain', () => {
  it('identifies pnpm-lock.yaml ahead of lower-priority lockfiles', () => {
    expect(guessToolchain(['package-lock.json', 'pnpm-lock.yaml', 'src'])).toEqual({
      ...PNPM_COMMANDS,
      allowedDomains: ['registry.npmjs.org'],
    });
  });

  it('maps bun.lock and bun.lockb to the same toolchain', () => {
    expect(guessToolchain(['bun.lock'])).toEqual(guessToolchain(['bun.lockb']));
    expect(guessToolchain(['bun.lock']).install).toContain('bun install --frozen-lockfile');
  });

  it('falls back when no known lockfile or toolchain config matches', () => {
    expect(guessToolchain(['README.md', 'LICENSE'])).toEqual({
      install: 'echo "Set install in .codetinder/config.json" && exit 1',
      test: 'echo "Set test in .codetinder/config.json" && exit 1',
      allowedDomains: [],
    });
  });

  it('writes plain commands: no version pinned, no environment prefix, no cache flag', () => {
    const toolchains = [
      ['pnpm-lock.yaml'],
      ['package-lock.json'],
      ['yarn.lock'],
      ['bun.lock'],
      ['go.mod'],
    ].map(fileNames => guessToolchain(fileNames));
    for (const { install, test } of toolchains) {
      expect(`${install}\n${test}`).not.toMatch(/^\w+=|\/tmp|--store-dir|--cache-folder/m);
    }
    expect(guessToolchain(['requirements.txt']).install).toContain('/tmp/.venv');
  });
});
