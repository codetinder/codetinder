import { AGENT_AUTH_REQUEST_TTL_MS, MAX_AGENT_AUTH_CIPHERTEXT_CHARS } from '@codetinder/core';
import { describe, expect, it } from 'vitest';
import {
  MAX_PENDING_GLOBAL,
  MAX_PENDING_PER_REPO,
  SETTLED_REQUEST_GRACE_MS,
} from '../services/agent-auth';
import {
  type Answered,
  AUTH_REQUEST_ALLOWANCE,
  ORIGIN,
  testWorld,
  type World,
  withPullRequest,
} from '../test-support';

const REQUESTS = '/api/cli/agent-auth/requests';
const CI_AUTH = '/api/ci/agent-auth';
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;

const EPOCH_A = 'a'.repeat(22);
const EPOCH_B = 'b'.repeat(22);
const MISSING_ID = 'z'.repeat(22);
const ciphertextOf = (label: string) => `v1.${Buffer.from(label.repeat(40)).toString('base64')}`;

const UPLOAD = {
  repoFullName: 'acme/web',
  agent: 'codex',
  mode: 'subscription',
  epoch: EPOCH_A,
  ciphertext: ciphertextOf('first'),
} as const;

const upload = (world: World, changes: Record<string, unknown> = {}, ip = '203.0.113.7') =>
  world.sendJson('POST', REQUESTS, {
    body: { ...UPLOAD, ...changes },
    headers: { 'cf-connecting-ip': ip },
  });

const uploaded = async (world: World, changes?: Record<string, unknown>) => {
  const created = await upload(world, changes);
  if (created.status !== 200) throw new Error(`no request: ${JSON.stringify(created.body)}`);
  return created.body as { id: string; pollToken: string; userCode: string; expiresAt: string };
};

const poll = (world: World, id: string, authorization?: string) =>
  world.sendJson('GET', `${REQUESTS}/${id}/status`, {
    headers: authorization === undefined ? {} : { authorization },
  });

const signedIn = async (world: World) => ({
  ada: world.asUser(await world.signIn('ada')),
  bob: world.asUser(await world.signIn('bob')),
});

const approved = async (world: World, changes?: Record<string, unknown>) => {
  const { ada } = await signedIn(world);
  const { id } = await uploaded(world, changes);
  const decision = await ada('POST', `${REQUESTS}/${id}/approve`);
  if (decision.status !== 200) throw new Error(`not approved: ${JSON.stringify(decision.body)}`);
};

const requestRows = (world: World) =>
  world.sqlite.prepare('SELECT * FROM agent_auth_requests ORDER BY created_at').all();
const authRows = (world: World) => world.sqlite.prepare('SELECT * FROM agent_auth').all();

const expireRequests = (world: World) =>
  world.sqlite.exec(`UPDATE agent_auth_requests SET expires_at = ${Date.now() - 1}`);

/** Pending requests of other repositories, as other people's CLIs would have made them. */
const fillWithRequests = (world: World, count: number, expiresAt: number) => {
  const insert = world.sqlite.prepare(`INSERT INTO agent_auth_requests
    (id, repo_key, repo_full_name, agent, mode, epoch, ciphertext, byte_size, user_code,
      poll_token_hash, created_at, expires_at)
    VALUES (?, ?, ?, 'codex', 'subscription', '${EPOCH_A}', 'x', 1, 'ABCD-EFGH', 'x', 0, ?)`);
  for (const index of Array.from({ length: count }).keys()) {
    const repoFullName = `other/repo-${index}`;
    insert.run(`other-${index}`, repoFullName, repoFullName, expiresAt);
  }
};

const expectRefused = (response: Answered, status: number, body: Record<string, unknown>) =>
  expect(response).toMatchObject({ status, body });

