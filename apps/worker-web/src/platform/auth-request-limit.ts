// The stricter rate limit on agent credential uploads, which need no sign-in to ask for.
import * as Context from 'effect/Context';
import type * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { countAgainst } from './api-limit';

export class AuthRequestLimit extends Context.Service<
  AuthRequestLimit,
  {
    /** Counts one upload against `key`'s allowance, and says whether it is still within it. */
    readonly allows: (key: string) => Effect.Effect<boolean>;
  }
>()('@codetinder/worker-web/platform/AuthRequestLimit') {
  static readonly layer = (binding: RateLimit) =>
    Layer.succeed(AuthRequestLimit, AuthRequestLimit.of({ allows: countAgainst(binding) }));
}
