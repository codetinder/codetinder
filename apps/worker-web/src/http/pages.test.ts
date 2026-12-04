import { encodeQrPng } from '@codetinder/github';
import { describe, expect, it } from 'vitest';
import { APP_SHELL, ORIGIN, testWorld } from '../test-support';

describe("the app's pages", () => {
  it.each([
    '/projects',
    '/projects/acme/web',
    '/projects?q=1',
    '/rounds/AbCdEf123456',
    '/cli/auth/AbCdEf1234567890AbCdEf',
  ])('answers %s with the shell and its headers', async path => {
    const world = testWorld();
    const response = await world.send('GET', path);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(APP_SHELL);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': path.startsWith('/cli/')
        ? 'no-referrer'
        : 'strict-origin-when-cross-origin',
    });
    // A page is as cheap as a file: no allowance spent, nothing asked of GitHub.
    expect(world.limit.keys).toEqual([]);
    expect(world.github.requests).toEqual([]);
  });
});

describe('GET /rounds/:id/qr.png', () => {
  it("draws the round's URL, cacheable for good, without asking whether it exists", async () => {
    const world = testWorld();
    const response = await world.send('GET', '/rounds/AbCdEf123456/qr.png');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    const png = new Uint8Array(await response.arrayBuffer());
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png).toEqual(encodeQrPng(`${ORIGIN}/rounds/AbCdEf123456`));
  });

  it.each(['short', 'AbCdEf1234567', 'AbCdEf12345-'])('has none for %s', async id => {
    const response = await testWorld().send('GET', `/rounds/${id}/qr.png`);
    expect(response.status).toBe(404);
  });
});

describe('every request to /api and /auth', () => {
  it('spends its address’s allowance, and is refused past it', async () => {
    const world = testWorld({ requestLimit: 2 });
    await world.send('GET', '/api/auth/me');
    await world.send('GET', '/auth/github/start');
    const limited = await world.sendJson('GET', '/api/auth/me');
    expect(limited).toMatchObject({ status: 429, body: { code: 'RateLimitedError' } });
    expect(limited.headers.get('cache-control')).toBe('no-store');
    const other = await world.send('GET', '/auth/github/start', {
      headers: { 'cf-connecting-ip': '2001:db8:0:42::1' },
    });
    expect(other.status).toBe(302);
    expect(world.limit.keys.at(-1)).toBe('2001:0db8:0000:0042::/64');
  });

  it('answers what it has no route for with a 404 in the API’s shape', async () => {
    for (const path of ['/api/nope', '/auth/nope', '/api/rounds']) {
      expect(await testWorld().sendJson('GET', path)).toMatchObject({
        status: 404,
        body: { code: 'NotFound' },
      });
    }
  });

  it.each([
    ['/api/ci/rounds', 1024 * 1024],
    ['/api/ci/learn/propose', 4 * 1024 * 1024],
    ['/api/ci/agent-auth', 128 * 1024, 'PUT'],
  ])(
    'refuses a body to %s over %d bytes, before looking at who sent it',
    async (path, bytes, method = 'POST') => {
      const world = testWorld();
      const sendSized = (contentLength: string) =>
        world.sendJson(method, path, { body: {}, headers: { 'content-length': contentLength } });
      expect(await sendSized(String(bytes + 1))).toMatchObject({
        status: 413,
        body: { code: 'PayloadTooLargeError' },
      });
      expect((await sendSized('1e9')).status).toBe(413);
      expect((await sendSized(String(bytes))).status).toBe(401);
    },
  );

  it('refuses an agent credential upload over 128 KiB, which needs no sign-in', async () => {
    const world = testWorld();
    const response = await world.sendJson('POST', '/api/cli/agent-auth/requests', {
      body: {},
      headers: { 'content-length': String(128 * 1024 + 1) },
    });
    expect(response).toMatchObject({ status: 413, body: { code: 'PayloadTooLargeError' } });
    expect(world.authRequestLimit.keys).toEqual([]);
  });

  it('refuses a body that says nothing of its length', async () => {
    const world = testWorld();
    const { readable, writable } = new TransformStream();
    void writable.close();
    const response = await world.sendStream('/api/ci/rounds', readable);
    expect(response.status).toBe(413);
  });
});