describe('POST /api/cli/agent-auth/requests', () => {
  it('holds the ciphertext for ten minutes, and answers with what the CLI shows and polls with', async () => {
    const world = testWorld();
    const before = Date.now();
    const created = await upload(world);
    expect(created.status).toBe(200);
    expect(created.headers.get('cache-control')).toBe('no-store');
    const { id, approveUrl, userCode, pollToken, expiresAt } = created.body;
    expect(id).toMatch(/^[\w-]{22}$/u);
    expect(pollToken).toMatch(/^[\w-]{43}$/u);
    expect(userCode).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/u);
    expect(approveUrl).toBe(`${ORIGIN}/cli/auth/${id}`);
    expect(expiresAt).toMatch(ISO_TIME);

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pollToken));
    const [row] = requestRows(world);
    expect(row).toMatchObject({
      id,
      repo_key: 'acme/web',
      repo_full_name: 'acme/web',
      agent: 'codex',
      mode: 'subscription',
      epoch: EPOCH_A,
      ciphertext: UPLOAD.ciphertext,
      byte_size: UPLOAD.ciphertext.length,
      user_code: userCode,
      poll_token_hash: Buffer.from(digest).toString('hex'),
      status: 'pending',
    });
    expect(Number(row?.created_at)).toBeGreaterThanOrEqual(before);
    expect(Number(row?.expires_at)).toBe(Number(row?.created_at) + AGENT_AUTH_REQUEST_TTL_MS);
    expect(JSON.stringify(row)).not.toContain(pollToken);
    expect(authRows(world)).toEqual([]);
  });

  it.each([
    ['a repository name without an owner', { repoFullName: 'web' }],
    ['a repository name of three parts', { repoFullName: 'acme/web/hooks' }],
    ['an owner that is the current directory', { repoFullName: './web' }],
    ['an owner that climbs out of the path', { repoFullName: '../web' }],
    ['a name that is the current directory', { repoFullName: 'acme/.' }],
    ['a name that climbs out of the path', { repoFullName: 'acme/..' }],
    ['an agent CodeTinder does not run', { agent: 'cursor' }],
    ['an unknown mode', { mode: 'password' }],
    ['a short epoch', { epoch: 'a'.repeat(21) }],
    ['a ciphertext too short to be one', { ciphertext: 'v1.AAAA' }],
    ['an unprefixed legacy 0.3 ciphertext', { ciphertext: 'A'.repeat(120) }],
    ['a ciphertext that is not base64', { ciphertext: `v1.${'{"token":"plain"}'.repeat(5)}` }],
    [
      'a ciphertext over the limit',
      { ciphertext: `v1.${'A'.repeat(MAX_AGENT_AUTH_CIPHERTEXT_CHARS - 2)}` },
    ],
  ])('refuses %s and stores nothing', async (_case, changes) => {
    const world = testWorld();
    expectRefused(await upload(world, changes), 400, { code: 'BadRequestError' });
    expect(requestRows(world)).toEqual([]);
  });

  it('takes the longest ciphertext there can be', async () => {
    const response = await upload(testWorld(), {
      ciphertext: `v1.${'A'.repeat(MAX_AGENT_AUTH_CIPHERTEXT_CHARS - 3)}`,
    });
    expect(response.status).toBe(200);
  });

  it('keeps a stricter allowance per address than the rest of /api', async () => {
    const world = testWorld();
    for (const index of Array.from({ length: AUTH_REQUEST_ALLOWANCE }).keys()) {
      expect((await upload(world, { repoFullName: `acme/repo-${index}` })).status).toBe(200);
    }
    expectRefused(await upload(world), 429, { code: 'RateLimitedError' });
    expect(requestRows(world)).toHaveLength(AUTH_REQUEST_ALLOWANCE);
    expect((await upload(world, {}, '2001:db8:0:42::1')).status).toBe(200);
    expect(world.authRequestLimit.keys.at(-1)).toBe('2001:0db8:0000:0042::/64');
  });

  it('lets only a few wait per repository in any casing, until one is decided or expires', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const requests = await Promise.all(
      Array.from({ length: MAX_PENDING_PER_REPO }, (_unused, index) =>
        uploaded(world, { repoFullName: index % 2 === 0 ? 'Acme/Web' : 'acme/web' }),
      ),
    );
    expectRefused(await upload(world, {}, '198.51.100.1'), 429, { code: 'RateLimitedError' });
    expectRefused(await upload(world, { repoFullName: 'ACME/WEB' }, '198.51.100.1'), 429, {
      code: 'RateLimitedError',
    });
    expect((await upload(world, { repoFullName: 'acme/api' }, '198.51.100.1')).status).toBe(200);

    await ada('POST', `${REQUESTS}/${requests[0]?.id}/reject`);
    expect((await upload(world, {}, '198.51.100.1')).status).toBe(200);
    expect((await upload(world, {}, '198.51.100.1')).status).toBe(429);

    expireRequests(world);
    expect((await upload(world, {}, '198.51.100.1')).status).toBe(200);
  });

  it('lets only so many wait in all, and drops the expired ones on the way', async () => {
    const world = testWorld();
    fillWithRequests(world, MAX_PENDING_GLOBAL, Date.now() + 60_000);
    expectRefused(await upload(world), 429, { code: 'RateLimitedError' });
    expect(world.count('agent_auth_requests')).toBe(MAX_PENDING_GLOBAL);
    expireRequests(world);
    expect((await upload(world)).status).toBe(200);
    expect(world.count('agent_auth_requests')).toBe(1);
  });

  it('keeps decided requests briefly past expiry so a late CLI poll still sees the outcome', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const created = await uploaded(world);
    await ada('POST', `${REQUESTS}/${created.id}/approve`);
    world.sqlite.exec(`UPDATE agent_auth_requests SET expires_at = ${Date.now() - 1_000}`);
    expect((await upload(world, { repoFullName: 'acme/api' })).status).toBe(200);
    expect((await poll(world, created.id, `Bearer ${created.pollToken}`)).body).toEqual({
      status: 'approved',
    });
    world.sqlite.exec(
      `UPDATE agent_auth_requests SET expires_at = ${Date.now() - SETTLED_REQUEST_GRACE_MS - 1_000} WHERE id = '${created.id}'`,
    );
    // Cutoff applies immediately on read, without waiting for another upload to prune the row.
    expect((await poll(world, created.id, `Bearer ${created.pollToken}`)).status).toBe(404);
    expect((await ada('GET', `${REQUESTS}/${created.id}`)).status).toBe(404);
    expect((await upload(world, { repoFullName: 'acme/docs' })).status).toBe(200);
    expect(world.count('agent_auth_requests')).toBe(2);
  });

  it.each([
    '/api/cli/agent-auth/requests/',
    '/api/cli//agent-auth/requests',
    '/api/cli/agent-auth/request%73',
  ])('enforces the 128 KiB body cap on normalized route variant %s', async variant => {
    const world = testWorld();
    const response = await world.sendJson('POST', variant, {
      body: { ...UPLOAD, ciphertext: 'A'.repeat(128 * 1024 + 1) },
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    expectRefused(response, 413, { code: 'PayloadTooLargeError' });
  });
});

