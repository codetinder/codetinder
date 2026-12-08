import { type Principle, type Rule, rulesOf, type Strength, StrengthSchema } from './principles';
import type { EnvironmentFailure } from './sandbox-diagnosis';

/**
 * How one principle or exception moved between the doc as it was and the doc the learn step wrote.
 * A new exception is its principle narrowed.
 */
export type PrincipleChange =
  | { readonly _tag: 'Added'; readonly principle: Rule }
  | { readonly _tag: 'Narrowed'; readonly principle: Rule; readonly exception: Rule }
  | { readonly _tag: 'Strengthened'; readonly principle: Rule }
  | { readonly _tag: 'Weakened'; readonly principle: Rule }
  | { readonly _tag: 'Moved'; readonly principle: Rule }
  | { readonly _tag: 'Reworded'; readonly principle: Rule }
  | { readonly _tag: 'Dropped'; readonly principle: Rule };

const rank = (strength: Strength) => StrengthSchema.literals.indexOf(strength);

/** The changes from `before` to `after`, in `after`'s order, then the dropped ones. */
export const diffPrinciples = (
  before: readonly Principle[],
  after: readonly Principle[],
): PrincipleChange[] => {
  const beforeRules = rulesOf(before);
  const afterRules = rulesOf(after);
  const changed = afterRules.flatMap((rule): PrincipleChange[] => {
    const old = beforeRules.find(({ id }) => id === rule.id);
    if (old === undefined) {
      const parent = afterRules.find(({ id }) => id === rule.parentId);
      return [
        parent === undefined
          ? { _tag: 'Added', principle: rule }
          : { _tag: 'Narrowed', principle: parent, exception: rule },
      ];
    }
    // A new strength outranks a rewording; a move is named beside either.
    const change = (() => {
      if (rank(rule.strength) > rank(old.strength)) return 'Strengthened' as const;
      if (rank(rule.strength) < rank(old.strength)) return 'Weakened' as const;
      if (rule.statement !== old.statement) return 'Reworded' as const;
      return undefined;
    })();
    // An exception moves with its principle, which names the move.
    const isMoved = rule.parentId === undefined && rule.section !== old.section;
    return [
      ...(change === undefined ? [] : [{ _tag: change, principle: rule }]),
      ...(isMoved ? [{ _tag: 'Moved' as const, principle: rule }] : []),
    ];
  });
  const dropped = beforeRules
    .filter(({ id }) => !afterRules.some(rule => rule.id === id))
    .map((principle): PrincipleChange => ({ _tag: 'Dropped', principle }));
  return [...changed, ...dropped];
};

/** What the learn run did to the principles doc. */
export type PrinciplesUpdate =
  | { readonly _tag: 'Learned'; readonly changes: readonly PrincipleChange[] }
  // The doc was ours but not as render writes it (an older format, or edited by hand), so the run
  // rewrote it in the current one too.
  | { readonly _tag: 'Reformatted'; readonly changes: readonly PrincipleChange[] }
  // The doc was edited out of CodeTinder's format, so the agent converted it back as it learned.
  | { readonly _tag: 'Converted'; readonly principles: readonly Principle[] };

/** What happened to the rewrite of the pull request's code. */
export type RewriteOutcome =
  | {
      readonly _tag: 'Applied';
      readonly summary: string;
      readonly files: readonly string[];
      /** The test command that passed on the rewrite, when one ran. */
      readonly testCommand?: string;
    }
  // The code already follows the principles, or the agent changed nothing.
  | { readonly _tag: 'Unchanged' }
  // Failed the tests twice, or never came: the principles are proposed without it. When the
  // install or the tests failed before any change too, the environment is to blame, and says why.
  | {
      readonly _tag: 'Dropped';
      readonly reason: string;
      readonly environment?: EnvironmentFailure;
    };
