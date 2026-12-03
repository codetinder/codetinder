import * as Config from 'effect/Config';
import * as Schema from 'effect/Schema';

const LimitSchema = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0));

/** What one repository, and everyone together, may store: each a `vars` entry of wrangler.jsonc. */
export const LimitsConfig = Config.all({
  /** Claims, and rounds, one repository may make in a UTC day. */
  dailyRounds: Config.schema(LimitSchema, 'DAILY_ROUND_LIMIT'),
  /** Bytes of rounds one repository may store in a UTC day. */
  dailyRepoBytes: Config.schema(LimitSchema, 'DAILY_REPO_BYTES'),
  /** Bytes of rounds the whole database may hold. */
  totalRoundBytes: Config.schema(LimitSchema, 'MAX_TOTAL_ROUND_BYTES'),
});

/** Our own origin: the sign-in's redirect, the one a session may write from, the round links'. */
export const OriginConfig = Config.URL('CODETINDER_URL').pipe(Config.map(({ origin }) => origin));

export const AppInstallUrlConfig = Config.NonEmptyString('GITHUB_APP_SLUG').pipe(
  Config.map(slug => `https://github.com/apps/${slug}/installations/new`),
);

export const roundUrl = (origin: string, roundId: string) => `${origin}/rounds/${roundId}`;
