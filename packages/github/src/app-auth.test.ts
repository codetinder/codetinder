import { describe, expect, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as TestClock from 'effect/testing/TestClock';
import { GitHubApp, mintAppJwt, parsePrivateKey } from './app-auth';
import {
  type Answer,
  decodeJwtPart,
  generateRsaKey,
  privateKeyForms,
  scriptedGitHub,
  testConfig,
} from './testing';

const { privateKey, publicKey } = await generateRsaKey();
const forms = await privateKeyForms(privateKey);

const isSignedByTheApp = async (jwt: string) => {
  const [header, claims, signature] = jwt.split('.');
  return crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    Uint8Array.fromBase64(signature ?? '', { alphabet: 'base64url' }),
    new TextEncoder().encode(`${header}.${claims}`),
  );
};

describe('parsePrivateKey', () => {
  it.each([
    ['a PKCS#8 PEM', forms.pkcs8Pem],
    ["GitHub's PKCS#1 PEM", forms.pkcs1Pem],
    ['a PEM in base64 on one line', forms.base64Pem],
    ['a PEM whose newlines are written \\n', forms.escapedPem],
  ])('reads %s as the same PKCS#8 key', (_form, key) => {
    expect(parsePrivateKey(key)).toEqual(forms.pkcs8);
  });

  it('refuses anything else without quoting it', () => {
    const notAKey = btoa('-----BEGIN EC PRIVATE KEY-----c2VjcmV0-----END EC PRIVATE KEY-----');
    expect(() => parsePrivateKey(notAKey)).toThrow('not an RSA private key in PEM');
  });
});

describe('mintAppJwt', () => {
  it('signs a JWT GitHub accepts: backdated a minute, under ten minutes long', async () => {
    const jwt = await mintAppJwt({
      appId: '1234',
      privateKey: forms.pkcs1Pem,
      nowSeconds: 1_000_000,
    });
    const [header, claims] = jwt.split('.');
    expect(decodeJwtPart(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decodeJwtPart(claims)).toEqual({ iat: 999_940, exp: 1_000_540, iss: '1234' });
    expect(await isSignedByTheApp(jwt)).toBe(true);
  });
});

const withApp = (routes: Record<string, Answer | readonly Answer[]>, key = forms.base64Pem) => {
  const github = scriptedGitHub(routes);
  return {
    github,
    layer: GitHubApp.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          github.layer,
          testConfig({ GITHUB_APP_ID: '1234', GITHUB_APP_PRIVATE_KEY: key }),
        ),
      ),
    ),
  };
};

describe('GitHubApp', () => {
  it.effect('finds an installation as the app itself', () => {
    const { github, layer } = withApp({
      'GET /repos/acme/web/installation': { json: { id: 7, suspended_at: null } },
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000_000);
      const app = yield* GitHubApp;
      expect(yield* app.getRepoInstallation({ owner: 'acme', repo: 'web' })).toEqual(
        Option.some({ installationId: 7 }),
      );
      const [request] = github.sent;
      const jwt = request?.headers.get('authorization')?.replace('Bearer ', '') ?? '';
      expect(yield* Effect.promise(() => isSignedByTheApp(jwt))).toBe(true);
      expect(request?.headers.get('user-agent')).toBe('codetinder');
      expect(request?.headers.get('x-github-api-version')).toBe('2026-03-10');
      expect(request?.headers.get('accept')).toBe('application/vnd.github+json');
      expect(request?.headers.has('traceparent')).toBe(false);
      expect(request?.headers.has('b3')).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect('treats a missing or suspended installation as none', () => {
    const { layer } = withApp({
      'GET /repositories/42/installation': {
        json: { id: 7, suspended_at: '2026-01-01T00:00:00Z' },
      },
    });
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      expect(yield* app.getRepoInstallationById(42)).toEqual(Option.none());
      expect(yield* app.getRepoInstallationById(43)).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect('mints a token for the one repository', () => {
    const { github, layer } = withApp({
      'POST /app/installations/7/access_tokens': { status: 201, json: { token: 'ghs_secret' } },
    });
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const token = yield* app.mintInstallationToken({ installationId: 7, repositoryId: 42 });
      expect(Redacted.value(token)).toBe('ghs_secret');
      expect(github.bodies('POST /app/installations/7/access_tokens')).toEqual([
        { repository_ids: [42] },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect('says which key is wrong without showing it', () => {
    const { github, layer } = withApp({}, 'bm90IGEga2V5');
    return Effect.gen(function* () {
      const app = yield* GitHubApp;
      const error = yield* Effect.flip(app.getRepoInstallationById(42));
      expect(error.message).toContain('GITHUB_APP_PRIVATE_KEY');
      expect(error.message).not.toContain('not a key');
      expect(github.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
