import { describe, expect, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as TestClock from 'effect/testing/TestClock';
import { GitHubOidcVerifier, OIDC_JWKS_URL } from './oidc';
import { type Answer, generateRsaKey, scriptedGitHub, testConfig } from './testing';

const trusted = await generateRsaKey();
const stranger = await generateRsaKey();
const jwk = { ...(await crypto.subtle.exportKey('jwk', trusted.publicKey)), kid: 'key-1' };

const NOW_SECONDS = 1_800_000_000;

const claims = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: 'https://codetinder.dev',
  exp: NOW_SECONDS + 300,
  nbf: NOW_SECONDS - 10,
  repository: 'acme/web',
  repository_id: '42',
  run_id: '9001',
  run_attempt: '2',
  sha: 'a'.repeat(40),
  event_name: 'pull_request',
  workflow_ref: 'acme/web/.github/workflows/codetinder.yml@refs/pull/5/merge',
};

const encodePart = (value: unknown) =>
  new TextEncoder()
    .encode(JSON.stringify(value))
    .toBase64({ alphabet: 'base64url', omitPadding: true });

const signToken = async ({
  changes = {},
  header = { alg: 'RS256', kid: 'key-1' },
  key = trusted.privateKey,
}: {
  readonly changes?: Record<string, unknown>;
  readonly header?: Record<string, unknown>;
  readonly key?: CryptoKey;
} = {}) => {
  const signed = `${encodePart(header)}.${encodePart({ ...claims, ...changes })}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${new Uint8Array(signature).toBase64({ alphabet: 'base64url', omitPadding: true })}`;
};

const withVerifier = (jwks: Answer | readonly Answer[] = { json: { keys: [jwk] } }) => {
  const github = scriptedGitHub({ [`GET ${OIDC_JWKS_URL}`]: jwks });
  return {
    github,
    layer: GitHubOidcVerifier.layer.pipe(
      Layer.provide(
        Layer.mergeAll(github.layer, testConfig({ CODETINDER_URL: 'https://codetinder.dev' })),
      ),
    ),
  };
};

const verify = Effect.fnUntraced(function* (token: string) {
  const verifier = yield* GitHubOidcVerifier;
  return yield* verifier.verify(token);
});

