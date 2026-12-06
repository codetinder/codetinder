/// <reference types="node" />
// Tests run the REAL code (real SQL through the real `D1Client` over an in-memory `node:sqlite` with
// every migration applied, the real services, HTTP app and guards) and fake only the edges: GitHub,
// the assets and the rate limit bindings.
import { fileURLToPath } from 'node:url';
import type { Round } from '@codetinder/core';
import { generateRsaKey, privateKeyForms } from '@codetinder/github/testing';
import { captureLogs, createTestD1 } from '@internal/effect-worker/testing';
import * as Clock from 'effect/Clock';
import * as DateTime from 'effect/DateTime';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as Layer from 'effect/Layer';
import * as Scope from 'effect/Scope';
import * as TestClock from 'effect/testing/TestClock';
import { onTestFinished } from 'vitest';
import { HttpApp } from './http/app';
import { makeWorkerLayer } from './layer';
import { APP_ID, fakeGitHub, REPO_ID } from './test-github';

export const migrationsDir = fileURLToPath(new URL('../migrations', import.meta.url).href);

export const ORIGIN = 'https://codetinder.dev';
export const APP_SHELL = '<!doctype html><title>The app</title>';
export const INITIAL_NOW_ISO = '2026-06-15T12:00:00.000Z';
export const INITIAL_NOW_MS = DateTime.toEpochMillis(DateTime.makeUnsafe(INITIAL_NOW_ISO));

const appKey = (await privateKeyForms((await generateRsaKey()).privateKey)).base64Pem;
const actionsKey = await generateRsaKey();
const jwks = {
  keys: [{ ...(await crypto.subtle.exportKey('jwk', actionsKey.publicKey)), kid: 'actions-1' }],
};

/** The rate limit binding: allows each key `limit` calls, never resets, and keeps the keys it saw. */
const fakeRateLimit = (limit: number): RateLimit & { readonly keys: string[] } => {
  const keys: string[] = [];
  return {
    keys,
    limit: async ({ key }: RateLimitOptions) => {
      keys.push(key);
      return { success: keys.filter(seen => seen === key).length <= limit };
    },
  };
};

/** The assets binding, over the one file the Worker asks it for, named as Cloudflare names it. */
const fakeAssets = {
  fetch: async (input: RequestInfo | URL) =>
    new URL(input instanceof Request ? input.url : input).pathname === '/_app/'
      ? new Response(APP_SHELL, { headers: { 'content-type': 'text/html' } })
      : new Response(null, { status: 307, headers: { location: '/_app/' } }),
} as unknown as Fetcher;

const encodePart = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export type RunClaims = {
  readonly event_name?: string;
  readonly run_id?: string;
  readonly repository?: string;
  readonly repository_id?: string;
  readonly aud?: string;
  readonly workflow_ref?: string;
};

/** The OIDC token of a workflow run in acme/web. */
export const runToken = async (claims: RunClaims = {}, nowMs = INITIAL_NOW_MS) => {
  const nowSeconds = Math.floor(nowMs / 1000);
  const signed = `${encodePart({ alg: 'RS256', kid: 'actions-1' })}.${encodePart({
    iss: 'https://token.actions.githubusercontent.com',
    aud: ORIGIN,
    exp: nowSeconds + 300,
    nbf: nowSeconds - 5,
    repository: 'acme/web',
    repository_id: String(REPO_ID),
    run_id: '9001',
    run_attempt: '1',
    sha: 'f'.repeat(40),
    event_name: 'pull_request',
    workflow_ref: 'acme/web/.github/workflows/codetinder.yml@refs/heads/main',
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    actionsKey.privateKey,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${Buffer.from(signature).toString('base64url')}`;
};

export type Answered = {
  readonly status: number;
  // biome-ignore lint/suspicious/noExplicitAny: a test reads the fields it expects of the JSON.
  readonly body: any;
  readonly headers: Headers;
};

const cookieValue = (response: Response, name: string) =>
  response.headers
    .getSetCookie()
    .find(cookie => cookie.startsWith(`${name}=`))
    ?.split(';')[0]
    ?.slice(name.length + 1);

