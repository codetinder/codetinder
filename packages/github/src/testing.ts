import * as ConfigProvider from 'effect/ConfigProvider';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';

export type SentRequest = {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
};

export type Answer = {
  readonly status?: number;
  readonly json?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
};

/**
 * A GitHub that answers from `routes`, keyed `METHOD path` (the path as sent, without its query).
 * A route given a list answers one entry a call, its last entry from then on. Anything else is 404.
 */
export const scriptedGitHub = (
  routes: Readonly<
    Record<
      string,
      Answer | readonly Answer[] | ((request: SentRequest) => Answer | Promise<Answer>)
    >
  >,
) => {
  const sent: SentRequest[] = [];
  const calls = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname, origin } = new URL(request.url);
    const recorded = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: await request.text(),
    };
    sent.push(recorded);
    const key = `${request.method} ${origin === 'https://api.github.com' ? '' : origin}${pathname}`;
    const route = routes[key];
    const call = calls.get(key) ?? 0;
    calls.set(key, call + 1);
    const answer = await (() => {
      if (typeof route === 'function') return route(recorded);
      if (Array.isArray(route)) return route[Math.min(call, route.length - 1)];
      return route as Answer | undefined;
    })();
    if (answer === undefined) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (answer.status === 204) return new Response(null, { status: 204 });
    return Response.json(answer.json ?? {}, {
      status: answer.status ?? 200,
      ...(answer.headers !== undefined && { headers: answer.headers }),
    });
  };
  return {
    sent,
    /** The JSON body of each request sent to `key`, in order. */
    bodies: (key: string): unknown[] =>
      sent
        .filter(({ method, url }) => `${method} ${new URL(url).pathname}` === key)
        .map(({ body }) => JSON.parse(body)),
    layer: FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
  };
};

export const testConfig = (env: Readonly<Record<string, string>>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(env));

// Cast, as the Workers runtime's types name every key this could be and the DOM's only a pair.
export const generateRsaKey = () =>
  crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  ) as Promise<CryptoKeyPair>;

const pem = (label: string, bytes: Uint8Array) =>
  `-----BEGIN ${label}-----\n${(bytes.toBase64().match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`;

/** The private key in each form it can be stored in. */
export const privateKeyForms = async (key: CryptoKey) => {
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', key)) as ArrayBuffer);
  // The PKCS#1 key is what the OCTET STRING at the end of a PKCS#8 one holds: for a 2048-bit key,
  // everything past its 26 header bytes.
  const pkcs1Pem = pem('RSA PRIVATE KEY', pkcs8.subarray(26));
  const pkcs8Pem = pem('PRIVATE KEY', pkcs8);
  return {
    pkcs8,
    pkcs8Pem,
    pkcs1Pem,
    base64Pem: new TextEncoder().encode(pkcs1Pem).toBase64(),
    escapedPem: pkcs1Pem.replaceAll('\n', '\\n'),
  };
};

export const decodeJwtPart = (part: string | undefined): unknown =>
  JSON.parse(
    new TextDecoder().decode(Uint8Array.fromBase64(part ?? '', { alphabet: 'base64url' })),
  );
