import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import { userError } from './user-error';

/** Where rounds and encrypted agent credentials live; `CODETINDER_URL` overrides it. */
export const CODETINDER_URL = 'https://codetinder.dev';

export const readOrigin = Config.URL('CODETINDER_URL').pipe(
  Config.withDefault(new URL(CODETINDER_URL)),
  Effect.map(({ origin }) => origin),
  Effect.catchTag('ConfigError', () => userError('CODETINDER_URL is not a URL.')),
);
