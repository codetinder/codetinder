import { type AskId, AskIdSchema, type RoundId, RoundIdSchema } from '@codetinder/api';
import { BadRequestError, ConflictError } from '@codetinder/api/github';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { type LearnAsk, LearnAskSchema, learnState } from '../learn-ask';
import { LostRaceError, untilRaceWon } from './lost-race';
import type { SwipesMethods } from './swipes';

export type LearnMethods = {
  /**
   * Records a Done: freezes the round's swipes as a new ask, unless a run has learned these very
   * swipes or is learning them.
   */
  readonly recordDone: (done: {
    readonly roundId: RoundId;
    readonly headSha: string;
  }) => Effect.Effect<LearnAsk, BadRequestError | ConflictError>;
  /**
   * Writes `change` of the round's ask, if `askId` is still its latest. None when a newer Done
   * replaced it; a change that answers `undefined` leaves it as it is.
   */
  readonly updateLearnAsk: (update: {
    readonly roundId: RoundId;
    readonly askId: AskId;
    readonly change: (ask: LearnAsk, nowMs: number) => LearnAsk | undefined;
  }) => Effect.Effect<Option.Option<LearnAsk>>;
};

const LearnAskJsonSchema = Schema.fromJsonString(LearnAskSchema);

export const learn = ({
  sql,
  listSwipes,
}: { readonly sql: D1Client.D1Client } & Pick<SwipesMethods, 'listSwipes'>): LearnMethods => {
  const findAsk = SqlSchema.findOne({
    Request: RoundIdSchema,
    Result: Schema.Struct({ ask: Schema.NullOr(LearnAskJsonSchema), version: Schema.Int }),
    execute: roundId =>
      sql`SELECT learn_ask_json AS ask, version FROM rounds WHERE id = ${roundId}`,
  });

  const writeAsk = SqlSchema.findOneOption({
    Request: Schema.Struct({
      roundId: RoundIdSchema,
      ask: LearnAskJsonSchema,
      version: Schema.Int,
    }),
    Result: Schema.Struct({ version: Schema.Int }),
    execute: ({ roundId, ask, version }) =>
      sql`UPDATE rounds SET learn_ask_json = ${ask}, version = version + 1
          WHERE id = ${roundId} AND version = ${version}
          RETURNING version`,
  });

  const saveAsk = Effect.fnUntraced(function* (write: Parameters<typeof writeAsk>[0]) {
    const written = yield* writeAsk(write).pipe(Effect.orDie);
    if (Option.isNone(written)) return yield* new LostRaceError();
    return write.ask;
  });

  const recordOnce = Effect.fnUntraced(function* ({
    roundId,
    headSha,
  }: Parameters<LearnMethods['recordDone']>[0]) {
    const { ask, version } = yield* findAsk(roundId).pipe(Effect.orDie);
    const roundSwipes = (yield* listSwipes([roundId])).get(roundId) ?? [];
    const swipes = roundSwipes.filter(({ verdicts }) => Object.keys(verdicts).length > 0);
    if (swipes.length === 0) {
      return yield* new BadRequestError({ message: 'Swipe on at least one card first.' });
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const { _tag } = learnState({ ask: ask ?? undefined, swipes, nowMs });
    if (_tag === 'Learning') {
      return yield* new ConflictError({ message: 'CodeTinder is already learning these swipes.' });
    }
    if (_tag === 'Learned') {
      return yield* new ConflictError({ message: 'CodeTinder has already learned these swipes.' });
    }
    return yield* saveAsk({
      roundId,
      version,
      ask: {
        id: AskIdSchema.make(crypto.randomUUID()),
        swipes,
        headSha,
        askedAt: nowMs,
      },
    });
  });

  const updateOnce = Effect.fnUntraced(function* ({
    roundId,
    askId,
    change,
  }: Parameters<LearnMethods['updateLearnAsk']>[0]) {
    const { ask, version } = yield* findAsk(roundId).pipe(Effect.orDie);
    if (ask?.id !== askId) return Option.none();
    const changed = change(ask, yield* Clock.currentTimeMillis);
    if (changed === undefined) return Option.some(ask);
    return Option.some(yield* saveAsk({ roundId, version, ask: changed }));
  });

  return {
    recordDone: Effect.fn('RoundStore.recordDone')(done => untilRaceWon(recordOnce(done))),
    updateLearnAsk: Effect.fn('RoundStore.updateLearnAsk')(update =>
      untilRaceWon(updateOnce(update)),
    ),
  };
};
