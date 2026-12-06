import { describe, expect, it } from 'vitest';
import {
  githubCompletedRoundNote,
  githubLearnNote,
  githubRoundNote,
  githubSkippedNote,
  learnCommentMarker,
  roundCommentMarker,
  roundNoteTone,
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

  it.each([
    [
      'Destructured the options parameter with a ternary expression.',
      'Rewrote `src/a.ts` to match (destructured the options parameter with a ternary expression). Verified with `pnpm test`.',
      'Rewrote `src/a.ts`: Destructured the options parameter with a ternary expression. Passed `pnpm test`.',
    ],
    [
      'Simplified the guard clause!',
      'Rewrote `src/a.ts` to match (simplified the guard clause). Verified with `pnpm test`.',
      'Rewrote `src/a.ts`: Simplified the guard clause! Passed `pnpm test`.',
    ],
    [
      'Extracted lookup table',
      'Rewrote `src/a.ts` to match (extracted lookup table). Verified with `pnpm test`.',
      'Rewrote `src/a.ts`: Extracted lookup table. Passed `pnpm test`.',
    ],
    [
      'HTTP client now returns early.',
      'Rewrote `src/a.ts` to match (HTTP client now returns early). Verified with `pnpm test`.',
      'Rewrote `src/a.ts`: HTTP client now returns early. Passed `pnpm test`.',
    ],
  ])(
    'formats rewrite summary "%s" cleanly without double periods or awkward casing',
    (summary, expectedMischievous, expectedPlain) => {
      const common = {
        askId: 'ask-2',
        principles: { _tag: 'Learned' as const, changes: [] },
        skipped: [],
        writtenRules: [],
        rewrite: {
          _tag: 'Applied' as const,
          summary,
          files: ['src/a.ts'],
          testCommand: 'pnpm test',
        },
        delivery: {
          _tag: 'PullRequest' as const,
          number: 9,
          url: 'https://github.com/acme/app/pull/9',
        },
        targetBranch: 'main',
      };
      expect(githubLearnNote({ ...common, tone: 'mischievous' })).toContain(expectedMischievous);
      expect(githubLearnNote({ ...common, tone: 'plain' })).toContain(expectedPlain);
    },
  );

  it('normalizes dropped rewrite reason inside parentheses', () => {
    const body = githubLearnNote({
      tone: 'mischievous',
      askId: 'ask-3',
      principles: { _tag: 'Learned', changes: [] },
      skipped: [],
      writtenRules: [],
      rewrite: { _tag: 'Dropped', reason: 'The format command failed (exit 2).' },
      delivery: { _tag: 'Pushed', sha: '1234567890abcdef' },
      targetBranch: 'feature/x',
    });
    expect(body).toContain(
      'Skipped the code rewrite (the format command failed (exit 2)), but kept your learned principles.',
    );
  });

  it('renders a completed round note for both tones and detects tone from round comments', () => {
    const sampleCard = (id: string) => ({
      id,
      after: 'const parseRow = () => 1;',
      operation: 'Guard clause',
      change: 'Flattened nested if',
      principle: { id: 'guard-clauses', statement: 'Prefer guard clauses' },
      stance: 'supports' as const,
      kind: 'explore' as const,
    });
    const round = {
      target: { symbol: 'parseRow', file: 'src/parse.ts', text: 'const parseRow = () => {};' },
      reason: 'Clean branching function',
      cards: [sampleCard('c1'), sampleCard('c2'), sampleCard('c3')],
    };
    const url = 'https://codetinder.dev/rounds/ABCDEF123456';
    const swipes = [{ verdicts: { c1: 'like' as const, c2: 'dislike' as const } }];

    const mischievousPr = githubCompletedRoundNote({
      tone: 'mischievous',
      roundId: 'ABCDEF123456',
      round,
      url,
      swipes,
      delivery: { _tag: 'PullRequest', number: 42, url: 'https://github.com/acme/app/pull/42' },
    });
    expect(mischievousPr).toContain(roundCommentMarker('ABCDEF123456'));
    expect(mischievousPr).toContain('💘 **Round learned: `parseRow`** · `src/parse.ts`');
    expect(mischievousPr).toContain('2/3 cards swiped (1 like, 1 dislike).');
    expect(mischievousPr).toContain('**[#42](https://github.com/acme/app/pull/42)**');
    expect(mischievousPr).toContain(`[View round →](${url})`);
    expect(mischievousPr).toContain('`@codetinder round`');
    expect(mischievousPr).not.toContain('Swipe on the round');
    expect(mischievousPr).not.toContain('qr.png');
    expect(roundNoteTone(mischievousPr)).toBe('mischievous');

    const plainNoChange = githubCompletedRoundNote({
      tone: 'plain',
      roundId: 'ABCDEF123456',
      round,
      url,
      swipes,
    });
    expect(plainNoChange).toContain('**CodeTinder round learned: `parseRow`** · `src/parse.ts`');
    expect(plainNoChange).toContain('No changes needed; principles and code already matched.');
    expect(plainNoChange).toContain(`[View round →](${url})`);
    expect(plainNoChange).toContain('`@codetinder round`');
    expect(roundNoteTone(plainNoChange)).toBe('plain');

    const plainWithHeartInReason = githubRoundNote({
      tone: 'plain',
      roundId: 'ABCDEF123456',
      round: { ...round, reason: 'Contains 💘 emoji' },
      url,
      isFresh: false,
    });
    expect(roundNoteTone(plainWithHeartInReason)).toBe('plain');
  });
});
