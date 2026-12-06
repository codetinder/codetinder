import { describe, expect, it } from 'vitest';
import { testWorld } from '../test-support';

const INSTALLATION_PATH = '/repos/acme/web/installation';
const MINT_TOKEN_PATH = '/app/installations/7/access_tokens';

const seededWorld = async (login: 'ada' | 'bob' = 'ada') => {
  const world = testWorld();
  world.github.push('main', { 'README.md': '# Web\n' });
  const user = world.asUser(await world.signIn(login));
  world.github.requests.length = 0;
  return { world, user };
};

describe('Setup.getRepo installation check', () => {
  it('checks installation without minting an installation token', async () => {
    const { world, user } = await seededWorld();

    const response = await user('GET', '/api/repos/acme/web');

    expect(response.status).toBe(200);
    expect(world.github.countCalls('GET', INSTALLATION_PATH)).toBe(1);
    expect(world.github.countCalls('POST', MINT_TOKEN_PATH)).toBe(0);
  });

  it('returns the install-URL 404 when the app is not installed, even if user reads fail', async () => {
    const { world, user } = await seededWorld();
    world.github.state.isInstalled = false;
    world.github.state.interceptors.set('POST /graphql', () =>
      Response.json({ message: 'Resource not accessible by integration' }, { status: 403 }),
    );

    const response = await user('GET', '/api/repos/acme/web');

    expect(response).toMatchObject({
      status: 404,
      body: {
        code: 'NotFoundError',
        message:
          "CodeTinder's GitHub App isn't installed on acme/web. Install it at https://github.com/apps/codetinder/installations/new.",
      },
    });
    expect(world.github.countCalls('POST', MINT_TOKEN_PATH)).toBe(0);
  });

  it('treats a suspended installation as not installed without minting a token', async () => {
    const { world, user } = await seededWorld();
    world.github.state.interceptors.set(`GET ${INSTALLATION_PATH}`, () =>
      Response.json({ id: 7, suspended_at: '2026-12-01T00:00:00Z' }),
    );

    const response = await user('GET', '/api/repos/acme/web');

    expect(response).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
    expect(response.body.message).toContain('/apps/codetinder/installations/new');
    expect(world.github.countCalls('POST', MINT_TOKEN_PATH)).toBe(0);
  });

  it('gates on read access before checking installation or reading repo state', async () => {
    const { world, user: bob } = await seededWorld('bob');
    world.github.state.permissions.bob = 'none';

    const hidden = await bob('GET', '/api/repos/acme/web');

    expect(hidden).toMatchObject({
      status: 404,
      body: {
        code: 'NotFoundError',
        message: 'There is no acme/web that you can see on GitHub.',
      },
    });
    expect(world.github.countCalls('GET', INSTALLATION_PATH)).toBe(0);
    expect(world.github.countCalls('POST', '/graphql')).toBe(0);
    expect(world.github.countCalls('POST', MINT_TOKEN_PATH)).toBe(0);
  });

  it('still mints an installation token for Setup.plan which reads as the app', async () => {
    const { world, user } = await seededWorld();

    const response = await user('GET', '/api/repos/acme/web/setup-plan');

    expect(response.status).toBe(200);
    expect(world.github.countCalls('POST', MINT_TOKEN_PATH)).toBe(1);
  });
});
