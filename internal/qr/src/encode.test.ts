import { describe, expect, it } from 'vitest';
import { generateQrMatrix } from './index.ts';

describe('generateQrMatrix', () => {
  it('produces a square boolean matrix', () => {
    const matrix = generateQrMatrix('test');
    expect(matrix.length).toBeGreaterThan(0);
    for (const row of matrix) {
      expect(row.length).toBe(matrix.length);
    }
  });

  it('contains boolean values', () => {
    const matrix = generateQrMatrix('hello');
    for (const row of matrix) {
      for (const cell of row) {
        expect(typeof cell).toBe('boolean');
      }
    }
  });
});