describe('GET /api/cli/agent-auth/requests/:id/status', () => {
  it('follows the request from pending to its decision', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const first = await uploaded(world);
    const second = await uploaded(world);
    const statusOf = async ({ id, pollToken }: typeof first) =>
      (await poll(world, id, `Bearer ${pollToken}`)).body;
    expect(await statusOf(first)).toEqual({ status: 'pending' });
    await ada('POST', `${REQUESTS}/${first.id}/approve`);
    await ada('POST', `${REQUESTS}/${second.id}/reject`);
    expect(await statusOf(first)).toEqual({ status: 'approved' });
    expect(await statusOf(second)).toEqual({ status: 'rejected' });
  });

  it('says a request nobody decided has expired, and keeps a decision that was made', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const decided = await uploaded(world);
    const undecided = await uploaded(world);
    await ada('POST', `${REQUESTS}/${decided.id}/approve`);
    expireRequests(world);
    expect((await poll(world, decided.id, `Bearer ${decided.pollToken}`)).body.status).toBe(
      'approved',
    );
    expect((await poll(world, undecided.id, `Bearer ${undecided.pollToken}`)).body.status).toBe(
      'expired',
    );
  });

  it('answers the same to a wrong token, none, and a request that isn’t there', async () => {
    const world = testWorld();
    const { id, pollToken } = await uploaded(world);
    const other = await uploaded(world);
    const answers = await Promise.all([
      poll(world, id),
      poll(world, id, pollToken),
      poll(world, id, `bearer ${pollToken}`),
      poll(world, id, `Bearer ${pollToken} extra`),
      poll(world, id, 'Bearer short'),
      poll(world, id, `Bearer ${other.pollToken}`),
      poll(world, MISSING_ID, `Bearer ${pollToken}`),
      poll(world, MISSING_ID),
    ]);
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([404]));
    expect(new Set(answers.map(({ body }) => JSON.stringify(body))).size).toBe(1);
    expect(answers[0]?.body.code).toBe('NotFoundError');
  });
});

