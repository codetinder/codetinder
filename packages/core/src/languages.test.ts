import { describe, expect, it } from 'vitest';
import { languagesOf } from './languages';

describe('languagesOf', () => {
  it.each([
    ['src/f.ts', ['TypeScript']],
    ['src/App.TSX', ['TypeScript']],
    ['types.d.ts', ['TypeScript']],
    ['index.mjs', ['JavaScript']],
  ])('reads %s as %j', (path, languages) => {
    expect(languagesOf([path])).toEqual(new Set(languages));
  });

  it('reads a .h header as both C and C++, which its extension cannot tell apart', () => {
    expect(languagesOf(['include/x.h'])).toEqual(new Set(['C++', 'C']));
  });

  it('finds no language for a file without a section, or without an extension', () => {
    for (const path of ['README.md', 'src/Main.elm', 'Makefile', '.gitignore', 'dir.ts/file']) {
      expect(languagesOf([path])).toEqual(new Set());
    }
  });

  it('deduplicates languages and returns them in doc order', () => {
    expect([...languagesOf(['c.py', 'a.ts', 'b.tsx', 'README.md'])]).toEqual([
      'TypeScript',
      'Python',
    ]);
  });
});
