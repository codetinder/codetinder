import { type GitHubLearnState, GitHubLearnStateSchema } from '@codetinder/api/github';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { doneState, learnLine, sentLine } from './doneState';

const decode = Schema.decodeUnknownSync(GitHubLearnStateSchema);
const askId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const learning = decode({ _tag: 'Learning', askId });
const learned = decode({ _tag: 'Learned' });
const unfinished = (reason: 'NotStarted' | 'Stalled' | 'Failed') =>
  decode({ _tag: 'Unfinished', askId, reason });

const notLearned: GitHubLearnState = { _tag: 'NotLearned' };
const ready = { isSending: false, learn: notLearned, hasSwipes: true };

describe('doneState', () => {
  it('reads Done and can be pressed once the round has a swipe', () => {
    expect(doneState(ready)).toEqual({ label: 'Done', canFinish: true, hasHeart: true });
    expect(doneState({ ...ready, hasSwipes: false }).canFinish).toBe(false);
  });

  it('reads Learning… and Learned ✓, disabled, while a run learns these swipes and once it has', () => {
    expect(doneState({ ...ready, learn: learning })).toEqual({
      label: 'Learning…',
      canFinish: false,
      hasHeart: false,
    });
    expect(doneState({ ...ready, learn: learned })).toEqual({
      label: 'Learned ✓',
      canFinish: false,
      hasHeart: false,
    });
  });

  it("reads Learn again, and can be pressed, however the run didn't finish", () => {
    for (const reason of ['NotStarted', 'Stalled', 'Failed'] as const) {
      expect(doneState({ ...ready, learn: unfinished(reason) })).toEqual({
        label: 'Learn again',
        canFinish: true,
        hasHeart: true,
      });
    }
  });

  it("can be pressed when the learn state can't be read, leaving the server to decide", () => {
    expect(doneState({ ...ready, learn: undefined })).toEqual({
      label: 'Done',
      canFinish: true,
      hasHeart: true,
    });
  });

  it('reads Sending… and is disabled while Done is being sent', () => {
    expect(doneState({ ...ready, isSending: true })).toMatchObject({
      label: 'Sending…',
      canFinish: false,
    });
  });
});

describe('learnLine', () => {
  it('says where a learn stands, and what to do about one that did not finish', () => {
    expect(learnLine(learning)).toMatch(/in GitHub Actions/);
    expect(learnLine(learned)).toMatch(/has learned these swipes/);
    expect(learnLine(unfinished('Failed'))).toMatch(/workflow failed.*press Learn again/);
    expect(learnLine(unfinished('Stalled'))).toMatch(/timed out.*Press Learn again/);
    expect(learnLine(unfinished('NotStarted'))).toMatch(/didn't start.*Press Learn again/);
  });

  it('leaves swipes no Done asked for to the card', () => {
    expect(learnLine(notLearned)).toBeNull();
  });
});

describe('sentLine', () => {
  it('counts the swipes sent', () => {
    expect(sentLine({ learn: learning, swipedCount: 1 })).toContain('your 1 swipe in');
    expect(sentLine({ learn: learned, swipedCount: 6 })).toContain('your 6 swipes.');
  });

  it('reads as learning when the server is unreachable, and notes when a teammate updated swipes', () => {
    const line = sentLine({ learn: learning, swipedCount: 6 });
    expect(sentLine({ learn: undefined, swipedCount: 6 })).toBe(line);
    expect(sentLine({ learn: notLearned, swipedCount: 6 })).toMatch(/teammate updated the swipes/);
  });

  it('omits promising a rewrite when the pull request moved after the round', () => {
    const line = sentLine({ learn: learning, swipedCount: 3, isPrHeadMoved: true });
    expect(line).toContain('without rewriting the newer commits');
  });

  it('says why a run did not finish', () => {
    expect(sentLine({ learn: unfinished('Failed'), swipedCount: 6 })).toMatch(/workflow failed/);
    expect(sentLine({ learn: unfinished('Stalled'), swipedCount: 6 })).toMatch(/went quiet/);
  });
});