describe('GET /api/cli/agent-auth/requests/:id', () => {
  it('shows who may approve it what they would approve', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id, userCode, expiresAt } = await uploaded(world);
    const shown = await ada('GET', `${REQUESTS}/${id}`);
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({
      id,
      repoFullName: 'acme/web',
      repoHtmlUrl: 'https://github.com/acme/web',
      agent: 'codex',
      mode: 'subscription',
      userCode,
      status: 'pending',
      expiresAt,
      isAppInstalled: true,
      appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
    });
  });

  it('names the repository as GitHub does, however the upload cased it', async () => {
    const world = testWorld();
    await approved(world, { agent: 'claude' });
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world, { repoFullName: 'Acme/WEB' });
    expect((await ada('GET', `${REQUESTS}/${id}`)).body).toMatchObject({
      repoFullName: 'acme/web',
      repoHtmlUrl: 'https://github.com/acme/web',
      existingAgent: 'claude',
    });
  });

  it('names the agent an approval would replace, and says when the app isn’t installed', async () => {
    const world = testWorld();
    await approved(world, { agent: 'claude' });
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    world.github.state.isInstalled = false;
    expect((await ada('GET', `${REQUESTS}/${id}`)).body).toMatchObject({
      agent: 'codex',
      existingAgent: 'claude',
      isAppInstalled: false,
      appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
    });
  });

  it('shows an expired request as expired', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    expireRequests(world);
    expect((await ada('GET', `${REQUESTS}/${id}`)).body.status).toBe('expired');
  });
});

describe('who may see and decide on a request', () => {
  const ROUTES = [
    ['GET', ''],
    ['POST', '/approve'],
    ['POST', '/reject'],
  ] as const;

  it.each(ROUTES)('%s …%s needs a sign-in', async (method, action) => {
    const world = testWorld();
    const { id, pollToken } = await uploaded(world);
    const response = await world.sendJson(method, `${REQUESTS}/${id}${action}`, {
      headers: { authorization: `Bearer ${pollToken}` },
    });
    expectRefused(response, 401, { code: 'UnauthorizedError' });
    expect(authRows(world)).toEqual([]);
  });

  it.each(ROUTES)('%s …%s needs write access', async (method, action) => {
    const world = testWorld();
    const { bob } = await signedIn(world);
    const { id } = await uploaded(world);
    expectRefused(await bob(method, `${REQUESTS}/${id}${action}`), 403, { code: 'ForbiddenError' });
    expect(requestRows(world)).toMatchObject([{ status: 'pending' }]);
    expect(authRows(world)).toEqual([]);
  });

  it.each(ROUTES)(
    '%s …%s hides a request from who can’t see its repository',
    async (method, action) => {
      const world = testWorld();
      const { bob } = await signedIn(world);
      const { id } = await uploaded(world);
      world.github.state.permissions.bob = 'none';
      const hidden = await bob(method, `${REQUESTS}/${id}${action}`);
      const missing = await bob(method, `${REQUESTS}/${MISSING_ID}${action}`);
      expectRefused(hidden, 404, { code: 'NotFoundError' });
      expect(missing.status).toBe(404);
      expect(hidden.body).toEqual(missing.body);
      expect(authRows(world)).toEqual([]);
    },
  );

  it.each(ROUTES)(
    '%s …%s finds nothing for a repository that isn’t there',
    async (method, action) => {
      const world = testWorld();
      const { ada } = await signedIn(world);
      const { id } = await uploaded(world, { repoFullName: 'acme/secret' });
      const unresolved = await ada(method, `${REQUESTS}/${id}${action}`);
      const missing = await ada(method, `${REQUESTS}/${MISSING_ID}${action}`);
      expectRefused(unresolved, 404, { code: 'NotFoundError' });
      expect(unresolved.body).toEqual(missing.body);
      expect(requestRows(world)).toMatchObject([{ status: 'pending' }]);
      expect(authRows(world)).toEqual([]);
    },
  );

  it('takes a decision only from our own pages', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    const response = await ada('POST', `${REQUESTS}/${id}/approve`, undefined, {
      origin: 'https://other.example',
    });
    expect(response.status).toBe(401);
    expect(authRows(world)).toEqual([]);
  });
});

