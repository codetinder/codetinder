import { describe, expect, it } from 'vitest';
import {
  githubLearnNote,
  githubRoundNote,
  githubSkippedNote,
  learnCommentMarker,
  roundCommentMarker,
} from './github-notes';

describe('github notes', () => {
  it('renders a round note with HTML img QR and @codetinder round command', () => {
    const body = githubRoundNote({
      tone: 'mischievous',
      roundId: 'ABCDEF123456',
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      isFresh: false,
      eligibleCards: 4,
      round: {
        target: { symbol: 'parseRow', file: 'src/parse.ts', text: 'const parseRow = () => {};' },
        reason: 'Clean branching function',
        cards: [
          {
            id: 'card-1',
            after: 'const parseRow = () => 1;',
            operation: 'Guard clause',
            change: 'Flattened nested if',
            principle: {
              id: 'guard-clauses',
              statement: 'Prefer guard clauses',
            },
            stance: 'supports',
            kind: 'explore',
          },
        ],
      },
    });
    expect(body).toContain(roundCommentMarker('ABCDEF123456'));
    expect(body).toContain('<img src="https://codetinder.dev/rounds/ABCDEF123456/qr.svg"');
    expect(body).toContain('`@codetinder round`');
    expect(body).not.toContain('{width=140');
  });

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

  it('renders a learn note with PR link and marker', () => {
    const body = githubLearnNote({
      tone: 'mischievous',
      askId: 'ask-1',
      principles: { _tag: 'Learned', changes: [] },
      skipped: [],
      writtenRules: [],
      rewrite: { _tag: 'Unchanged' },
      delivery: {
        _tag: 'PullRequest',
        number: 42,
        url: 'https://github.com/acme/app/pull/42',
      },
      targetBranch: 'feature/x',
    });
    expect(body).toContain(learnCommentMarker('ask-1'));
    expect(body).toContain('#42');
    expect(body).toContain('into `feature/x` to accept');
  });
});
