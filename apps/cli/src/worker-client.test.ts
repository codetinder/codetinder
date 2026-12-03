import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as TestClock from 'effect/testing/TestClock';
import { JOB_SECRETS, type RecordedRequest, scriptedServer, testLayer } from './test-support';
import { WorkerClient } from './worker-client';

const TOKEN_ROUTE = 'GET /token?secret-query=1&audience=https%3A%2F%2Fcodetinder.dev';

const oidcEnv = { CODETINDER_OIDC_TOKEN: '' };

/** A server whose token endpoint numbers its tokens, and whose questions answer by `status`. */
const serverWith = (status: (attempt: number) => number) => {
  let tokens = 0;
  let attempts = 0;
  return scriptedServer(({ route }: RecordedRequest) => {
    if (route.startsWith('GET /token')) {
      tokens += 1;
      return { body: { value: `token-${tokens}` } };
    }
    attempts += 1;
    return { status: status(attempts), body: { questions: [] } };
  });
};

const askQuestions = Effect.gen(function* () {
  const { ci } = yield* WorkerClient;
  return yield* ci.questions();
});

describe('WorkerClient', () => {
  it.effect('mints a fresh token for each request, its audience joined to the query', () => {
    const server = serverWith(() => 200);
    return Effect.gen(function* () {
      yield* askQuestions;
      yield* askQuestions;
      assert.deepStrictEqual(
        server.requests.map(({ route, authorization }) => [route, authorization]),
        [
          [TOKEN_ROUTE, `Bearer ${JOB_SECRETS.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`],
          ['GET /api/ci/questions', 'Bearer token-1'],
          [TOKEN_ROUTE, `Bearer ${JOB_SECRETS.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`],
          ['GET /api/ci/questions', 'Bearer token-2'],
        ],
      );
    }).pipe(Effect.provide(server.layer), Effect.provide(testLayer(oidcEnv)));
  });

  it.effect('tries an unavailable server again, with another token', () => {
    const server = serverWith(attempt => (attempt === 1 ? 503 : 200));
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(askQuestions);
      yield* TestClock.adjust('5 seconds');
      const { questions } = yield* Fiber.join(fiber);
      assert.deepStrictEqual(questions, []);
      assert.deepStrictEqual(
        server.requests
          .filter(({ route }) => route === 'GET /api/ci/questions')
          .map(({ authorization }) => authorization),
        ['Bearer token-1', 'Bearer token-2'],
      );
    }).pipe(Effect.provide(server.layer), Effect.provide(testLayer(oidcEnv)));
  });

  it.effect('uses CODETINDER_OIDC_TOKEN when it is set', () => {
    const server = serverWith(() => 200);
    return Effect.gen(function* () {
      yield* askQuestions;
      assert.deepStrictEqual(
        server.requests.map(({ authorization }) => authorization),
        [`Bearer ${JOB_SECRETS.CODETINDER_OIDC_TOKEN}`],
      );
    }).pipe(Effect.provide(server.layer), Effect.provide(testLayer()));
  });

  it.effect('says which permission is missing outside a job that can mint one', () => {
    const server = serverWith(() => 200);
    return Effect.gen(function* () {
      const error = yield* askQuestions.pipe(Effect.provide(server.layer), Effect.flip);
      assert.include(error, { _tag: 'UserError' });
      assert.include(error.message, 'id-token: write');
    }).pipe(
      Effect.provide(
        testLayer({
          ...oidcEnv,
          ACTIONS_ID_TOKEN_REQUEST_URL: '',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: '',
        }),
      ),
    );
  });
});