describe('GitHubOidcVerifier', () => {
  it.effect('names the run a valid token speaks for', () => {
    const { layer } = withVerifier();
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1000);
      expect(yield* verify(yield* Effect.promise(() => signToken()))).toEqual({
        repositoryId: 42,
        owner: 'acme',
        repo: 'web',
        runId: '9001',
        runAttempt: '2',
        eventName: 'pull_request',
        workflowRef: 'acme/web/.github/workflows/codetinder.yml@refs/pull/5/merge',
        sha: 'a'.repeat(40),
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    ['another issuer', { iss: 'https://gitlab.com' }, 'wrong issuer'],
    ['another audience', { aud: 'https://evil.example' }, 'wrong audience'],
    ['a list of audiences', { aud: ['https://codetinder.dev'] }, 'wrong audience'],
    ['an expiry over a minute ago', { exp: NOW_SECONDS - 61 }, 'expired'],
    ['a start over a minute ahead', { nbf: NOW_SECONDS + 61 }, 'not yet valid'],
    ['no expiry', { exp: undefined }, 'no expiry'],
    ['no not-before', { nbf: undefined }, 'no not-before'],
    ['an event we never run on', { event_name: 'push' }, 'run claims'],
    ['a repository id that is no id', { repository_id: '../42' }, 'run claims'],
    [
      'another workflow',
      { workflow_ref: 'acme/web/.github/workflows/ci.yml@refs/heads/main' },
      'codetinder.yml',
    ],
    [
      'a workflow whose name only ends like ours',
      { workflow_ref: 'acme/web/.github/workflows/not-codetinder.yml@refs/heads/main' },
      'codetinder.yml',
    ],
    [
      'a workflow from another repository',
      { workflow_ref: 'other/repo/.github/workflows/codetinder.yml@refs/heads/main' },
      'codetinder.yml',
    ],
  ] as const)('refuses %s', ([, changes, reason]) => {
    const { layer } = withVerifier();
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1000);
      const token = yield* Effect.promise(() => signToken({ changes }));
      const error = yield* Effect.flip(verify(token));
      expect(error._tag).toBe('OidcTokenRejectedError');
      expect(error.reason).toContain(reason);
    }).pipe(Effect.provide(layer));
  });

  it.effect('allows a minute of clock skew either way', () => {
    const { layer } = withVerifier();
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1000);
      for (const changes of [{ exp: NOW_SECONDS - 59 }, { nbf: NOW_SECONDS + 59 }]) {
        yield* verify(yield* Effect.promise(() => signToken({ changes })));
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'takes our workflow when another workflow in the same repo calls it as a reusable one, and refuses one from another repo',
    () => {
      const { layer } = withVerifier();
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1000);
        const sameRepo = yield* Effect.promise(() =>
          signToken({
            changes: {
              workflow_ref: 'acme/web/.github/workflows/ci.yml@refs/heads/main',
              job_workflow_ref: 'acme/web/.github/workflows/codetinder.yml@refs/heads/main',
            },
          }),
        );
        expect((yield* verify(sameRepo)).repo).toBe('web');

        const otherRepo = yield* Effect.promise(() =>
          signToken({
            changes: {
              workflow_ref: 'acme/web/.github/workflows/ci.yml@refs/heads/main',
              job_workflow_ref: 'acme/shared/.github/workflows/codetinder.yml@refs/heads/main',
            },
          }),
        );
        expect((yield* Effect.flip(verify(otherRepo))).reason).toContain('codetinder.yml');
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    'refuses a forged signature, another algorithm, missing kid and a token that is no JWT',
    () => {
      const { layer } = withVerifier();
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1000);
        const forged = yield* Effect.promise(() => signToken({ key: stranger.privateKey }));
        const unsigned = yield* Effect.promise(() =>
          signToken({ header: { alg: 'none', kid: 'key-1' } }),
        );
        const withoutKid = yield* Effect.promise(() => signToken({ header: { alg: 'RS256' } }));
        expect((yield* Effect.flip(verify(forged))).reason).toBe('bad signature');
        expect((yield* Effect.flip(verify(unsigned))).reason).toBe('algorithm is not RS256');
        expect((yield* Effect.flip(verify(withoutKid))).reason).toBe('no key ID');
        for (const token of ['', 'a.b', 'a.b.c', 'a.b.c.d', '%.%.%']) {
          expect((yield* Effect.flip(verify(token))).reason).toBe('malformed token');
        }
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect('fetches the keys once, and not again for an unknown key within a minute', () => {
    const { github, layer } = withVerifier();
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_SECONDS * 1000);
      const valid = yield* Effect.promise(() => signToken());
      yield* verify(valid);
      yield* verify(valid);
      const unknown = yield* Effect.promise(() =>
        signToken({ header: { alg: 'RS256', kid: 'key-2' } }),
      );
      expect((yield* Effect.flip(verify(unknown))).reason).toBe('unknown key ID');
      expect(github.sent).toHaveLength(1);
      yield* TestClock.adjust('61 seconds');
      expect((yield* Effect.flip(verify(unknown))).reason).toBe('unknown key ID');
      expect(github.sent).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect('accepts a token signed with a rotated key once the cooldown passes', () =>
    Effect.gen(function* () {
      const rotatedJwk = {
        ...(yield* Effect.promise(() => crypto.subtle.exportKey('jwk', stranger.publicKey))),
        kid: 'key-2',
      };
      const { github, layer } = withVerifier([
        { json: { keys: [jwk] } },
        { json: { keys: [rotatedJwk] } },
      ]);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1000);
        yield* verify(yield* Effect.promise(() => signToken()));
        const rotatedToken = yield* Effect.promise(() =>
          signToken({ header: { alg: 'RS256', kid: 'key-2' }, key: stranger.privateKey }),
        );
        expect((yield* Effect.flip(verify(rotatedToken))).reason).toBe('unknown key ID');
        yield* TestClock.adjust('61 seconds');
        expect((yield* verify(rotatedToken)).repositoryId).toBe(42);
        expect(github.sent).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "doesn't blame the token when GitHub's keys can't be fetched, and waits out the retry cooldown",
    () => {
      const { github, layer } = withVerifier([{ status: 503 }, { json: { keys: [jwk] } }]);
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_SECONDS * 1000);
        const token = yield* Effect.promise(() => signToken());
        expect((yield* Effect.flip(verify(token)))._tag).toBe('SigningKeysUnavailableError');
        expect((yield* Effect.flip(verify(token)))._tag).toBe('SigningKeysUnavailableError');
        expect(github.sent).toHaveLength(1);
        yield* TestClock.adjust('6 seconds');
        expect((yield* verify(token)).repositoryId).toBe(42);
        expect(github.sent).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    },
  );
});
