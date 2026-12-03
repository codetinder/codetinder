import { type RoundId, RoundIdSchema } from '@codetinder/api';
import type { GitHubUserId } from '@codetinder/api/github';
import { type Verdicts, VerdictsSchema } from '@codetinder/core';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { type DeveloperSwipes, DeveloperSwipesSchema } from '../learn-ask';

export type SwipesMethods = {
  /** Replaces the developer's verdicts on the round. */
  readonly putSwipes: (swipes: {
    readonly roundId: RoundId;
    readonly userId: GitHubUserId;
    readonly username: string;
    readonly verdicts: Verdicts;
  }) => Effect.Effect<void>;
  /** The swipes of each round asked for, by its id; a round nobody swiped has none. At most 100. */
  readonly listSwipes: (
    roundIds: readonly RoundId[],
  ) => Effect.Effect<ReadonlyMap<RoundId, readonly DeveloperSwipes[]>>;
};

const VerdictsJsonSchema = Schema.fromJsonString(VerdictsSchema);

export const swipes = ({ sql }: { readonly sql: D1Client.D1Client }): SwipesMethods => {
  const selectSwipes = SqlSchema.findAll({
    Request: Schema.Array(RoundIdSchema),
    Result: Schema.Struct({
      ...DeveloperSwipesSchema.fields,
      roundId: RoundIdSchema,
      verdicts: VerdictsJsonSchema,
    }),
    execute: roundIds =>
      sql`SELECT round_id, user_id, username, verdicts_json AS verdicts, updated_at
          FROM swipes WHERE round_id IN ${sql.in(roundIds)} ORDER BY user_id`,
  });

  return {
    putSwipes: Effect.fn('RoundStore.putSwipes')(function* ({
      roundId,
      userId,
      username,
      verdicts,
    }) {
      const nowMs = yield* Clock.currentTimeMillis;
      const verdictsJson = yield* Schema.encodeEffect(VerdictsJsonSchema)(verdicts).pipe(
        Effect.orDie,
      );
      yield* sql`INSERT INTO swipes (round_id, user_id, username, verdicts_json, updated_at)
          VALUES (${roundId}, ${userId}, ${username}, ${verdictsJson}, ${nowMs})
          ON CONFLICT (round_id, user_id) DO UPDATE SET username = excluded.username,
            verdicts_json = excluded.verdicts_json, updated_at = excluded.updated_at`.pipe(
        Effect.orDie,
      );
    }),
    listSwipes: Effect.fn('RoundStore.listSwipes')(function* (roundIds) {
      if (roundIds.length === 0) return new Map();
      const rows = yield* selectSwipes(roundIds).pipe(Effect.orDie);
      return new Map(
        Map.groupBy(rows, ({ roundId }) => roundId)
          .entries()
          .map(([roundId, group]) => [
            roundId,
            group.map(({ roundId: _roundId, ...developer }) => developer),
          ]),
      );
    }),
  };
};
