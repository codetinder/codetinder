import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { LearnAnswerSchema, learnTask } from './learn-task';
import type { Principle } from './principles';
import type { Card, Round } from './round';
import { tallyVerdicts, type Verdicts } from './swipes';
import { renderTask } from './tasks';

const principles: Principle[] = [
  { id: 'early-returns', section: 'General', strength: 'strong', statement: 'Return early.' },
];

const c1: Card = {
  id: 'c1',
  operation: 'Function Declaration to Arrow Function',
  change: 'Turned the declaration into an arrow function.',
  principle: { id: 'arrow-functions', statement: 'Write functions as arrow functions.' },
  stance: 'supports',
  kind: 'explore',
  after: 'const f = () => 1;',
};

const round: Round = {
  version: 2,
  target: { file: 'src/f.ts', symbol: 'f', text: 'function f() { return 1; }' },
  reason: 'It branches.',
  context: [],
  imports: [],
  cards: [c1],
};

const swipes = (verdicts: Verdicts) => [{ verdicts }];

describe('learnTask', () => {
  const learn = (overrides: Partial<Parameters<typeof learnTask>[0]> = {}) =>
    renderTask(
      learnTask({
        current: { _tag: 'Parsed', principles, isNormalised: true },
        writtenRules: [],
        round,
        tallies: tallyVerdicts(round, swipes({ c1: 'like' })),
        evidence: [],
        ...overrides,
      }),
    );

  it("shows a card's operation and change, as the developer saw them, never its principle, stance or kind", () => {
    const printed = learn({
      round: { ...round, cards: [{ ...c1, stance: 'opposes', kind: 'challenge' }] },
    });
    expect(printed).toContain(
      'Function Declaration to Arrow Function: Turned the declaration into an arrow function.',
    );
    expect(printed).not.toContain('arrow-functions');
    expect(printed).not.toContain('Write functions as arrow functions.');
    expect(printed).not.toMatch(/\b(opposes|supports|challenge|explore)\b/);
    expect(printed).not.toContain('Evidence');
  });

  it('decodes the agent answer against the operation schema', () => {
    const decode = Schema.decodeUnknownResult(LearnAnswerSchema);
    const answer = (overrides: Record<string, unknown>) =>
      decode({
        operations: [{ op: 'strengthen', id: 'early-returns' }],
        writtenRuleEdits: [],
        ...overrides,
      });
    expect(Result.isSuccess(answer({}))).toBe(true);
    expect(Result.isFailure(decode({ operations: [] }))).toBe(true);
    expect(
      Result.isFailure(answer({ operations: [{ op: 'strengthen', id: 'Early Returns' }] })),
    ).toBe(true);
    expect(
      Result.isFailure(
        answer({ operations: [{ op: 'add', id: 'x', section: 'Haskell', statement: 'X.' }] }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        answer({ operations: [{ op: 'merge', id: 'early-returns', merged: [], statement: 'X.' }] }),
      ),
    ).toBe(true);
    expect(Result.isSuccess(answer({ converted: principles }))).toBe(true);
    const ruleEdit = {
      path: 'CONTRIBUTING.md',
      rule: 'Always write else.',
      replacement: '',
      principleId: 'early-returns',
    };
    expect(Result.isSuccess(answer({ writtenRuleEdits: [ruleEdit] }))).toBe(true);
    expect(
      Result.isFailure(answer({ writtenRuleEdits: [{ ...ruleEdit, path: 'src/f.ts' }] })),
    ).toBe(true);
  });
});
