import * as Clock from 'effect/Clock';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import {
  type GitHubError,
  GitHubUnavailableError,
  makeGitHubApi,
  missingAsNone,
  type RepoAccess,
  repoPath,
} from './api';

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

// GitHub takes a JWT of at most ten minutes, and refuses one issued in its future.
const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;

const PEM_BLOCK =
  /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([A-Za-z0-9+/=\s]+)-----END \1-----/u;

const derLength = (length: number): number[] => {
  if (length < 0x80) return [length];
  const digits = length.toString(16);
  const bytes = Uint8Array.fromHex(digits.length % 2 === 0 ? digits : `0${digits}`);
  return [0x80 | bytes.length, ...bytes];
};

const der = (tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array([tag, ...derLength(content.length), ...content]);

const PKCS8_VERSION = [0x02, 0x01, 0x00];
// The AlgorithmIdentifier of rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters.
const RSA_ENCRYPTION = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/** WebCrypto imports only PKCS#8, and GitHub hands out PKCS#1: the same key without its envelope. */
const pkcs1ToPkcs8 = (pkcs1: Uint8Array) =>
  der(0x30, new Uint8Array([...PKCS8_VERSION, ...RSA_ENCRYPTION, ...der(0x04, pkcs1)]));

/**
 * The app's private key as PKCS#8 DER, from a PEM of either kind, or that PEM in base64 so it fits
 * on one line of a secret store. Newlines written as `\n` are read as newlines.
 */
export const parsePrivateKey = (privateKey: string): Uint8Array<ArrayBuffer> => {
  const pem = privateKey.includes('-----BEGIN')
    ? privateKey.replaceAll('\\n', '\n')
    : new TextDecoder().decode(Uint8Array.fromBase64(privateKey));
  const [, label, body] = PEM_BLOCK.exec(pem) ?? [];
  if (label === undefined || body === undefined) {
    throw new Error('the GitHub App private key is not an RSA private key in PEM');
  }
  const key = Uint8Array.fromBase64(body);
  return label === 'PRIVATE KEY' ? key : pkcs1ToPkcs8(key);
};

const base64UrlJson = (value: unknown) =>
  new TextEncoder()
    .encode(JSON.stringify(value))
    .toBase64({ alphabet: 'base64url', omitPadding: true });

/** A JWT that authenticates as the app itself, to look up installations and mint their tokens. */
export const mintAppJwt = async ({
  appId,
  privateKey,
  nowSeconds,
}: {
  readonly appId: string;
  readonly privateKey: string;
  readonly nowSeconds: number;
}): Promise<string> => {
  const key = await crypto.subtle.importKey('pkcs8', parsePrivateKey(privateKey), RSA, false, [
    'sign',
  ]);
  const signed = `${base64UrlJson({ alg: 'RS256', typ: 'JWT' })}.${base64UrlJson({
    iat: nowSeconds - JWT_BACKDATE_SECONDS,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
    iss: appId,
  })}`;
  const signature = await crypto.subtle.sign(RSA, key, new TextEncoder().encode(signed));
  return `${signed}.${new Uint8Array(signature).toBase64({ alphabet: 'base64url', omitPadding: true })}`;
};

const InstallationSchema = Schema.Struct({
  id: Schema.Int,
  suspended_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const InstallationTokenSchema = Schema.Struct({
  token: Schema.RedactedFromValue(Schema.String),
});

export type Installation = { readonly installationId: number };

/** The CodeTinder GitHub App, acting as itself. */
export class GitHubApp extends Context.Service<
  GitHubApp,
  {
    /** The app's id: what marks a comment as ours. */
    readonly appId: string;
    /** None when the app isn't installed on the repository, or its installation is suspended. */
    readonly getRepoInstallation: (
      repository: Pick<RepoAccess, 'owner' | 'repo'>,
    ) => Effect.Effect<Option.Option<Installation>, GitHubError>;
    /** As `getRepoInstallation`, by the id a rename doesn't change. */
    readonly getRepoInstallationById: (
      repositoryId: number,
    ) => Effect.Effect<Option.Option<Installation>, GitHubError>;
    /** A token that reaches this one repository, whatever else the installation covers. */
    readonly mintInstallationToken: (
      grant: Installation & { readonly repositoryId: number },
    ) => Effect.Effect<Redacted.Redacted<string>, GitHubError>;
  }
>()('@codetinder/github/GitHubApp') {
  static readonly layer = Layer.effect(
    GitHubApp,
    Effect.gen(function* () {
      const api = makeGitHubApi(yield* HttpClient.HttpClient);
      const appId = yield* Config.NonEmptyString('GITHUB_APP_ID');
      const privateKey = yield* Config.Redacted('GITHUB_APP_PRIVATE_KEY');

      const appJwt = Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const jwt = yield* Effect.tryPromise(() =>
          mintAppJwt({
            appId,
            privateKey: Redacted.value(privateKey),
            nowSeconds: Math.floor(nowMs / 1000),
          }),
        ).pipe(
          // Not the cause: WebCrypto's and the decoder's errors may quote the key.
          Effect.catchTag(
            'UnknownError',
            () =>
              new GitHubUnavailableError({
                message: "GITHUB_APP_PRIVATE_KEY can't sign: it must be the app's RSA key",
              }),
          ),
        );
        return Redacted.make(jwt);
      });

      const installationAt = Effect.fnUntraced(function* (path: string) {
        const installation = yield* missingAsNone(
          api.json(yield* appJwt, HttpClientRequest.get(path), InstallationSchema),
        );
        return installation.pipe(
          Option.filter(({ suspended_at }) => suspended_at === undefined || suspended_at === null),
          Option.map(({ id }) => ({ installationId: id })),
        );
      });

      return GitHubApp.of({
        appId,
        getRepoInstallation: Effect.fn('GitHubApp.getRepoInstallation')(repository =>
          installationAt(`${repoPath(repository)}/installation`),
        ),
        getRepoInstallationById: Effect.fn('GitHubApp.getRepoInstallationById')(repositoryId =>
          installationAt(`/repositories/${repositoryId}/installation`),
        ),
        mintInstallationToken: Effect.fn('GitHubApp.mintInstallationToken')(function* ({
          installationId,
          repositoryId,
        }) {
          const { token } = yield* api.json(
            yield* appJwt,
            HttpClientRequest.post(`/app/installations/${installationId}/access_tokens`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ repository_ids: [repositoryId] }),
            ),
            InstallationTokenSchema,
          );
          return token;
        }),
      });
    }),
  );
}