describe('POST /api/cli/agent-auth/requests/:id/approve', () => {
  it('makes the credential the repository’s, and keeps no second copy', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    expect(await ada('POST', `${REQUESTS}/${id}/approve`)).toMatchObject({
      status: 200,
      body: { status: 'approved' },
    });
    expect(authRows(world)).toMatchObject([
      {
        project_id: 'gh:42',
        agent: 'codex',
        epoch: EPOCH_A,
        generation: 1,
        ciphertext: UPLOAD.ciphertext,
        byte_size: UPLOAD.ciphertext.length,
      },
    ]);
    expect(requestRows(world)).toMatchObject([
      { status: 'approved', ciphertext: '', byte_size: 0 },
    ]);
  });

  it('stores it under the id of the repository its name leads to', async () => {
    const world = testWorld();
    await approved(world, { repoFullName: 'ACME/Web' });
    expect(authRows(world)).toMatchObject([{ project_id: 'gh:42' }]);
    expect((await world.asRun()('GET', CI_AUTH)).status).toBe(200);
  });

  it('waits for the app to be installed, and keeps the request', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    world.github.state.isInstalled = false;
    expectRefused(await ada('POST', `${REQUESTS}/${id}/approve`), 409, {
      code: 'ConflictError',
      reason: 'AppNotInstalled',
    });
    expect(requestRows(world)).toMatchObject([{ status: 'pending' }]);
    expect(authRows(world)).toEqual([]);
    world.github.state.isInstalled = true;
    expect((await ada('POST', `${REQUESTS}/${id}/approve`)).status).toBe(200);
  });

  it('replaces the credential before it, and starts its generations again', async () => {
    const world = testWorld();
    await approved(world);
    await world.asRun()('PUT', CI_AUTH, {
      agent: 'codex',
      epoch: EPOCH_A,
      expectedGeneration: 1,
      ciphertext: ciphertextOf('rotated'),
    });
    const ciphertext = ciphertextOf('second');
    await approved(world, { agent: 'grok', epoch: EPOCH_B, ciphertext });
    expect(authRows(world)).toMatchObject([
      { agent: 'grok', epoch: EPOCH_B, generation: 1, ciphertext, byte_size: ciphertext.length },
    ]);
  });

  it.each([
    ['approve', 'approve'],
    ['approve', 'reject'],
    ['reject', 'approve'],
    ['reject', 'reject'],
  ])('after %s refuses to %s', async (first, second) => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    await ada('POST', `${REQUESTS}/${id}/${first}`);
    const stored = authRows(world);
    expectRefused(await ada('POST', `${REQUESTS}/${id}/${second}`), 409, {
      code: 'ConflictError',
      reason: 'RequestSettled',
    });
    expect(authRows(world)).toEqual(stored);
  });

  it('lets one of two decisions made at once win', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    world.beforeStatement(/INSERT INTO agent_auth\b/u, () =>
      world.sqlite.exec(
        "UPDATE agent_auth_requests SET status = 'rejected', ciphertext = '', byte_size = 0",
      ),
    );
    expectRefused(await ada('POST', `${REQUESTS}/${id}/approve`), 409, {
      reason: 'RequestSettled',
    });
    expect(authRows(world)).toEqual([]);
  });

  it.each(['approve', 'reject'])('refuses to %s an expired request', async action => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    expireRequests(world);
    expectRefused(await ada('POST', `${REQUESTS}/${id}/${action}`), 409, {
      code: 'ConflictError',
      reason: 'RequestExpired',
    });
    expect(authRows(world)).toEqual([]);
  });

  it.each(['approve', 'reject'])('finds nothing to %s once the request is pruned', async action => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world);
    world.beforeStatement(/INSERT INTO agent_auth\b|UPDATE agent_auth_requests/u, () =>
      world.sqlite.exec('DELETE FROM agent_auth_requests'),
    );
    expectRefused(await ada('POST', `${REQUESTS}/${id}/${action}`), 404, { code: 'NotFoundError' });
    expect(authRows(world)).toEqual([]);
  });
});

