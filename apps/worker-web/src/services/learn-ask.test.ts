import { AskIdSchema } from '@codetinder/api';
import { describe, expect, it } from 'vitest';
import { type DeveloperSwipes, type LearnAsk, learnState } from './learn-ask';

const MINUTE = 60_000;
const askId = AskIdSchema.make('cccccccc-0000-4000-8000-000000000000');
const url = 'https://github.com/acme/web/actions/runs/1';

const by = (userId: number, verdicts: DeveloperSwipes['verdicts']): DeveloperSwipes => ({
  userId: `gh:${userId}`,
  username: `user-${userId}`,
  verdicts,
  updatedAt: 0,
});

const swipes = [by(1, { c1: 'like', c2: 'dislike' }), by(2, { c1: 'dislike' })];

const ask = (changes: Partial<LearnAsk> = {}): LearnAsk => ({
  id: askId,
  swipes,
  headSha: 'a'.repeat(40),
  askedAt: 0,
  ...changes,
});

const stateAt = (minutes: number, changes: Partial<LearnAsk> = {}) =>
  learnState({ ask: ask(changes), swipes, nowMs: minutes * MINUTE });

describe('learnState', () => {
  it('is NotLearned before any Done, and once a swipe changed', () => {
    const notLearned = { _tag: 'NotLearned' };
    expect(learnState({ ask: undefined, swipes, nowMs: 0 })).toEqual(notLearned);
    const changed = [by(1, { c1: 'like', c2: 'like' }), by(2, { c1: 'dislike' })];
    expect(learnState({ ask: ask(), swipes: changed, nowMs: 0 })).toEqual(notLearned);
  });

  it('knows equal swipes whatever their order, and someone who took theirs all back', () => {
    const reordered = [by(3, {}), by(2, { c1: 'dislike' }), by(1, { c2: 'dislike', c1: 'like' })];
    expect(learnState({ ask: ask(), swipes: reordered, nowMs: 0 })._tag).toBe('Learning');
  });

  it('waits five minutes for a run GitHub never confirmed, and fifty for one it started', () => {
    expect(stateAt(4)).toEqual({ _tag: 'Learning', askId });
    expect(stateAt(5)).toEqual({ _tag: 'Unfinished', askId, reason: 'NotStarted' });
    const queued = { workflowRunUrl: url };
    expect(stateAt(49, queued)).toEqual({ _tag: 'Learning', askId, workflowRunUrl: url });
    expect(stateAt(50, queued)).toMatchObject({ reason: 'NotStarted', workflowRunUrl: url });
  });

  it('gives a started run fifty minutes of its own', () => {
    const started = { startedAt: 40 * MINUTE };
    expect(stateAt(89, started)._tag).toBe('Learning');
    expect(stateAt(90, started)).toMatchObject({ _tag: 'Unfinished', reason: 'Stalled' });
  });

  it('says how a run ended', () => {
    const deliveryUrl = 'https://github.com/acme/web/pull/6';
    expect(stateAt(500, { ended: { _tag: 'Finished', deliveryUrl } })).toEqual({
      _tag: 'Learned',
      deliveryUrl,
    });
    expect(stateAt(1, { ended: { _tag: 'Failed', message: 'The agent crashed.' } })).toEqual({
      _tag: 'Unfinished',
      askId,
      reason: 'Failed',
      message: 'The agent crashed.',
    });
  });
});
