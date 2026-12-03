/** `/api/repos` (`Setup`). */
import { CurrentSessionUser, GitHubApi } from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import { Setup } from '../../services/setup';

export const ReposHandlers = HttpApiBuilder.group(
  GitHubApi,
  'repos',
  Effect.fn(function* (handlers) {
    const setup = yield* Setup;
    return handlers.handleAll({
      list: Effect.fn(function* () {
        return yield* setup.listRepos(yield* CurrentSessionUser);
      }),
      get: Effect.fn(function* ({ params }) {
        return yield* setup.getRepo({ user: yield* CurrentSessionUser, ...params });
      }),
      setupPlan: Effect.fn(function* ({ params }) {
        return yield* setup.plan({ user: yield* CurrentSessionUser, ...params });
      }),
      createSetupPr: Effect.fn(function* ({ params, payload }) {
        return yield* setup.openSetupPr({
          user: yield* CurrentSessionUser,
          ...params,
          baseSha: payload.baseSha,
        });
      }),
      createRemovalPr: Effect.fn(function* ({ params }) {
        return yield* setup.openRemovalPr({ user: yield* CurrentSessionUser, ...params });
      }),
    });
  }),
);