describe('POST /api/cli/agent-auth/requests/:id/reject', () => {
  it('drops the ciphertext and leaves the repository’s credential alone', async () => {
    const world = testWorld();
    await approved(world);
    const stored = authRows(world);
    const { ada } = await signedIn(world);
    const { id } = await uploaded(world, { ciphertext: ciphertextOf('second'), epoch: EPOCH_B });
    expect(await ada('POST', `${REQUESTS}/${id}/reject`)).toMatchObject({
      status: 200,
      body: { status: 'rejected' },
    });
    expect(authRows(world)).toEqual(stored);
    const rejected = requestRows(world).find(row => row.id === id);
    expect(rejected).toMatchObject({ status: 'rejected', ciphertext: '', byte_size: 0 });
  });
});

describe('/api/ci/agent-auth', () => {
  const ROTATION = {
    agent: 'codex',
    epoch: EPOCH_A,
    expectedGeneration: 1,
    ciphertext: ciphertextOf('rotated'),
  } as const;

  it('gives a run its own repository’s credential', async () => {
    const world = testWorld();
    await approved(world);
    const found = await world.asRun()('GET', CI_AUTH);
    expect(found).toMatchObject({
      status: 200,
      body: {
        projectId: 'gh:42',
        agent: 'codex',
        epoch: EPOCH_A,
        generation: 1,
        ciphertext: UPLOAD.ciphertext,
      },
    });
    expect(found.body.updatedAt).toMatch(ISO_TIME);
    expect(found.headers.get('cache-control')).toBe('no-store');
  });

  it('has none for a repository whose upload nobody approved', async () => {
    const world = testWorld();
    await uploaded(world);
    expectRefused(await world.asRun()('GET', CI_AUTH), 404, { code: 'NotFoundError' });
    expectRefused(await world.asRun()('PUT', CI_AUTH, ROTATION), 404, { code: 'NotFoundError' });
    expect(authRows(world)).toEqual([]);
  });

  it('is for runs alone, and only where the app is installed', async () => {
    const world = testWorld();
    await approved(world);
    const { ada } = await signedIn(world);
    expect((await ada('GET', CI_AUTH)).status).toBe(401);
    expect((await ada('PUT', CI_AUTH, ROTATION)).status).toBe(401);
    world.github.state.isInstalled = false;
    expect((await world.asRun()('GET', CI_AUTH)).status).toBe(403);
    expect((await world.asRun()('PUT', CI_AUTH, ROTATION)).status).toBe(403);
    expect(authRows(world)).toMatchObject([{ generation: 1 }]);
  });

  it('rotates to the next generation, and answers a retry as at first', async () => {
    const world = testWorld();
    await approved(world);
    const run = world.asRun();
    for (const _attempt of ['first', 'retry']) {
      expect(await run('PUT', CI_AUTH, ROTATION)).toMatchObject({
        status: 200,
        body: { generation: 2 },
      });
    }
    expect(authRows(world)).toMatchObject([
      {
        generation: 2,
        ciphertext: ROTATION.ciphertext,
        byte_size: ROTATION.ciphertext.length,
      },
    ]);
    const next = { ...ROTATION, expectedGeneration: 2, ciphertext: ciphertextOf('again') };
    expect((await run('PUT', CI_AUTH, next)).body).toEqual({ generation: 3 });
    expect((await run('GET', CI_AUTH)).body).toMatchObject({
      generation: 3,
      ciphertext: next.ciphertext,
    });
  });

  it('lets one of two runs rotate a generation', async () => {
    const world = testWorld();
    await approved(world);
    const answers = await Promise.all(
      ['left', 'right'].map(label =>
        world.asRun()('PUT', CI_AUTH, { ...ROTATION, ciphertext: ciphertextOf(label) }),
      ),
    );
    expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)?.body).toMatchObject({
      code: 'ConflictError',
      reason: 'GenerationMismatch',
    });
    expect(authRows(world)).toMatchObject([{ generation: 2 }]);
  });

  it.each([
    ['a generation that isn’t there yet', { expectedGeneration: 2 }, 'GenerationMismatch'],
    ['another epoch', { epoch: EPOCH_B }, 'EpochMismatch'],
    ['another agent', { agent: 'grok' }, 'EpochMismatch'],
  ])('refuses to rotate from %s', async (_case, changes, reason) => {
    const world = testWorld();
    await approved(world);
    expectRefused(await world.asRun()('PUT', CI_AUTH, { ...ROTATION, ...changes }), 409, {
      code: 'ConflictError',
      reason,
    });
    expect(authRows(world)).toMatchObject([{ generation: 1, ciphertext: UPLOAD.ciphertext }]);
  });

  it('refuses to rotate a credential that never does', async () => {
    const world = testWorld();
    await approved(world, { agent: 'claude' });
    expectRefused(await world.asRun()('PUT', CI_AUTH, { ...ROTATION, agent: 'claude' }), 400, {
      code: 'BadRequestError',
    });
    expect(authRows(world)).toMatchObject([{ generation: 1, ciphertext: UPLOAD.ciphertext }]);
  });
});

