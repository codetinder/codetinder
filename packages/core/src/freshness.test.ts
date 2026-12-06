import { describe, expect, it } from 'vitest';
import { withinFreshnessBudget } from './freshness';

const onQuestion = (id: string, operation = `Change for ${id}`) => ({
  operation,
  principle: { id },
});

const ages = (byId: Record<string, number | null>) =>
  Object.entries(byId).map(([id, roundsSinceJudged]) => ({ id, roundsSinceJudged }));

const idsOf = (cards: readonly { principle: { id: string } }[]) =>
  cards.map(({ principle }) => principle.id);

describe('withinFreshnessBudget', () => {
  it('keeps every card when none rests', () => {
    const cards = ['a', 'b', 'c', 'd'].map(id => onQuestion(id));
    expect(withinFreshnessBudget(cards, ages({ a: 3, b: 9, c: null })).removed).toEqual([]);
  });

  it('takes a new id and a question not judged lately as eligible', () => {
    const cards = ['new', 'lately', 'old', 'r1', 'r2', 'r3'].map(id => onQuestion(id));
    const { kept, removed } = withinFreshnessBudget(
      cards,
      ages({ lately: null, old: 3, r1: 0, r2: 1, r3: 2 }),
    );
    // Three eligible cards allow three resting ones.
    expect(idsOf(removed)).toEqual([]);
    expect(kept).toHaveLength(6);
  });

  it('holds the resting cards to as many as the eligible ones, 2 against 1 removing one', () => {
    const cards = ['r1', 'e1', 'r2'].map(id => onQuestion(id));
    const { kept, removed } = withinFreshnessBudget(cards, ages({ r1: 1, e1: 3, r2: 2 }));
    expect(idsOf(removed)).toEqual(['r1']);
    expect(idsOf(kept)).toEqual(['e1', 'r2']);
  });

  it('is the age boundary that decides: an age of 2 rests, an age of 3 does not', () => {
    const cards = ['x', 'y', 'z'].map(id => onQuestion(id));
    expect(idsOf(withinFreshnessBudget(cards, ages({ x: 2, y: 2, z: 3 })).removed)).toEqual(['y']);
    expect(idsOf(withinFreshnessBudget(cards, ages({ x: 3, y: 3, z: 3 })).removed)).toEqual([]);
  });

  it('removes the most recently judged first, and keeps the order of the rest', () => {
    const crowded = ['old', 'newest', 'e1', 'mid'].map(id => onQuestion(id));
    const { kept, removed } = withinFreshnessBudget(crowded, ages({ old: 2, newest: 0, mid: 1 }));
    expect(idsOf(removed)).toEqual(['newest', 'mid']);
    expect(idsOf(kept)).toEqual(['old', 'e1']);
  });

  it('removes all cards of a resting round when none is eligible', () => {
    const cards = ['a', 'b'].map(id => onQuestion(id));
    expect(withinFreshnessBudget(cards, ages({ a: 0, b: 1 })).kept).toEqual([]);
  });

  it('counts a consistency pair as two cards, dropping its later half first', () => {
    const pair = [onQuestion('pair', 'Inline'), onQuestion('pair', 'Name')];
    const cards = [onQuestion('e1'), ...pair];
    const { kept, removed } = withinFreshnessBudget(cards, ages({ pair: 0 }));
    expect(removed).toEqual([pair[1]]);
    expect(kept).toEqual([cards[0], pair[0]]);
  });
});
