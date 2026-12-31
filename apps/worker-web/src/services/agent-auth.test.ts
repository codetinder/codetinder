import { GitHubProjectIdSchema } from '@codetinder/api/github';
import { generateRsaKey, privateKeyForms } from '@codetinder/github/testing';
import { describe, expect, it } from '@effect/vitest';
import { createTestD1 } from '@internal/effect-worker/testing';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { makeWorkerLayer } from '../layer';
import { INITIAL_NOW_ISO, INITIAL_NOW_MS, migrationsDir, ORIGIN } from '../test-support';
import { AgentAuth } from './agent-auth';
import { toProjectId } from './repositories';

const appKey = (await privateKeyForms((await generateRsaKey()).privateKey)).base64Pem;

const makeAgentAuthTestLayer = () => {
  const d1 = createTestD1({ migrationsDir });
  const noopLimit = { limit: async () => ({ success: true }) } as unknown as RateLimit;
  const noopAssets = {
    fetch: async () => new Response(null, { status: 404 }),
  } as unknown as Fetcher;
  const env = {
    DB: d1.d1,
    ASSETS: noopAssets,
    API_LIMIT: noopLimit,
    SIGNUP_LIMIT: noopLimit,
    AUTH_REQUEST_LIMIT: noopLimit,
    GITHUB_APP_SLUG: 'codetinder',
    CODETINDER_URL: ORIGIN,
    DAILY_ROUND_LIMIT: '5000',
    DAILY_REPO_BYTES: '262144000',
    MAX_TOTAL_ROUND_BYTES: '8589934592',
    GITHUB_APP_ID: '1234',
    GITHUB_APP_CLIENT_ID: 'Iv1.client',
    GITHUB_APP_CLIENT_SECRET: 'client-secret',
    GITHUB_APP_PRIVATE_KEY: appKey,
    SESSION_SECRET: 'a-session-secret-of-32-characters',
  } as Env;
  // Reuses makeWorkerLayer so no internal service needs stubbing.
  return { d1, layer: makeWorkerLayer(env).pipe(Layer.orDie) };
};

describe('AgentAuth.listSummaries', () => {
  it.effect('returns an empty map without querying D1 when given no project ids', () => {
    const { d1, layer } = makeAgentAuthTestLayer();
    let statementCount = 0;
    d1.beforeStatement(/agent_auth/u, () => {
      statementCount += 1;
    });
    return Effect.gen(function* () {
      const agentAuth = yield* AgentAuth;
      const summaries = yield* agentAuth.listSummaries([]);
      expect(summaries.size).toBe(0);
      expect(statementCount).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect('queries more than 100 project ids in one statement via json_each', () => {
    const { d1, layer } = makeAgentAuthTestLayer();
    const insert = d1.sqlite.prepare(
      `INSERT INTO agent_auth
        (project_id, agent, epoch, generation, ciphertext, byte_size, updated_at)
       VALUES (?, ?, ?, 1, 'v1.cipher', 9, ?)`,
    );
    insert.run('gh:1', 'codex', 'a'.repeat(22), INITIAL_NOW_MS);
    insert.run('gh:120', 'claude', 'b'.repeat(22), INITIAL_NOW_MS + 60_000);
    insert.run('gh:999', 'grok', 'c'.repeat(22), INITIAL_NOW_MS + 120_000);

    const projectIds = Array.from({ length: 150 }, (_unused, index) =>
      GitHubProjectIdSchema.make(toProjectId(index + 1)),
    );
    let statementCount = 0;
    d1.beforeStatement(/SELECT project_id, agent, updated_at FROM agent_auth/u, () => {
      statementCount += 1;
    });

    return Effect.gen(function* () {
      const agentAuth = yield* AgentAuth;
      const summaries = yield* agentAuth.listSummaries(projectIds);
      expect(statementCount).toBe(1);
      expect(summaries).toEqual(
        new Map([
          ['gh:1', { agent: 'codex', updatedAt: INITIAL_NOW_ISO }],
          ['gh:120', { agent: 'claude', updatedAt: '2026-06-15T12:01:00.000Z' }],
        ]),
      );
    }).pipe(Effect.provide(layer));
  });
});
