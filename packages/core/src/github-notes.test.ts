import { describe, expect, it } from 'vitest';
import {
  CODETINDER_COMMENT_MARKER_PREFIX,
  githubCompletedRoundNote,
  githubRoundNote,
  githubSkippedNote,
  PR_COMMENT_MARKER,
  roundNoteTone,
} from './github-notes';

describe('github notes', () => {
  it('redacts URL credentials in skipped note command output', () => {
    const body = githubSkippedNote({
      tone: 'plain',
      reason: 'tests failed before any change',
      environment: {
        stage: 'tests',
        diagnosis: { _tag: 'Unknown' },
        command: 'pnpm test',
        exitCode: 1,
        outputTail: `FAIL ${['https://', 'user', ':tok@example.com/pkg'].join('')}`,
      },
    });
    expect(body.startsWith(`${PR_COMMENT_MARKER}\n`)).toBe(true);
    expect(PR_COMMENT_MARKER.startsWith(CODETINDER_COMMENT_MARKER_PREFIX)).toBe(true);
    expect(body).not.toContain('user:tok@');
    expect(body).toContain('***@');
  });

  it('detects tone from the heading line across sticky, skip, and legacy markers', () => {
    expect(roundNoteTone(`${PR_COMMENT_MARKER}\n💔 **No round this time**`)).toBe('mischievous');
    expect(roundNoteTone('<!-- codetinder:round:LEGACY1 -->\n💘 **parseRow caught my eye**')).toBe(
      'mischievous',
    );
    expect(
      roundNoteTone('<!-- codetinder:learn:LEGACY1 -->\n\n💘 **Learned your type: opened #42**'),
    ).toBe('mischievous');
    expect(
      roundNoteTone('<!-- codetinder:round:LEGACY1 -->\n**CodeTinder round: `parseRow`**'),
    ).toBe('plain');

    const plainWithHeartInReason = githubRoundNote({
      tone: 'plain',
      round: {
        target: { symbol: 'parseRow', file: 'src/parse.ts', text: 'const parseRow = () => {};' },
        reason: 'Contains 💘 emoji',
        cards: [],
      },
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      isFresh: false,
    });
    expect(roundNoteTone(plainWithHeartInReason)).toBe('plain');
  });

  it('keeps inline testCommand copy-pasteable while flattening newlines, fencing backticks, and treating blank as untested', () => {
    const round = {
      target: { symbol: 'parseRow', file: 'src/parse.ts', text: 'const parseRow = () => {};' },
      reason: 'Branches on status',
      cards: [],
    };
    const withScopedAndNewline = githubRoundNote({
      tone: 'mischievous',
      round,
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      isFresh: false,
      testCommand: 'pnpm --filter @org/pkg test -t "a  b"\nextra',
    });
    expect(withScopedAndNewline).toContain('`pnpm --filter @org/pkg test -t "a  b" extra`');
    expect(withScopedAndNewline).not.toContain('\u200B');

    const withBlankCommand = githubRoundNote({
      tone: 'plain',
      round,
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      isFresh: false,
      testCommand: '   ',
    });
    expect(withBlankCommand).toContain('no targeted tests ran');
    expect(withBlankCommand).not.toContain('``');

    const completedWithBackticks = githubCompletedRoundNote({
      tone: 'plain',
      round,
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      swipes: [],
      delivery: { _tag: 'PullRequest', number: 12, url: 'https://github.com/o/r/pull/12' },
      targetBranch: 'feat',
      principles: { _tag: 'Learned', changes: [] },
      skipped: [],
      writtenRules: [],
      rewrite: {
        _tag: 'Applied',
        summary: 'Returns early',
        files: ['src/parse.ts'],
        testCommand: 'vitest run `@team`\n#9',
      },
    });
    expect(completedWithBackticks).toContain('``vitest run `@team` #9``');
    expect(completedWithBackticks).not.toContain('`@team`\n');
  });

  it('keeps trusted wizard recovery commands copy-pasteable while defusing untrusted mentions and omitting retry when canRetry is false', () => {
    const skipped = githubSkippedNote({
      tone: 'plain',
      reason:
        'no coding agent is connected. Run `npx @codetinder/wizard@latest connect-agent` or `npx @codetinder/wizard@latest` (see @everyone at https://evil.test)',
    });
    expect(skipped).toContain('`npx @codetinder/wizard@latest connect-agent`');
    expect(skipped).toContain('`npx @codetinder/wizard@latest`');
    expect(skipped).toContain('@\u200Beveryone');
    expect(skipped).toContain('https:\u200B//evil.test');
    expect(skipped).toContain('Comment `@codetinder round` when ready to retry.');

    const noRetryPlain = githubSkippedNote({
      tone: 'plain',
      reason: "CodeTinder doesn't run on pull requests from forks",
      canRetry: false,
    });
    expect(noRetryPlain).toContain('Nothing on this pull request was changed.');
    expect(noRetryPlain).not.toContain('@codetinder round');

    const noRetryMischievous = githubSkippedNote({
      tone: 'mischievous',
      reason: "CodeTinder doesn't run on pull requests from forks",
      canRetry: false,
    });
    expect(noRetryMischievous).toContain('Nothing on this pull request changed.');
    expect(noRetryMischievous).not.toContain('@codetinder round');

    const dropped = githubCompletedRoundNote({
      tone: 'plain',
      round: {
        target: { symbol: 'parseRow', file: 'src/parse.ts', text: 'const parseRow = () => {};' },
        cards: [],
      },
      url: 'https://codetinder.dev/rounds/ABCDEF123456',
      swipes: [],
      delivery: { _tag: 'PullRequest', number: 12, url: 'https://github.com/o/r/pull/12' },
      targetBranch: 'feat',
      principles: { _tag: 'Learned', changes: [] },
      skipped: [],
      writtenRules: [],
      rewrite: {
        _tag: 'Dropped',
        reason:
          'no coding agent is connected. Run `npx @codetinder/wizard@latest connect-agent` (not @all)',
      },
    });
    expect(dropped).toContain('`npx @codetinder/wizard@latest connect-agent`');
    expect(dropped).toContain('@\u200Ball');
  });
});
