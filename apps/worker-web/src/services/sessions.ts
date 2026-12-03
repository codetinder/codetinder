// Owns `sessions`: a signed-in person and their GitHub tokens, for thirty days. The cookie holds a
// random secret and the row its SHA-256, so neither the database nor a backup signs anyone in.

import { GitHubUserIdSchema, type SessionUser } from '@codetinder/api/github';
import {
  GitHubOAuth,
  GitHubUnavailableError,
  type GitHubUser,
  type UserTokens,
} from '@codetinder/github';
import * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { makeTokenSeal } from './session-tokens';

export const SESSION_LIFETIME = Duration.days(30);

/** A token this close to its expiry is refreshed before it is used. */
const EXPIRY_MARGIN_MS = 60_000;

/** Longer than a refresh may take, so a lease outlives only a request that died holding it. */
const REFRESH_LEASE_MS = 15_000;
const REFRESH_POLL_MS = 250;

/** No live session: never signed in, signed out, expired, or GitHub won't renew its tokens. */
export class SessionEndedError extends Schema.TaggedError<SessionEndedError>()(
  'SessionEndedError',
  {},
) {}

/** Another request holds the lease on this session's refresh. */
class RefreshPendingError extends Schema.TaggedError<RefreshPendingError>()(
  'RefreshPendingError',
  {},
) {}

const SessionRowSchema = Schema.Struct({
  id: Schema.String,
  userId: GitHubUserIdSchema,
  username: Schema.String,
  accessTokenEnc: Schema.String,
  refreshTokenEnc: Schema.NullOr(Schema.String),
  tokenExpiresAt: Schema.NullOr(Schema.Int),
  version: Schema.Int,
});
type SessionRow = typeof SessionRowSchema.Type;

const VersionRowSchema = Schema.Struct({ version: Schema.Int });

export class Sessions extends Context.Service<
  Sessions,
  {
    /** Signs the user in; the secret is the cookie's, and is kept nowhere. */
    readonly create: (signIn: {
      readonly user: GitHubUser;
      readonly tokens: UserTokens;
    }) => Effect.Effect<Redacted.Redacted<string>>;
    /**
     * Who the cookie's secret signs in, with an access token that works. GitHub lets a refresh
     * token be used once, so of the requests that find the token expired one refreshes it, and the
     * others wait for what it stores.
     */
    readonly authenticate: (
      secret: Redacted.Redacted<string>,
    ) => Effect.Effect<SessionUser, SessionEndedError | GitHubUnavailableError>;
    readonly end: (secret: Redacted.Redacted<string>) => Effect.Effect<void>;
    /** Removes every session past its 30-day expiry. */
    readonly pruneExpired: () => Effect.Effect<void>;
  }
