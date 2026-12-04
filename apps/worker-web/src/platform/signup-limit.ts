// The stricter rate limit on waitlist signups, counted apart from the one on all of /api.
import * as Context from 'effect/Context';
import type * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { countAgainst } from './api-limit';

export class SignupLimit extends Context.Service<
  SignupLimit,
  {
    /** Counts one signup against `key`'s allowance, and says whether it is still within it. */
    readonly allows: (key: string) => Effect.Effect<boolean>;
  }
>()('@codetinder/worker-web/platform/SignupLimit') {
  static readonly layer = (binding: RateLimit) =>
    Layer.succeed(SignupLimit, SignupLimit.of({ allows: countAgainst(binding) }));
}
