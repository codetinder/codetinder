/** `/api/rounds` (`BrowserRounds`). */
import { CurrentSessionUser, GitHubApi } from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import { BrowserRounds } from '../../services/browser-rounds';

export const RoundsHandlers = HttpApiBuilder.group(
  GitHubApi,
  'rounds',
  Effect.fn(function* (handlers) {
    const rounds = yield* BrowserRounds;
    return handlers.handleAll({
      getById: Effect.fn(function* ({ params }) {
        return yield* rounds.get({ user: yield* CurrentSessionUser, roundId: params.id });
      }),
      putSwipes: Effect.fn(function* ({ params, payload }) {
        yield* rounds.saveSwipes({
          user: yield* CurrentSessionUser,
          roundId: params.id,
          verdicts: payload.verdicts,
        });
      }),
      getLearn: Effect.fn(function* ({ params }) {
        return yield* rounds.getLearn({ user: yield* CurrentSessionUser, roundId: params.id });
      }),
      done: Effect.fn(function* ({ params, payload }) {
        return yield* rounds.done({
          user: yield* CurrentSessionUser,
          roundId: params.id,
          verdicts: payload.verdicts,
        });
      }),
    });
  }),
);
