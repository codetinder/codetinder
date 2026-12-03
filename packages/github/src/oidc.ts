import * as Arr from 'effect/Array';
import * as Clock from 'effect/Clock';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import * as Ref from 'effect/Ref';
import * as Schema from 'effect/Schema';
import { sendOnce } from './api';

export const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const OIDC_JWKS_URL = `${OIDC_ISSUER}/.well-known/jwks`;

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
const CLOCK_LEEWAY_SECONDS = 60;
const REFETCH_COOLDOWN_MS = 60_000;
// Short, so a run's retries outlast a failed fetch; long enough that bad tokens can't hammer.
const REFETCH_COOLDOWN_AFTER_FAILURE_MS = 5_000;

/** The token isn't one to accept. `reason` is for the log; the client sees a generic message. */
export class OidcTokenRejectedError extends Schema.TaggedError<OidcTokenRejectedError>()(
  'OidcTokenRejectedError',
  { reason: Schema.String },
) {}

/** GitHub's signing keys can't be fetched, so the token can't be judged either way. */
export class SigningKeysUnavailableError extends Schema.TaggedError<SigningKeysUnavailableError>()(
  'SigningKeysUnavailableError',
  { reason: Schema.String },
) {}

const JwksSchema = Schema.Struct({ keys: Schema.Array(Schema.Unknown) });

const RsaJwkSchema = Schema.Struct({
  kid: Schema.String,
  kty: Schema.Literal('RSA'),
  n: Schema.String,
  e: Schema.String,
});

const NumericIdSchema = Schema.String.check(Schema.isPattern(/^\d{1,15}$/u));

const RunClaimsSchema = Schema.Struct({
  repository: Schema.TemplateLiteralParser([Schema.NonEmptyString, '/', Schema.NonEmptyString]),
  repository_id: NumericIdSchema,
  run_id: NumericIdSchema,
  run_attempt: NumericIdSchema,
  sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u)),
  event_name: Schema.Literals(['pull_request', 'issue_comment', 'workflow_dispatch']),
  workflow_ref: Schema.NonEmptyString,
  job_workflow_ref: Schema.optionalKey(Schema.String),
});

const WORKFLOW_SUFFIX = '/.github/workflows/codetinder.yml@';

const decodeRunClaims = Schema.decodeUnknownOption(RunClaimsSchema);
const decodeRsaJwk = (jwk: unknown) => Schema.decodeUnknownOption(RsaJwkSchema)(jwk);
const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const importKeys = Effect.fnUntraced(function* ({ keys }: typeof JwksSchema.Type) {
  const imported = yield* Effect.forEach(
    Arr.getSomes(keys.map(decodeRsaJwk)),
    ({ kid, kty, n, e }) =>
      Effect.promise(() =>
        crypto.subtle
          .importKey('jwk', { kty, n, e }, RSA, false, ['verify'])
          .then((key): Option.Option<readonly [string, CryptoKey]> => Option.some([kid, key]))
          .catch(() => Option.none()),
      ),
    { concurrency: 'unbounded' },
  );
  return new Map(Arr.getSomes(imported));
});

const decodeBase64url = (part: string) => Uint8Array.fromBase64(part, { alphabet: 'base64url' });

const parseJwt = (token: string) => {
  const [header, claims, signature, ...rest] = token.split('.');
  if (header === undefined || claims === undefined || signature === undefined) return undefined;
  if (rest.length > 0) return undefined;
  const decodeJson = (part: string) =>
    decodeJsonObject(new TextDecoder().decode(decodeBase64url(part)));
  try {
    const decodedHeader = decodeJson(header);
    const decodedClaims = decodeJson(claims);
    if (Option.isNone(decodedHeader) || Option.isNone(decodedClaims)) return undefined;
    return {
      header: decodedHeader.value,
      claims: decodedClaims.value,
      signature: decodeBase64url(signature),
      signed: new TextEncoder().encode(`${header}.${claims}`),
    };
  } catch {
    return undefined;
  }
};

const findClaimProblem = (
  claims: Readonly<Record<string, unknown>>,
  { audience, nowSeconds }: { readonly audience: string; readonly nowSeconds: number },
): string | undefined => {
  if (claims.iss !== OIDC_ISSUER) return 'wrong issuer';
  if (claims.aud !== audience) return 'wrong audience';
  if (!Predicate.isNumber(claims.exp)) return 'no expiry';
  if (!Predicate.isNumber(claims.nbf)) return 'no not-before';
  if (nowSeconds >= claims.exp + CLOCK_LEEWAY_SECONDS) return 'expired';
  if (nowSeconds < claims.nbf - CLOCK_LEEWAY_SECONDS) return 'not yet valid';
  return undefined;
};

