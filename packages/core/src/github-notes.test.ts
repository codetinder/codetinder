import { describe, expect, it } from 'vitest';
import { githubSkippedNote } from './github-notes';

describe('github notes', () => {
  it('renders a skipped note with marker and command output details', () => {
    const body = githubSkippedNote({
      tone: 'plain',
      headSha: 'a'.repeat(40),
      reason: 'tests failed before any change',
      environment: {
        stage: 'tests',
        diagnosis: { _tag: 'Unknown' },
        command: 'pnpm test',
        exitCode: 1,
        outputTail: `FAIL ${['https://', 'user', ':tok@example.com/pkg'].join('')}`,
      },
    });
    expect(body).toContain(`<!-- codetinder:skip:${'a'.repeat(40)} -->`);
    expect(body).not.toContain('user:tok@');
    expect(body).toContain('***@');
  });
});