/** `send` is the real HTTP app as a `fetch`. */
export const testWorld = ({
  vars = {},
  requestLimit = 1000,
}: {
  readonly vars?: Partial<
    Record<
      'DAILY_ROUND_LIMIT' | 'DAILY_REPO_BYTES' | 'MAX_TOTAL_ROUND_BYTES' | 'CODETINDER_URL',
      string
    >
  >;
  readonly requestLimit?: number;
} = {}) => {
  const d1 = createTestD1({ migrationsDir });
  const github = fakeGitHub({ jwks });
  const limit = fakeRateLimit(requestLimit);
  const signupLimit = fakeRateLimit(SIGNUP_ALLOWANCE);
  const authRequestLimit = fakeRateLimit(AUTH_REQUEST_ALLOWANCE);
  const logging = captureLogs();
  const clockScope = Scope.makeUnsafe();
  const testClock = Effect.runSync(
    TestClock.make({ warningDelay: '30 seconds' }).pipe(Scope.provide(clockScope)),
  );
  const initialNowNanos = BigInt(INITIAL_NOW_MS) * 1_000_000n;
  const sleepsStartedByMs = new Map<number, number>();
  const sleepWaiters: {
    readonly durationMs: number;
    readonly count: number;
    readonly resolve: () => void;
  }[] = [];
  const controlledClock: Clock.Clock = {
    currentTimeMillisUnsafe: () => INITIAL_NOW_MS + testClock.currentTimeMillisUnsafe(),
    currentTimeMillis: Effect.sync(() => INITIAL_NOW_MS + testClock.currentTimeMillisUnsafe()),
    currentTimeNanosUnsafe: () => initialNowNanos + testClock.currentTimeNanosUnsafe(),
    currentTimeNanos: Effect.sync(() => initialNowNanos + testClock.currentTimeNanosUnsafe()),
    monotonicTimeNanosUnsafe: () => testClock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: testClock.monotonicTimeNanos,
    sleep: duration =>
      Effect.suspend(() => {
        const durationMs = Duration.toMillis(duration);
        const started = (sleepsStartedByMs.get(durationMs) ?? 0) + 1;
        sleepsStartedByMs.set(durationMs, started);
        for (let index = sleepWaiters.length - 1; index >= 0; index -= 1) {
          const waiter = sleepWaiters[index];
          if (waiter !== undefined && waiter.durationMs === durationMs && started >= waiter.count) {
            sleepWaiters.splice(index, 1);
            waiter.resolve();
          }
        }
        return testClock.sleep(duration);
      }),
  };
  const waitForSleeps = (count: number, duration: Duration.Input): Promise<void> => {
    const durationMs = Duration.toMillis(Duration.fromInputUnsafe(duration));
    if ((sleepsStartedByMs.get(durationMs) ?? 0) >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    sleepWaiters.push({ durationMs, count, resolve });
    return promise;
  };
  const env = {
    DB: d1.d1,
    ASSETS: fakeAssets,
    API_LIMIT: limit,
    SIGNUP_LIMIT: signupLimit,
    AUTH_REQUEST_LIMIT: authRequestLimit,
    GITHUB_APP_SLUG: 'codetinder',
    CODETINDER_URL: ORIGIN,
    DAILY_ROUND_LIMIT: '5000',
    DAILY_REPO_BYTES: '262144000',
    MAX_TOTAL_ROUND_BYTES: '8589934592',
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_CLIENT_ID: 'Iv1.client',
    GITHUB_APP_CLIENT_SECRET: 'client-secret',
    GITHUB_APP_PRIVATE_KEY: appKey,
    SESSION_SECRET: 'a-session-secret-of-32-characters',
    ...vars,
  } as Env;
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApp.pipe(
      Layer.provideMerge(makeWorkerLayer(env)),
      Layer.provideMerge(logging.layer),
      Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, github.fetch)),
      Layer.provideMerge(Layer.succeed(Clock.Clock, controlledClock)),
    ),
    { disableLogger: true },
  );
  onTestFinished(async () => {
    await dispose();
    await Effect.runPromise(Scope.close(clockScope, Exit.void));
  });

  const send = (
    method: string,
    path: string,
    { body, headers = {} }: { body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const bytes = body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(body));
    return handler(
      new Request(`${ORIGIN}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          'cf-connecting-ip': '203.0.113.7',
          ...(bytes === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(bytes.length) }),
          ...headers,
        },
        ...(bytes === undefined ? {} : { body: bytes }),
      }),
    );
  };

  /** A body sent in chunks, as no client of ours does. */
  const sendStream = (path: string, body: ReadableStream) =>
    handler(
      new Request(`${ORIGIN}${path}`, { method: 'POST', body, duplex: 'half' } as RequestInit),
    );

  const sendJson = async (...request: Parameters<typeof send>): Promise<Answered> => {
    const response = await send(...request);
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? undefined : JSON.parse(text),
      headers: response.headers,
    };
  };

  /** Signs `login` in as a browser would, and answers with their session cookie. */
  const signIn = async (
    login: 'ada' | 'bob',
    tokens: Record<string, unknown> = { access_token: `ghu_${login}` },
  ) => {
    const started = await send('GET', '/auth/github/start');
    const state = new URL(started.headers.get('location') ?? '').searchParams.get('state');
    github.state.oauthAnswers.push(tokens);
    const finished = await send('GET', `/auth/github/callback?code=code-1&state=${state}`, {
      headers: { cookie: `codetinder_sign_in=${cookieValue(started, 'codetinder_sign_in')}` },
    });
    return `codetinder_session=${cookieValue(finished, 'codetinder_session')}`;
  };

  /** A request a signed-in person's page makes. */
  const asUser =
    (cookie: string) =>
    (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      sendJson(method, path, { body, headers: { cookie, origin: ORIGIN, ...headers } });

  /** A request a workflow run makes. */
  const asRun =
    (claims: RunClaims = {}) =>
    async (method: string, path: string, body?: unknown) =>
      sendJson(method, path, {
        body,
        headers: {
          authorization: `Bearer ${await runToken(claims, controlledClock.currentTimeMillisUnsafe())}`,
        },
      });

  return {
    ...d1,
    github,
    limit,
    signupLimit,
    authRequestLimit,
    logs: logging.logs,
    nowMs: () => controlledClock.currentTimeMillisUnsafe(),
    advance: (duration: Duration.Input) => Effect.runPromise(testClock.adjust(duration)),
    waitForSleeps,
    api: (request: Request) => handler(request),
    entries: () =>
      d1.sqlite.prepare('SELECT * FROM waitlist_entry ORDER BY id').all() as unknown as EntryRow[],
    send,
    sendStream,
    sendJson,
    signIn,
    asUser,
    asRun,
    totalBytes: () =>
      d1.sqlite.prepare('SELECT total_bytes FROM storage_stats WHERE id = 1').get()?.total_bytes,
    count: (table: string) => d1.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n,
  };
};

export type World = ReturnType<typeof testWorld>;

export type EntryRow = {
  id: number;
  email: string;
  email_normalised: string;
  platform: string | null;
  consent_version: string;
  joined_at: number;
};

/**
 * A signup as the site's form sends it: JSON bytes with their Content-Length, from our own origin. A
 * header given as `undefined` is left off. The body is bytes, so the runtime adds no Content-Type of
 * its own.
 */
export const jsonRequest = (
  body: unknown,
  headers: Record<string, string | undefined> = {},
  method = 'POST',
  path = '/api/waitlist',
) => {
  const bytes = new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
  const sent = {
    'content-type': 'application/json',
    'content-length': String(bytes.length),
    'cf-connecting-ip': '203.0.113.7',
    origin: ORIGIN,
    ...headers,
  };
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: Object.fromEntries(
      Object.entries(sent).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    ...(method === 'GET' || method === 'OPTIONS' ? {} : { body: bytes }),
  });
};

export const VALID = { email: 'ada@example.com', consent: 'v1' } as const;

/** How many signups per client the fake allows, as `SIGNUP_LIMIT` does in a minute. */
export const SIGNUP_ALLOWANCE = 5;

/** How many credential uploads per client the fake allows, as `AUTH_REQUEST_LIMIT` does in a minute. */
export const AUTH_REQUEST_ALLOWANCE = 10;

export const RUN_A = 'aaaaaaaa-0000-4000-8000-000000000000';
export const RUN_B = 'bbbbbbbb-0000-4000-8000-000000000000';

export const makeRound = ({
  reason = 'it loops by hand',
}: {
  readonly reason?: string;
} = {}): Round => ({
  version: 2,
  target: { file: 'src/sum.ts', symbol: 'sum', text: 'const sum = () => 1;' },
  reason,
  context: [],
  imports: [],
  cards: ['c1', 'c2', 'c3'].map((id, index) => ({
    id,
    operation: 'Rename Variable',
    change: 'Renamed a variable',
    principle: { id: `principle-${index}`, statement: 'Name things well.' },
    stance: 'supports',
    kind: 'explore',
    after: `const sum = () => ${index + 2};`,
  })),
});

/** acme/web with CodeTinder set up, and a pull request that changes two files. */
export const withPullRequest = (world: World) => {
  world.github.push('main', {
    'README.md': '# Web\n',
    'package.json': '{}',
    'run.sh': { mode: '100755', content: 'echo 1\n' },
    '.github/workflows/codetinder.yml': 'name: CodeTinder\n',
  });
  const headSha = world.github.push('feature/x', {
    'src/sum.ts': 'const sum = () => 1;\n',
    'run.sh': { mode: '100755', content: 'echo 2\n' },
    'package.json': '{ "name": "web" }',
  });
  const { number: prNumber } = world.github.openPull({ headBranch: 'feature/x' });
  return { headSha, prNumber };
};

/** A round stored on that pull request, as a run stores it. */
export const withRound = async (world: World, round = makeRound()) => {
  const { headSha, prNumber } = withPullRequest(world);
  const run = world.asRun();
  await run('POST', '/api/ci/claims', { prNumber, runId: RUN_A, event: 'pull_request' });
  const created = await run('POST', '/api/ci/rounds', {
    prNumber,
    headSha,
    runId: RUN_A,
    tone: 'plain',
    round,
  });
  if (created.status !== 200) throw new Error(`no round: ${JSON.stringify(created.body)}`);
  return { headSha, prNumber, roundId: created.body.id as string };
};
