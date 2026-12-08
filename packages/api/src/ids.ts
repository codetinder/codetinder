import * as Schema from 'effect/Schema';

/** A git commit's id, SHA-1 or SHA-256, in lowercase hex. */
export const CommitShaSchema = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
);

/**
 * One CI run, named by the run itself (a random UUID), so a claim knows its owner: the owner's
 * repeated requests after a lost answer are answered as the first was, anyone else's refused.
 */
export const RunIdSchema = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
export type RunId = typeof RunIdSchema.Type;

/** One Done's ask to learn a round's swipes, named by the server (a random UUID). */
export const AskIdSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)),
  Schema.brand('AskId'),
);
export type AskId = typeof AskIdSchema.Type;

/** How many of a repository's rounds before a round its evidence is worked out from. */
export const EVIDENCE_ROUNDS = 50;
