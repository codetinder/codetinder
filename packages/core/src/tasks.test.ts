import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { fence } from './fence';
import type { Principle } from './principles';
import { RewriteAnswerSchema, renderTask, rewriteTask } from './tasks';

const principles: Principle[] = [
  { id: 'early-returns', section: 'General', strength: 'strong', statement: 'Return early.' },
];

const languagePrinciples: Principle[] = [
  ...principles,
  { id: 'readonly-fields', section: 'TypeScript', strength: 'moderate', statement: 'Readonly.' },
  { id: 'comprehensions', section: 'Python', strength: 'tentative', statement: 'Comprehend.' },
];

const mergeRequestFiles = ['src/f.ts', 'README.md'];

const sampleDiff = 'diff --git a/src/f.ts b/src/f.ts\n+function f() { return 1; }';

describe('rewriteTask', () => {
  it('shows the diff and the principles', () => {
    const printed = renderTask(
      rewriteTask({ mergeRequestIid: 3, diff: sampleDiff, mergeRequestFiles, principles }),
    );
    expect(printed).toContain('## The diff');
    expect(printed).toContain(sampleDiff);
    expect(printed).toContain('- early-returns (strong): Return early.');
    expect(printed).toContain('# Rewrite merge request !3');
  });

  it('uses pull request wording and #N reference on GitHub', () => {
    const printed = renderTask(
      rewriteTask({
        mergeRequestIid: 9,
        diff: sampleDiff,
        mergeRequestFiles,
        principles,
        platform: 'github',
      }),
    );
    expect(printed).toContain('# Rewrite pull request #9');
    expect(printed).toContain("The pull request's head branch is checked out.");
    expect(printed).toContain('Touch only code the pull request adds or changes');
    expect(printed).toContain('reports the result in the pull request comment.');
    expect(printed.toLowerCase()).not.toContain('merge request');
    expect(printed).not.toContain('!9');
  });

  it("shows only the General principles and the sections of the merge request's languages", () => {
    const printed = renderTask(
      rewriteTask({
        mergeRequestIid: 3,
        diff: sampleDiff,
        mergeRequestFiles: ['app/main.py'],
        principles: languagePrinciples,
      }),
    );
    expect(printed).toContain('### General\n\n- early-returns (strong): Return early.');
    expect(printed).toContain('### Python\n\n- comprehensions (tentative): Comprehend.');
    expect(printed).not.toContain('readonly-fields');
  });

  it('says nothing of a previous rewrite the first time', () => {
    const printed = renderTask(
      rewriteTask({ mergeRequestIid: 3, diff: sampleDiff, mergeRequestFiles, principles }),
    );
    expect(printed).not.toContain('previous rewrite');
  });

  it('includes the fenced failed test output alongside principles on retry', () => {
    const output = 'FAIL src/f.test.ts\n  expected 1, got 2';
    const printed = renderTask(
      rewriteTask({
        mergeRequestIid: 3,
        diff: sampleDiff,
        mergeRequestFiles,
        principles,
        previousFailure: output,
      }),
    );
    const [, retry] = printed.split('## The previous rewrite failed the tests');
    if (retry === undefined) throw new Error('expected retry section');
    expect(retry).toContain(fence(output));
    expect(printed).toContain('- early-returns (strong): Return early.');
  });

  it('decodes the agent report', () => {
    const decode = Schema.decodeUnknownResult(RewriteAnswerSchema);
    expect(
      Result.isSuccess(decode({ summary: 'Early returns.', appliedPrincipleIds: ['a'] })),
    ).toBe(true);
    expect(Result.isFailure(decode({ summary: '', appliedPrincipleIds: [] }))).toBe(true);
  });
});
