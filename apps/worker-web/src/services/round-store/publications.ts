import { type AskId, AskIdSchema, type RoundId, RoundIdSchema } from '@codetinder/api';
import { CiLearnProposeSuccessSchema } from '@codetinder/api/github';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';

/** How long an unfinished reservation holds off a racing writer before a retry may take over. */
const RESERVATION_LEASE_MS = Duration.toMillis(Duration.minutes(5));

/** What one ask put on GitHub. */
const PublicationKeySchema = Schema.Struct({
  roundId: RoundIdSchema,
  askId: AskIdSchema,
  kind: Schema.Literal('learn'),
});
export type PublicationKey = {
  readonly roundId: RoundId;
  readonly askId: AskId;
  readonly kind: 'learn';
};

export type Publication = typeof CiLearnProposeSuccessSchema.Type;

export type PublicationReservation =
  | { readonly _tag: 'Reserved'; readonly leaseMs: number }
  | { readonly _tag: 'Published'; readonly result: Publication }
  | { readonly _tag: 'InProgress' };

export type PublicationsMethods = {
  /** What was published, when publishing it finished. */
  readonly findPublication: (key: PublicationKey) => Effect.Effect<Option.Option<Publication>>;
  /**
   * Acquires an exclusive reservation for publishing `key`, returns the finished publication if an
   * earlier attempt already completed, or reports `InProgress` while a live writer holds the lease.
   */
  readonly reservePublication: (key: PublicationKey) => Effect.Effect<PublicationReservation>;
  readonly completePublication: (
    publication: PublicationKey & { readonly leaseMs: number; readonly result: Publication },
  ) => Effect.Effect<void>;
  readonly releasePublication: (
    publication: PublicationKey & { readonly leaseMs: number },
  ) => Effect.Effect<void>;
};

const ResultJsonSchema = Schema.fromJsonString(CiLearnProposeSuccessSchema);

const PublicationRowSchema = Schema.Struct({
  status: Schema.Literals(['reserved', 'published']),
  result: Schema.NullOr(ResultJsonSchema),
  createdAt: Schema.Int,
});

export const publications = ({ sql }: { readonly sql: D1Client.D1Client }): PublicationsMethods => {
  const selectRow = SqlSchema.findOneOption({
    Request: PublicationKeySchema,
    Result: PublicationRowSchema,
    execute: ({ roundId, askId, kind }) =>
      sql`SELECT status, result_json AS result, created_at FROM publications
          WHERE round_id = ${roundId} AND ask_id = ${askId} AND kind = ${kind}`,
  });

  const findPublication = Effect.fn('RoundStore.findPublication')((key: PublicationKey) =>
    selectRow(key).pipe(
      Effect.orDie,
      Effect.map(
        Option.flatMap(({ status, result }) =>
          status === 'published' && result !== null ? Option.some(result) : Option.none(),
        ),
      ),
    ),
  );

  return {
    findPublication,
    reservePublication: Effect.fn('RoundStore.reservePublication')(function* (key) {
      const nowMs = yield* Clock.currentTimeMillis;
      const inserted =
        yield* sql`INSERT INTO publications (round_id, ask_id, kind, status, created_at)
          VALUES (${key.roundId}, ${key.askId}, ${key.kind}, 'reserved', ${nowMs})
          ON CONFLICT DO NOTHING
          RETURNING created_at`;
      if (inserted.length > 0) return { _tag: 'Reserved' as const, leaseMs: nowMs };

      const existing = yield* selectRow(key);
      if (Option.isNone(existing)) return { _tag: 'InProgress' as const };
      const { status, result, createdAt } = existing.value;
      if (status === 'published' && result !== null) return { _tag: 'Published' as const, result };
      if (nowMs - createdAt < RESERVATION_LEASE_MS) return { _tag: 'InProgress' as const };

      const taken = yield* sql`UPDATE publications
          SET created_at = ${nowMs}
          WHERE round_id = ${key.roundId} AND ask_id = ${key.askId} AND kind = ${key.kind}
            AND status = 'reserved' AND created_at = ${createdAt}
          RETURNING created_at`;
      return taken.length > 0
        ? { _tag: 'Reserved' as const, leaseMs: nowMs }
        : { _tag: 'InProgress' as const };
    }, Effect.orDie),
    completePublication: Effect.fn('RoundStore.completePublication')(function* ({
      roundId,
      askId,
      kind,
      leaseMs,
      result,
    }) {
      const resultJson = yield* Schema.encodeEffect(ResultJsonSchema)(result);
      yield* sql`UPDATE publications SET status = 'published', result_json = ${resultJson}
          WHERE round_id = ${roundId} AND ask_id = ${askId} AND kind = ${kind}
            AND status = 'reserved' AND created_at = ${leaseMs}`;
    }, Effect.orDie),
    releasePublication: Effect.fn('RoundStore.releasePublication')(function* ({
      roundId,
      askId,
      kind,
      leaseMs,
    }) {
      yield* sql`DELETE FROM publications
          WHERE round_id = ${roundId} AND ask_id = ${askId} AND kind = ${kind}
            AND status = 'reserved' AND created_at = ${leaseMs}`;
    }, Effect.orDie),
  };
};