>()('@codetinder/worker-web/services/Sessions') {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const sql = yield* D1Client.D1Client;
      const oauth = yield* GitHubOAuth;
      const seal = yield* makeTokenSeal;

      const sessionIdOf = (secret: Redacted.Redacted<string>) =>
        Effect.promise(() =>
          crypto.subtle.digest('SHA-256', new TextEncoder().encode(Redacted.value(secret))),
        ).pipe(Effect.map(digest => new Uint8Array(digest).toHex()));

      const sealTokens = Effect.fnUntraced(function* (
        sessionId: string,
        { accessToken, refreshToken, expiresInSeconds }: UserTokens,
        nowMs: number,
      ) {
        return {
          accessTokenEnc: yield* seal.seal(accessToken, { sessionId, kind: 'access' }),
          refreshTokenEnc:
            refreshToken === undefined
              ? null
              : yield* seal.seal(refreshToken, { sessionId, kind: 'refresh' }),
          tokenExpiresAt: expiresInSeconds === undefined ? null : nowMs + expiresInSeconds * 1000,
        };
      });

      const findLive = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: Schema.String, nowMs: Schema.Int }),
        Result: SessionRowSchema,
        execute: ({ id, nowMs }) =>
          sql`SELECT id, user_id, username, access_token_enc, refresh_token_enc,
                token_expires_at, version
              FROM sessions WHERE id = ${id} AND session_expires_at > ${nowMs}`,
      });

      const takeRefreshLease = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: Schema.String, version: Schema.Int, nowMs: Schema.Int }),
        Result: VersionRowSchema,
        execute: ({ id, version, nowMs }) =>
          sql`UPDATE sessions
              SET refresh_lease_until = ${nowMs + REFRESH_LEASE_MS}, version = version + 1
              WHERE id = ${id} AND version = ${version}
                AND (refresh_lease_until IS NULL OR refresh_lease_until <= ${nowMs})
              RETURNING version`,
      });

      const remove = (id: string) =>
        sql`DELETE FROM sessions WHERE id = ${id}`.pipe(Effect.orDie, Effect.asVoid);

      const signedIn = Effect.fnUntraced(function* ({
        id: sessionId,
        userId,
        username,
        accessTokenEnc,
      }: Omit<SessionRow, 'version'>) {
        const accessToken = yield* seal.open(accessTokenEnc, { sessionId, kind: 'access' });
        return { sessionId, userId, username, accessToken };
      });

      const refreshed = Effect.fnUntraced(function* (session: SessionRow, nowMs: number) {
        const { id, refreshTokenEnc } = session;
        if (refreshTokenEnc === null) return yield* new SessionEndedError();
        const refreshToken = yield* seal.open(refreshTokenEnc, { sessionId: id, kind: 'refresh' });
        const lease = yield* takeRefreshLease({ id, version: session.version, nowMs }).pipe(
          Effect.orDie,
        );
        if (Option.isNone(lease)) return yield* new RefreshPendingError();
        const { version } = lease.value;

        const tokens = yield* oauth.refresh(refreshToken).pipe(
          Effect.catchTags({
            OAuthGrantRefusedError: () => new SessionEndedError(),
            GitHubRefusedError: ({ message }) => new GitHubUnavailableError({ message }),
            GitHubTokenRejectedError: ({ message }) => new GitHubUnavailableError({ message }),
          }),
          Effect.tapErrorTag('GitHubUnavailableError', () =>
            sql`UPDATE sessions SET refresh_lease_until = NULL
                WHERE id = ${id} AND version = ${version}`.pipe(Effect.orDie),
          ),
        );
        const refreshedAtMs = yield* Clock.currentTimeMillis;
        const sealed = yield* sealTokens(id, tokens, refreshedAtMs);
        const saved = yield* sql`UPDATE sessions
            SET access_token_enc = ${sealed.accessTokenEnc},
              refresh_token_enc = ${sealed.refreshTokenEnc},
              token_expires_at = ${sealed.tokenExpiresAt},
              refresh_lease_until = NULL, version = version + 1, updated_at = ${refreshedAtMs}
            WHERE id = ${id} AND version = ${version}
            RETURNING id`.pipe(Effect.orDie);
        // The user signed out while the refresh was in flight, so the session stays ended.
        if (saved.length === 0) return yield* new SessionEndedError();
        return yield* signedIn({ ...session, ...sealed });
      });

      const authenticateOnce = Effect.fnUntraced(
        function* (id: string) {
          const nowMs = yield* Clock.currentTimeMillis;
          const session = yield* findLive({ id, nowMs }).pipe(Effect.orDie);
          if (Option.isNone(session)) return yield* new SessionEndedError();
          const { tokenExpiresAt } = session.value;
          const isFresh = tokenExpiresAt === null || tokenExpiresAt - EXPIRY_MARGIN_MS > nowMs;
          return yield* isFresh ? signedIn(session.value) : refreshed(session.value, nowMs);
        },
        Effect.catchTag('TokenSealBrokenError', () => new SessionEndedError()),
      );

      return Sessions.of({
        create: Effect.fn('Sessions.create')(function* ({ user, tokens }) {
          const secret = Redacted.make(
            crypto
              .getRandomValues(new Uint8Array(32))
              .toBase64({ alphabet: 'base64url', omitPadding: true }),
          );
          const id = yield* sessionIdOf(secret);
          const nowMs = yield* Clock.currentTimeMillis;
          const sealed = yield* sealTokens(id, tokens, nowMs);
          // The expired ones go as new ones arrive, so nobody's tokens outlive their session for long.
          yield* sql
            .batch([
              sql`DELETE FROM sessions WHERE session_expires_at <= ${nowMs}`,
              sql`INSERT INTO sessions (id, user_id, username, access_token_enc,
                    refresh_token_enc, token_expires_at, session_expires_at, created_at, updated_at)
                  VALUES (${id}, ${`gh:${user.id}`}, ${user.username},
                    ${sealed.accessTokenEnc}, ${sealed.refreshTokenEnc}, ${sealed.tokenExpiresAt},
                    ${nowMs + Duration.toMillis(SESSION_LIFETIME)}, ${nowMs}, ${nowMs})`,
            ])
            .pipe(Effect.orDie);
          return secret;
        }),

        authenticate: Effect.fn('Sessions.authenticate')(function* (secret) {
          const id = yield* sessionIdOf(secret);
          return yield* authenticateOnce(id).pipe(
            Effect.retry({
              while: error => error._tag === 'RefreshPendingError',
              schedule: Schedule.spaced(REFRESH_POLL_MS),
              times: REFRESH_LEASE_MS / REFRESH_POLL_MS + 1,
            }),
            Effect.catchTag(
              'RefreshPendingError',
              () =>
                new GitHubUnavailableError({ message: "GitHub didn't renew the session in time" }),
            ),
            Effect.tapErrorTag('SessionEndedError', () => remove(id)),
          );
        }),

        end: Effect.fn('Sessions.end')(function* (secret) {
          yield* remove(yield* sessionIdOf(secret));
        }),

        pruneExpired: Effect.fn('Sessions.pruneExpired')(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          yield* sql`DELETE FROM sessions WHERE session_expires_at <= ${nowMs}`.pipe(
            Effect.orDie,
            Effect.asVoid,
          );
        }),
      });
    }),
  );
}
