import { describe, expect, it } from 'vitest';
import { isNotCode } from './no-code';

describe('isNotCode', () => {
  it.each([
    'README.md',
    'docs/guide.MDX',
    'notes.txt',
    'docs/spec.rst',
    'assets/logo.PNG',
    'public/favicon.ico',
    'diagram.svg',
    'pnpm-lock.yaml',
    'apps/web/package-lock.json',
    'Cargo.lock',
    'go.sum',
    'package.json',
    'DATA.JSON',
    'tsconfig.jsonc',
    'config.yaml',
    '.github/workflows/ci.yml',
    'Cargo.toml',
    'pyproject.TOML',
  ])('is true for %s', path => {
    expect(isNotCode(path)).toBe(true);
  });

  it.each([
    'src/index.ts',
    'script.py',
    'Makefile',
    '.md',
    '.json',
    'docs/readme.md.ts',
    'config.json.ts',
    'lock',
  ])('is false for %s', path => {
    expect(isNotCode(path)).toBe(false);
  });
});