/** The workflow run a verified token speaks for. */
export type VerifiedRun = {
  readonly repositoryId: number;
  readonly owner: string;
  readonly repo: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly eventName: typeof RunClaimsSchema.Type.event_name;
  readonly workflowRef: string;
  readonly sha: string;
};

/**
 * Verifies the OIDC token of a run of CodeTinder's workflow, over the signing keys it caches from
 * GitHub. Its audience is our own origin, `CODETINDER_URL`, so a token minted for another service
 * is refused.
 */
export class GitHubOidcVerifier extends Context.Service<
  GitHubOidcVerifier,
  {
    readonly verify: (
      token: string,
    ) => Effect.Effect<VerifiedRun, OidcTokenRejectedError | SigningKeysUnavailableError>;
  }
>()('@codetinder/github/GitHubOidcVerifier') {
  static readonly layer = Layer.effect(
    GitHubOidcVerifier,
    Effect.gen(function* () {
      const { origin: audience } = yield* Config.URL('CODETINDER_URL');
      const client = yield* HttpClient.HttpClient;
      const signingKeys = yield* Ref.make(new Map<string, CryptoKey>());
      const lastFetch = yield* Ref.make(
        Option.none<{ readonly atMs: number; readonly isOk: boolean }>(),
      );

      const fetchKeys = sendOnce(
        client,
        HttpClientRequest.get(OIDC_JWKS_URL),
        HttpClientResponse.schemaBodyJson(JwksSchema),
      ).pipe(Effect.flatMap(importKeys));

      // Each request fetches for itself, as a request waiting on another's fetch is cancelled as
      // hung on a Worker. So tokens that arrive together may each fetch, until one starts the cooldown.
      const refreshKeys = Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const isCoolingDown = Option.exists(
          yield* Ref.get(lastFetch),
          ({ atMs, isOk }) =>
            nowMs - atMs < (isOk ? REFETCH_COOLDOWN_MS : REFETCH_COOLDOWN_AFTER_FAILURE_MS),
        );
        if (isCoolingDown) return;
        const fetched = yield* Effect.option(fetchKeys);
        // From when the fetch ended: one that timed out has otherwise already sat out its cooldown.
        const atMs = yield* Clock.currentTimeMillis;
        yield* Ref.set(lastFetch, Option.some({ atMs, isOk: Option.isSome(fetched) }));
        if (Option.isSome(fetched)) yield* Ref.set(signingKeys, fetched.value);
      });

      const reject = (reason: string) => Effect.fail(new OidcTokenRejectedError({ reason }));

      return GitHubOidcVerifier.of({
        verify: Effect.fn('GitHubOidcVerifier.verify')(function* (token) {
          const jwt = parseJwt(token);
          if (jwt === undefined) return yield* reject('malformed token');
          const { header, claims, signature, signed } = jwt;
          if (header.alg !== 'RS256') return yield* reject('algorithm is not RS256');
          const { kid } = header;
          if (!Predicate.isString(kid)) return yield* reject('no key ID');

          if (!(yield* Ref.get(signingKeys)).has(kid)) yield* refreshKeys;
          const key = (yield* Ref.get(signingKeys)).get(kid);
          if (key === undefined) {
            const hasFetchFailed = Option.exists(yield* Ref.get(lastFetch), ({ isOk }) => !isOk);
            return yield* hasFetchFailed
              ? new SigningKeysUnavailableError({ reason: 'could not fetch the JWKS' })
              : new OidcTokenRejectedError({ reason: 'unknown key ID' });
          }

          const isSigned = yield* Effect.promise(() =>
            crypto.subtle.verify(RSA, key, signature, signed).catch(() => false),
          );
          if (!isSigned) return yield* reject('bad signature');

          const nowMs = yield* Clock.currentTimeMillis;
          const problem = findClaimProblem(claims, { audience, nowSeconds: nowMs / 1000 });
          if (problem !== undefined) return yield* reject(problem);
          const run = decodeRunClaims(claims);
          if (Option.isNone(run)) return yield* reject('missing or unexpected run claims');
          const { workflow_ref, job_workflow_ref, repository } = run.value;
          const [owner, , repo] = repository;
          const expectedPrefix = `${owner}/${repo}${WORKFLOW_SUFFIX}`;
          const isCodetinderWorkflow =
            workflow_ref.startsWith(expectedPrefix) ||
            (job_workflow_ref !== undefined && job_workflow_ref.startsWith(expectedPrefix));
          if (!isCodetinderWorkflow) return yield* reject('not the codetinder.yml workflow');

          return {
            repositoryId: Number(run.value.repository_id),
            owner,
            repo,
            runId: run.value.run_id,
            runAttempt: run.value.run_attempt,
            eventName: run.value.event_name,
            workflowRef: workflow_ref,
            sha: run.value.sha,
          };
        }),
      });
    }),
  );
}
