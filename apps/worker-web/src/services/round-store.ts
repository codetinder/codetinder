// Owns `claims`, `rounds`, `swipes` and `publications` (migrations/0002_rounds.sql): one module for
// each, and one for the ask a round's row carries, under round-store/.

import * as D1Client from '@effect/sql-d1/D1Client';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { LimitsConfig } from '../platform/config';
import { type ClaimsMethods, claims } from './round-store/claims';
import { type LearnMethods, learn } from './round-store/learn';
import { type PublicationsMethods, publications } from './round-store/publications';
import { type RoundsMethods, rounds } from './round-store/rounds';
import { type SwipesMethods, swipes } from './round-store/swipes';

export class RoundStore extends Context.Service<
  RoundStore,
  ClaimsMethods & RoundsMethods & SwipesMethods & LearnMethods & PublicationsMethods
>()('@codetinder/worker-web/services/RoundStore') {
  static readonly layer = Layer.effect(
    RoundStore,
    Effect.gen(function* () {
      const sql = yield* D1Client.D1Client;
      const limits = yield* LimitsConfig;
      const claimsMethods = claims({ sql, dailyRounds: limits.dailyRounds });
      const swipesMethods = swipes({ sql });
      return RoundStore.of({
        ...claimsMethods,
        ...swipesMethods,
        ...rounds({ sql, limits, ...claimsMethods, ...swipesMethods }),
        ...learn({ sql, ...swipesMethods }),
        ...publications({ sql }),
      });
    }),
  );
}
