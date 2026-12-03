import { describe, expect, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { deriveCodeChallenge, GitHubOAuth, generateCodeVerifier, generateState } from './oauth';
import { type Answer, scriptedGitHub, testConfig } from './testing';

const TOKEN_ROUTE = 'POST https://github.com/login/oauth/access_token';

const withOAuth = (routes: Record<string, Answer | readonly Answer[]> = {}) => {
  const github = scriptedGitHub(routes);
  return {
    github,
    layer: GitHubOAuth.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          github.layer,
          testConfig({ GITHUB_APP_CLIENT_ID: 'Iv1.id', GITHUB_APP_CLIENT_SECRET: 'shh' }),
        ),
      ),
    ),
  };
};

describe('PKCE', () => {
  it('makes unguessable verifiers and states', () => {
    expect(generateCodeVerifier()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateState()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateState()).not.toBe(generateState());
  });

  it.effect("derives the S256 challenge of RFC 7636's example", () =>
    Effect.gen(function* () {
      expect(yield* deriveCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
        'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      );
    }),
  );
});

describe('GitHubOAuth', () => {
  it.effect('sends a visitor to GitHub with the PKCE challenge', () =>
    Effect.gen(function* () {
      const oauth = yield* GitHubOAuth;
      const url = new URL(
        oauth.authorizeUrl({
          redirectUri: 'https://codetinder.dev/auth/github/callback',
          state: 'state-1',
          codeChallenge: 'challenge-1',
        }),
      );
      expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: 'Iv1.id',
        redirect_uri: 'https://codetinder.dev/auth/github/callback',
        state: 'state-1',
        code_challenge: 'challenge-1',
        code_challenge_method: 'S256',
      });
    }).pipe(Effect.provide(withOAuth().layer)),
  );

  it.effect('exchanges a code for tokens, expiring or not', () => {
    const { github, layer } = withOAuth({
      [TOKEN_ROUTE]: [
        { json: { access_token: 'ghu_1', expires_in: 28_800, refresh_token: 'ghr_1' } },
        { json: { access_token: 'ghu_2', token_type: 'bearer', scope: '' } },
      ],
    });
    return Effect.gen(function* () {
      const oauth = yield* GitHubOAuth;
      const grant = { code: 'c', codeVerifier: 'v', redirectUri: 'https://codetinder.dev/cb' };
      const expiring = yield* oauth.exchangeCode(grant);
      expect(Redacted.value(expiring.accessToken)).toBe('ghu_1');
      expect(expiring.refreshToken && Redacted.value(expiring.refreshToken)).toBe('ghr_1');
      expect(expiring.expiresInSeconds).toBe(28_800);
      const lasting = yield* oauth.exchangeCode(grant);
      expect(lasting.refreshToken).toBeUndefined();
      expect(lasting.expiresInSeconds).toBeUndefined();

      expect(Object.fromEntries(new URLSearchParams(github.sent[0]?.body))).toEqual({
        client_id: 'Iv1.id',
        client_secret: 'shh',
        code: 'c',
        code_verifier: 'v',
        redirect_uri: 'https://codetinder.dev/cb',
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells a spent grant, which GitHub answers 200, from the app's own fault", () => {
    const { github, layer } = withOAuth({
      [TOKEN_ROUTE]: [
        { json: { error: 'bad_refresh_token', error_description: 'It is spent.' } },
        { json: { error: 'incorrect_client_credentials' } },
        { status: 502 },
      ],
    });
    return Effect.gen(function* () {
      const oauth = yield* GitHubOAuth;
      const refresh = Effect.flip(oauth.refresh(Redacted.make('ghr_1')));
      expect(yield* refresh).toMatchObject({
        _tag: 'OAuthGrantRefusedError',
        message: 'It is spent.',
      });
      expect((yield* refresh)._tag).toBe('GitHubUnavailableError');
      // One request each: a refresh token is spent by the first.
      expect((yield* refresh)._tag).toBe('GitHubUnavailableError');
      expect(github.sent).toHaveLength(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect('reads who signed in', () => {
    const { github, layer } = withOAuth({
      'GET /user': { json: { id: 5, login: 'ada' } },
    });
    return Effect.gen(function* () {
      const oauth = yield* GitHubOAuth;
      expect(yield* oauth.fetchUser(Redacted.make('ghu_1'))).toEqual({
        id: 5,
        username: 'ada',
      });
      expect(github.sent[0]?.headers.get('authorization')).toBe('Bearer ghu_1');
    }).pipe(Effect.provide(layer));
  });
});