describe('GET /api/repos/:owner/:repo', () => {
  it('says which agent the repository has a credential for, and nothing else of it', async () => {
    const world = testWorld();
    withPullRequest(world);
    const { ada } = await signedIn(world);
    expect((await ada('GET', '/api/repos/acme/web')).body).not.toHaveProperty('agentAuth');
    await approved(world);
    const { agentAuth } = (await ada('GET', '/api/repos/acme/web')).body;
    expect(agentAuth).toEqual({ agent: 'codex', updatedAt: expect.stringMatching(ISO_TIME) });
  });
});

describe('DELETE /api/repos/:owner/:repo/agent-auth', () => {
  const CLEAR = '/api/repos/acme/web/agent-auth';

  /** acme/web with a credential and an upload of each status, beside another repository's rows. */
  const withStoredAuth = async (world: World) => {
    await approved(world);
    const users = await signedIn(world);
    const rejected = await uploaded(world);
    await users.ada('POST', `${REQUESTS}/${rejected.id}/reject`);
    const pending = await uploaded(world, { repoFullName: 'ACME/Web' });
    const other = await uploaded(world, { repoFullName: 'acme/api' });
    world.sqlite.exec(`INSERT INTO agent_auth
        (project_id, agent, epoch, generation, ciphertext, byte_size, updated_at)
      SELECT 'gh:7', agent, epoch, generation, ciphertext, byte_size, updated_at FROM agent_auth`);
    return { ...users, pending, other };
  };

  const storedRows = (world: World) => ({ auth: authRows(world), requests: requestRows(world) });

  it('wipes the repository’s credential and waiting uploads in any casing, and nothing else', async () => {
    const world = testWorld();
    const { ada, pending, other } = await withStoredAuth(world);
    expect(await ada('DELETE', CLEAR)).toMatchObject({ status: 204, body: undefined });
    expect(authRows(world)).toMatchObject([{ project_id: 'gh:7' }]);
    const requests = requestRows(world);
    expect(requests).toHaveLength(3);
    expect(requests.filter(({ status }) => status !== 'pending')).toMatchObject([
      { status: 'approved', ciphertext: '' },
      { status: 'rejected', ciphertext: '' },
    ]);
    expect(requests.filter(({ status }) => status === 'pending')).toMatchObject([{ id: other.id }]);
    expect((await poll(world, pending.id, `Bearer ${pending.pollToken}`)).status).toBe(404);
    expect((await world.asRun()('GET', CI_AUTH)).status).toBe(404);
  });

  it('matches the repository however the address cases it', async () => {
    const world = testWorld();
    const { ada } = await withStoredAuth(world);
    expect((await ada('DELETE', '/api/repos/Acme/WEB/agent-auth')).status).toBe(204);
    expect(authRows(world)).toMatchObject([{ project_id: 'gh:7' }]);
    expect(requestRows(world).filter(({ status }) => status === 'pending')).toMatchObject([
      { repo_key: 'acme/api' },
    ]);
  });

  it('succeeds again, and where nothing was ever stored', async () => {
    const world = testWorld();
    const { ada } = await signedIn(world);
    expect((await ada('DELETE', CLEAR)).status).toBe(204);
    expect((await ada('DELETE', CLEAR)).status).toBe(204);
    expect(storedRows(world)).toEqual({ auth: [], requests: [] });
  });

  it('works where the app isn’t installed', async () => {
    const world = testWorld();
    const { ada } = await withStoredAuth(world);
    world.github.state.isInstalled = false;
    expect((await ada('DELETE', CLEAR)).status).toBe(204);
    expect(authRows(world)).toMatchObject([{ project_id: 'gh:7' }]);
  });

  it('is refused without a sign-in, write access, our own origin or a repository', async () => {
    const world = testWorld();
    const { ada, bob } = await withStoredAuth(world);
    const stored = storedRows(world);
    expectRefused(await world.sendJson('DELETE', CLEAR), 401, { code: 'UnauthorizedError' });
    expectRefused(await bob('DELETE', CLEAR), 403, { code: 'ForbiddenError' });
    expectRefused(await ada('DELETE', CLEAR, undefined, { origin: 'https://other.example' }), 401, {
      code: 'UnauthorizedError',
    });
    expectRefused(await ada('DELETE', '/api/repos/acme/secret/agent-auth'), 404, {
      code: 'NotFoundError',
    });
    expect(storedRows(world)).toEqual(stored);
  });
});

describe('what is logged', () => {
  it('is never the ciphertext, the poll token or the code', async () => {
    const world = testWorld();
    const { ada, bob } = await signedIn(world);
    const { id, pollToken, userCode } = await uploaded(world);
    await poll(world, id, `Bearer ${pollToken}`);
    await bob('POST', `${REQUESTS}/${id}/approve`);
    await ada('POST', `${REQUESTS}/${id}/approve`);
    await ada('POST', `${REQUESTS}/${id}/approve`);
    // A stored row its schema refuses is a fault, and a fault is logged whole.
    world.sqlite.exec('UPDATE agent_auth SET generation = 0');
    expect((await world.asRun()('GET', CI_AUTH)).status).toBe(500);
    const logged = JSON.stringify(world.logs);
    expect(world.logs.length).toBeGreaterThan(0);
    for (const secret of [UPLOAD.ciphertext, pollToken, userCode]) {
      expect(logged).not.toContain(secret);
    }
  });
});
