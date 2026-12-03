import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import {
  GITHUB_WEB_URL,
  type GitHubError,
  GitHubUnavailableError,
  makeGitHubApi,
  sendOnce,
} from './api';

/** GitHub refused the sign-in itself: its code or refresh token is spent, expired or revoked. */
export class OAuthGrantRefusedError extends Schema.TaggedError<OAuthGrantRefusedError>()(
  'OAuthGrantRefusedError',
  { error: Schema.String, message: Schema.String },
) {}

const randomBase64Url = (byteCount: number) =>
  crypto
    .getRandomValues(new Uint8Array(byteCount))
    .toBase64({ alphabet: 'base64url', omitPadding: true });

export const generateState = () => randomBase64Url(32);
export const generateCodeVerifier = () => randomBase64Url(32);

export const deriveCodeChallenge = (codeVerifier: string): Effect.Effect<string> =>
  Effect.promise(() =>
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier)),
  ).pipe(
    Effect.map(digest =>
      new Uint8Array(digest).toBase64({ alphabet: 'base64url', omitPadding: true }),
    ),
  );

// GitHub answers 200 for a refusal too, with `error` in place of the token.
const TokenAnswerSchema = Schema.Union([
  Schema.Struct({
    access_token: Schema.RedactedFromValue(Schema.NonEmptyString),
    // Both are absent when the app's user tokens are set not to expire.
    expires_in: Schema.optionalKey(Schema.Int),
    refresh_token: Schema.optionalKey(Schema.RedactedFromValue(Schema.NonEmptyString)),
  }),
  Schema.Struct({
    error: Schema.String,
    error_description: Schema.optionalKey(Schema.String),
  }),
]);

/** The refusals that are about the visitor's grant; any other is our own misconfiguration. */
const GRANT_REFUSALS: ReadonlySet<string> = new Set([
  'bad_verification_code',
  'bad_refresh_token',
  'unverified_user_email',
]);

const UserSchema = Schema.Struct({
  id: Schema.Int,
  login: Schema.String,
});

export type UserTokens = {
  readonly accessToken: Redacted.Redacted<string>;
  readonly refreshToken: Redacted.Redacted<string> | undefined;
  /** Undefined for a token that doesn't expire. */
  readonly expiresInSeconds: number | undefined;
};

export type GitHubUser = {
  readonly id: number;
  readonly username: string;
};

/** Signing a person in through the GitHub App. */
export class GitHubOAuth extends Context.Service<
  GitHubOAuth,
  {
    readonly authorizeUrl: (request: {
      readonly redirectUri: string;
      readonly state: string;
      readonly codeChallenge: string;
    }) => string;
    readonly exchangeCode: (grant: {
      readonly code: string;
      readonly codeVerifier: string;
      readonly redirectUri: string;
    }) => Effect.Effect<UserTokens, OAuthGrantRefusedError | GitHubError>;
    /** Spends the refresh token, and the access token it came with: both stop working. */
    readonly refresh: (
      refreshToken: Redacted.Redacted<string>,
    ) => Effect.Effect<UserTokens, OAuthGrantRefusedError | GitHubError>;
    readonly fetchUser: (
      accessToken: Redacted.Redacted<string>,
    ) => Effect.Effect<GitHubUser, GitHubError>;
  }
>()('@codetinder/github/GitHubOAuth') {
  static readonly layer = Layer.effect(
    GitHubOAuth,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const api = makeGitHubApi(client);
      const clientId = yield* Config.NonEmptyString('GITHUB_APP_CLIENT_ID');
      const clientSecret = yield* Config.Redacted('GITHUB_APP_CLIENT_SECRET');

      // Never sent again: GitHub spends the code or the refresh token as it answers.
      const requestTokens = Effect.fnUntraced(function* (grant: Readonly<Record<string, string>>) {
        const answer = yield* sendOnce(
          client,
          HttpClientRequest.post(`${GITHUB_WEB_URL}/login/oauth/access_token`).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyUrlParams({
              client_id: clientId,
              client_secret: Redacted.value(clientSecret),
              ...grant,
            }),
          ),
          HttpClientResponse.schemaBodyJson(TokenAnswerSchema),
        );
        if ('error' in answer) {
          const message = answer.error_description ?? answer.error;
          return yield* GRANT_REFUSALS.has(answer.error)
            ? new OAuthGrantRefusedError({ error: answer.error, message })
            : new GitHubUnavailableError({
                message: `GitHub refused the app's token request: ${answer.error}`,
              });
        }
        return {
          accessToken: answer.access_token,
          refreshToken: answer.refresh_token,
          expiresInSeconds: answer.expires_in,
        };
      });

      return GitHubOAuth.of({
        authorizeUrl: ({ redirectUri, state, codeChallenge }) =>
          `${GITHUB_WEB_URL}/login/oauth/authorize?${new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri,
            state,
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
          })}`,
        exchangeCode: Effect.fn('GitHubOAuth.exchangeCode')(({ code, codeVerifier, redirectUri }) =>
          requestTokens({ code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
        ),
        refresh: Effect.fn('GitHubOAuth.refresh')(refreshToken =>
          requestTokens({
            grant_type: 'refresh_token',
            refresh_token: Redacted.value(refreshToken),
          }),
        ),
        fetchUser: Effect.fn('GitHubOAuth.fetchUser')(function* (accessToken) {
          const { id, login } = yield* api.json(
            accessToken,
            HttpClientRequest.get('/user'),
            UserSchema,
          );
          return { id, username: login };
        }),
      });
    }),
  );
}
