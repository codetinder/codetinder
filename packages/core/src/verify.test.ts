import { describe, expect, it } from 'vitest';
import { errorsIn, firstErrorIn, hasSourceErrors, parsePorcelainStatus } from './verify';

describe('hasSourceErrors / errorsIn / firstErrorIn', () => {
  const tscOutput = [
    'src/a.ts(1,2): error TS2304: Cannot find name "x".',
    'src/b.ts(3,4): error TS2322: Type mismatch.',
    'src/tsconfig.json(1,1): error TS5000: Bad config.',
  ].join('\n');

  it('detects errors in sources only', () => {
    expect(hasSourceErrors(tscOutput)).toBe(true);
    expect(hasSourceErrors('error TS5000: Bad config.')).toBe(false);
  });

  it('gives every error in a file with the text of its line, and none for a clean file', () => {
    const output = [
      'src/a.ts(2,3): error TS2448: Block-scoped variable used before its declaration.',
      'src/b.ts(1,1): error TS2322: Type mismatch.',
      'src/a.ts(3,1): error TS2304: Cannot find name "y".',
    ].join('\n');
    expect(errorsIn(output, { name: 'a.ts', text: 'const a = 1;\n  id: x,\ny;' })).toEqual([
      'error TS2448: Block-scoped variable used before its declaration.\n  at: id: x,',
      'error TS2304: Cannot find name "y".\n  at: y;',
    ]);
    expect(errorsIn(output, { name: 'c.ts', text: '' })).toEqual([]);
  });

  it('keeps the indented lines that continue an error, and only its own', () => {
    const output = [
      "src/a.ts(1,7): error TS2322: Type '{ port: string; }' is not assignable to type 'Config'.",
      "  Types of property 'port' are incompatible.",
      "    Type 'string' is not assignable to type 'number'.",
      'tsconfig.json(1,1): error TS5000: Bad config.',
      '  A continuation of the config error.',
    ].join('\n');
    expect(
      errorsIn(output, { name: 'a.ts', text: "const config: Config = { port: '1' };" }),
    ).toEqual([
      [
        "error TS2322: Type '{ port: string; }' is not assignable to type 'Config'.",
        "  Types of property 'port' are incompatible.",
        "    Type 'string' is not assignable to type 'number'.",
        "  at: const config: Config = { port: '1' };",
      ].join('\n'),
    ]);
    expect(firstErrorIn(output, 'a.ts')).toBe(
      "error TS2322: Type '{ port: string; }' is not assignable to type 'Config'.",
    );
  });

  it('returns the first error for a file without the location prefix', () => {
    expect(firstErrorIn(tscOutput, 'a.ts')).toBe('error TS2304: Cannot find name "x".');
    expect(firstErrorIn(tscOutput, 'missing.ts')).toBeUndefined();
  });
});

describe('parsePorcelainStatus', () => {
  it('reads modified, deleted and untracked paths, unquoted', () => {
    expect(
      parsePorcelainStatus(' M src/f.ts\0 D old.ts\0?? src/new file.ts\0?? src/café.ts\0'),
    ).toEqual([
      { path: 'src/f.ts', isUntracked: false },
      { path: 'old.ts', isUntracked: false },
      { path: 'src/new file.ts', isUntracked: true },
      { path: 'src/café.ts', isUntracked: true },
    ]);
  });

  it('reads a rename as its new and its old path', () => {
    expect(parsePorcelainStatus('R  src/g.ts\0src/f.ts\0 M package.json\0')).toEqual([
      { path: 'src/g.ts', isUntracked: false },
      { path: 'src/f.ts', isUntracked: false },
      { path: 'package.json', isUntracked: false },
    ]);
  });

  it('reads a clean tree as no changes', () => {
    expect(parsePorcelainStatus('')).toEqual([]);
  });
});
