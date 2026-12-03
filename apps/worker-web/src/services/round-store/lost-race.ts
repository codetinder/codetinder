import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

/** Another request wrote the row between this one's read and its write. */
export class LostRaceError extends Schema.TaggedError<LostRaceError>()('LostRaceError', {}) {}

/** Reads and decides again on what won the race. Losing it five times running is a fault. */
export const untilRaceWon = <A, E>(attempt: Effect.Effect<A, E | LostRaceError>) =>
  attempt.pipe(
    Effect.retry({ times: 5, while: error => error instanceof LostRaceError }),
    Effect.catchIf(
      error => error instanceof LostRaceError,
      error => Effect.die(error),
    ),
  );
