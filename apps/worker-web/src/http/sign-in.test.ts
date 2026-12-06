import { describe, expect, it } from 'vitest';
import { ORIGIN, testWorld } from '../test-support';
import { safeReturnTo } from './routes/sign-in';

const cookiesOf = (response: Response) => response.headers.getSetCookie();

describe('safeReturnTo', () => {
  it.each([
    ['/rounds/AbCdEf123456', '/rounds/AbCdEf123456'],
    ['/projects/acme/web?tab=rounds#top', '/projects/acme/web?tab=rounds#top'],
    [undefined, '/projects'],
    ['', '/projects'],
    ['projects', '/projects'],
    ['https://evil.example/', '/projects'],
    ['//evil.example', '/projects'],
    ['///evil.example', '/projects'],
    ['/\\evil.example', '/projects'],
    ['/\t/evil.example', '/projects'],
    ['/\n/evil.example', '/projects'],
    ['javascript:alert(1)', '/projects'],
  ])('sends %j to %s', (returnTo, expected) => {
    expect(safeReturnTo(returnTo, ORIGIN)).toBe(expected);
  });
});

/** Goes to GitHub and back, as a browser that keeps the sign-in cookie. */
const start = async (world: ReturnType<typeof testWorld>, query = '') => {
  const started = await world.send('GET', `/auth/github/start${query}`);
  const authorize = new URL(started.headers.get('location') ?? '');
  const [cookie = ''] = cookiesOf(started)[0]?.split(';') ?? [];
  return { started, authorize, cookie, state: authorize.searchParams.get('state') };
};

describe('signing in', () => {
  it('sends the visitor to GitHub with a PKCE challenge, and keeps the verifier in their browser', async () => {
    const world = testWorld();
    const { started, authorize } = await start(world);
    expect(started.status).toBe(302);
    expect(started.headers.get('cache-control')).toBe('no-store');
    expect(`${authorize.origin}${authorize.pathname}`).toBe(
      'https://github.com/login/oauth/authorize',
    );
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/auth/github/callback`);
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(cookiesOf(started)).toHaveLength(1);
    expect(cookiesOf(started)[0]).toMatch(
      /^codetinder_sign_in=.+; Max-Age=600; Path=\/auth\/github; HttpOnly; Secure; SameSite=Lax$/,
    );
  });

  it('exchanges the code with the matching verifier, and signs the visitor in where they were going', async () => {
    const world = testWorld();
    const { authorize, cookie, state } = await start(world, '?returnTo=/rounds/AbCdEf123456');
    world.github.state.oauthAnswers.push({ access_token: 'ghu_ada' });
    const finished = await world.send('GET', `/auth/github/callback?code=c1&state=${state}`, {
      headers: { cookie },
    });
    expect(finished.status).toBe(302);
    expect(finished.headers.get('location')).toBe(`${ORIGIN}/rounds/AbCdEf123456`);

    const exchange = new URLSearchParams(
      world.github.requests.find(({ path }) => path === '/login/oauth/access_token')?.body,
    );
    expect(exchange.get('code')).toBe('c1');
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(exchange.get('code_verifier') ?? ''),
    );
    expect(Buffer.from(digest).toString('base64url')).toBe(
      authorize.searchParams.get('code_challenge'),
    );

    const [cleared, session] = cookiesOf(finished).toSorted().reverse();
    expect(cleared).toMatch(/^codetinder_sign_in=; Max-Age=0;.*Path=\/auth\/github/);
    expect(session).toMatch(
      /^codetinder_session=[A-Za-z0-9_-]{43}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    const me = await world.asUser(session?.split(';')[0] ?? '')('GET', '/api/auth/me');
    expect(me).toMatchObject({
      status: 200,
      body: {
        userId: 'gh:1',
        username: 'ada',
        appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
      },
    });
    expect(me.headers.get('cache-control')).toBe('no-store');
  });

  it('leaves out Secure only for a developer on http://localhost', async () => {
    const local = testWorld({ vars: { CODETINDER_URL: 'http://localhost:8791' } });
    const { started, authorize } = await start(local);
    expect(cookiesOf(started)[0]).not.toContain('Secure');
    expect(authorize.searchParams.get('redirect_uri')).toBe(
      'http://localhost:8791/auth/github/callback',
    );
  });

  it.each([
    ['another state', (state: string | null) => `code=c1&state=${state}x`, true],
    ["no cookie: someone else's link", (state: string | null) => `code=c1&state=${state}`, false],
    ['a visitor who said no', (state: string | null) => `error=access_denied&state=${state}`, true],
  ])(
    'refuses a callback with %s before asking GitHub anything',
    async (_case, query, hasCookie) => {
      const world = testWorld();
      const { cookie, state } = await start(world);
      const response = await world.send('GET', `/auth/github/callback?${query(state)}`, {
        headers: hasCookie ? { cookie } : {},
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('/auth/github/start');
      expect(cookiesOf(response).some(set => set.startsWith('codetinder_session'))).toBe(false);
      expect(world.github.requests).toEqual([]);
      expect(world.count('sessions')).toBe(0);
    },
  );

  it('starts over when GitHub sends someone back from installing the app, without a state of ours', async () => {
    const world = testWorld();
    const response = await world.send('GET', '/auth/github/callback?code=c1&installation_id=7');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/auth/github/start');
    expect(world.github.requests).toEqual([]);
  });

  it('signs nobody in on a spent code, or when GitHub is down', async () => {
    const world = testWorld();
    const spent = await start(world);
    const refused = await world.send('GET', `/auth/github/callback?code=c1&state=${spent.state}`, {
      headers: { cookie: spent.cookie },
    });
    expect(refused.status).toBe(400);
    world.github.state.interceptors.set('POST /login/oauth/access_token', () =>
      Response.json({}, { status: 503 }),
    );
    const down = await start(world);
    const failed = await world.send('GET', `/auth/github/callback?code=c1&state=${down.state}`, {
      headers: { cookie: down.cookie },
    });
    expect(failed.status).toBe(502);
    expect(world.count('sessions')).toBe(0);
  });

  it('replaces any previous session row when the same browser signs in again', async () => {
    const world = testWorld();
    const oldCookie = await world.signIn('ada');
    expect(world.count('sessions')).toBe(1);
    const { cookie: signInCookie, state } = await start(world);
    world.github.state.oauthAnswers.push({ access_token: 'ghu_ada' });
    const finished = await world.send('GET', `/auth/github/callback?code=c2&state=${state}`, {
      headers: { cookie: `${oldCookie}; ${signInCookie}` },
    });
    expect(finished.status).toBe(302);
    expect(world.count('sessions')).toBe(1);
    expect((await world.asUser(oldCookie)('GET', '/api/auth/me')).status).toBe(401);
  });
});

describe('a session', () => {
  it('keeps neither the cookie nor a GitHub token readable in the database', async () => {
    const world = testWorld();
    const cookie = await world.signIn('ada', {
      access_token: 'ghu_ada',
      expires_in: 28_800,
      refresh_token: 'ghr_ada',
    });
    const stored = JSON.stringify(world.sqlite.prepare('SELECT * FROM sessions').all());
    expect(stored).toContain('gh:1');
    for (const secret of ['ghu_ada', 'ghr_ada', cookie.split('=')[1] ?? '']) {
      expect(stored).not.toContain(secret);
    }
  });

  it('is needed, and must be a real one', async () => {
    const world = testWorld();
    for (const cookie of ['', 'codetinder_session=', 'codetinder_session=made-up']) {
      const response = await world.asUser(cookie)('GET', '/api/auth/me');
      expect(response).toMatchObject({ status: 401, body: { code: 'UnauthorizedError' } });
    }
  });

  it('writes only from our own origin, however the request got its cookie', async () => {
    const world = testWorld();
    const ada = world.asUser(await world.signIn('ada'));
    for (const origin of ['https://evil.example', 'https://sub.codetinder.dev', 'null']) {
      const response = await ada('POST', '/api/auth/logout', undefined, { origin });
      expect(response).toMatchObject({ status: 401, body: { code: 'UnauthorizedError' } });
      expect((await ada('POST', '/auth/logout', undefined, { origin })).status).toBe(403);
    }
    expect(world.count('sessions')).toBe(1);
    expect((await ada('GET', '/api/auth/me', undefined, { origin: 'null' })).status).toBe(200);
  });

  it.each([
    ['/api/auth/logout', 204],
    ['/auth/logout', 303],
  ])('ends at POST %s, for every copy of its cookie', async (path, status) => {
    const world = testWorld();
    const cookie = await world.signIn('ada');
    const response = await world.send('POST', path, { headers: { cookie, origin: ORIGIN } });
    expect(response.status).toBe(status);
    expect(cookiesOf(response)[0]).toMatch(/^codetinder_session=; Max-Age=0;.*Path=\//);
    expect(world.count('sessions')).toBe(0);
    expect((await world.asUser(cookie)('GET', '/api/auth/me')).status).toBe(401);
  });

  it('ends the session when stored token ciphertext is swapped across columns or sessions', async () => {
    const world = testWorld();
    const adaCookie = await world.signIn('ada', {
      access_token: 'ghu_ada',
      expires_in: 28_800,
      refresh_token: 'ghr_ada',
    });
    world.sqlite.exec('UPDATE sessions SET access_token_enc = refresh_token_enc');
    expect((await world.asUser(adaCookie)('GET', '/api/auth/me')).status).toBe(401);
    expect(world.count('sessions')).toBe(0);

    const firstCookie = await world.signIn('ada');
    const secondCookie = await world.signIn('bob');
    const rows = world.sqlite
      .prepare('SELECT id, access_token_enc FROM sessions ORDER BY user_id')
      .all() as { id: string; access_token_enc: string }[];
    world.sqlite
      .prepare('UPDATE sessions SET access_token_enc = ? WHERE id = ?')
      .run(rows[1]!.access_token_enc, rows[0]!.id);
    expect((await world.asUser(firstCookie)('GET', '/api/auth/me')).status).toBe(401);
    expect((await world.asUser(secondCookie)('GET', '/api/auth/me')).status).toBe(200);
    expect(world.count('sessions')).toBe(1);
  });

  it('still clears the cookie at POST /api/auth/logout when the session has expired', async () => {
    const world = testWorld();
    const cookie = await world.signIn('ada');
    await world.advance('30 days');
    const response = await world.send('POST', '/api/auth/logout', {
      headers: { cookie, origin: ORIGIN },
    });
    expect(response.status).toBe(204);
    expect(cookiesOf(response)[0]).toMatch(/^codetinder_session=; Max-Age=0;.*Path=\//);
    expect(world.count('sessions')).toBe(0);
  });

  it('ends after thirty days, and its row goes when the next person signs in', async () => {
    const world = testWorld();
    const ada = world.asUser(await world.signIn('ada'));
    await world.advance('30 days');
    expect((await ada('GET', '/api/auth/me')).status).toBe(401);
    const bob = world.asUser(await world.signIn('bob'));
    expect((await bob('GET', '/api/auth/me')).status).toBe(200);
    expect(world.count('sessions')).toBe(1);
  });
});

describe('an expired GitHub token', () => {
  const EXPIRING = { access_token: 'ghu_old', expires_in: 28_800, refresh_token: 'ghr_1' };
  const RENEWED = { access_token: 'ghu_ada', expires_in: 28_800, refresh_token: 'ghr_2' };

  const expiredWorld = async () => {
    const world = testWorld();
    world.github.state.userTokens.set('ghu_old', { id: 1, login: 'ada' });
    const ada = world.asUser(await world.signIn('ada', EXPIRING));
    await world.advance('28800 seconds');
    world.github.state.userTokens.delete('ghu_old');
    const refreshes = () =>
      world.github.requests.filter(({ body }) => body.includes('grant_type=refresh_token'));
    return { world, ada, refreshes };
  };

  it('is refreshed once for all the requests that find it expired together', async () => {
    const { world, ada, refreshes } = await expiredWorld();
    const refreshing = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    world.github.state.interceptors.set('POST /login/oauth/access_token', async () => {
      refreshing.resolve();
      await releaseRefresh.promise;
      return undefined;
    });
    world.github.state.oauthAnswers.push(RENEWED);
    let together: ReadonlyArray<ReturnType<typeof ada>> = [];
    let late: ReadonlyArray<ReturnType<typeof ada>> = [];
    try {
      together = Array.from({ length: 3 }, () => ada('GET', '/api/repos'));
      // These arrive while GitHub is still answering the single in-flight refresh.
      await refreshing.promise;
      late = Array.from({ length: 2 }, () => ada('GET', '/api/repos'));
      let waitingForSleeps = true;
      const earlyResponse = Promise.withResolvers<never>();
      void earlyResponse.promise.catch(() => undefined);
      for (const request of [...together, ...late]) {
        void request.then(
          response => {
            if (!waitingForSleeps) return;
            earlyResponse.reject(
              new Error(
                `request settled before waiters parked on the refresh lease (status=${String(response.status)})`,
              ),
            );
          },
          error => {
            if (!waitingForSleeps) return;
            earlyResponse.reject(error);
          },
        );
      }
      try {
        await Promise.race([world.waitForSleeps(4, '250 millis'), earlyResponse.promise]);
      } finally {
        waitingForSleeps = false;
      }
      expect(refreshes()).toHaveLength(1);

      releaseRefresh.resolve();
      expect((await Promise.race(together)).status).toBe(200);
      await world.advance('250 millis');
      const responses = await Promise.all([...together, ...late]);
      expect(responses.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
      expect(refreshes()).toHaveLength(1);
      expect(new URLSearchParams(refreshes()[0]?.body).get('refresh_token')).toBe('ghr_1');
    } finally {
      releaseRefresh.resolve();
    }

    // The new refresh token was stored: it is what the next refresh spends.
    world.github.state.interceptors.clear();
    await world.advance('28800 seconds');
    world.github.state.oauthAnswers.push({ ...RENEWED, refresh_token: 'ghr_3' });
    expect((await ada('GET', '/api/repos')).status).toBe(200);
    expect(refreshes()).toHaveLength(2);
    expect(new URLSearchParams(refreshes()[1]?.body).get('refresh_token')).toBe('ghr_2');
  });

  it('stays ended when the user signs out while a refresh is in flight', async () => {
    const { world, ada } = await expiredWorld();
    const refreshing = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    world.github.state.interceptors.set('POST /login/oauth/access_token', async () => {
      refreshing.resolve();
      await releaseRefresh.promise;
      return undefined;
    });
    world.github.state.oauthAnswers.push(RENEWED);
    try {
      const pending = ada('GET', '/api/repos');
      await refreshing.promise;
      expect((await ada('POST', '/api/auth/logout')).status).toBe(204);
      releaseRefresh.resolve();
      expect((await pending).status).toBe(401);
      expect(world.count('sessions')).toBe(0);
    } finally {
      releaseRefresh.resolve();
    }
  });

  it('is taken over from a request that died holding the lease', async () => {
    const { world, ada, refreshes } = await expiredWorld();
    world.sqlite.exec(`UPDATE sessions SET refresh_lease_until = ${world.nowMs() + 400}`);
    world.github.state.oauthAnswers.push(RENEWED);
    const pending = ada('GET', '/api/repos');
    await world.waitForSleeps(1, '250 millis');
    await world.advance('250 millis');
    await world.waitForSleeps(2, '250 millis');
    expect(refreshes()).toEqual([]);
    await world.advance('250 millis');
    expect((await pending).status).toBe(200);
    expect(refreshes()).toHaveLength(1);
  });

  it("ends the session when GitHub won't renew it, and not when GitHub is down", async () => {
    const { world, ada } = await expiredWorld();
    world.github.state.interceptors.set('POST /login/oauth/access_token', () =>
      Response.json({}, { status: 503 }),
    );
    expect(await ada('GET', '/api/auth/me')).toMatchObject({
      status: 502,
      body: { code: 'UpstreamError' },
    });
    expect(world.count('sessions')).toBe(1);

    world.github.state.interceptors.clear();
    world.github.state.oauthAnswers.push({ error: 'bad_refresh_token' });
    expect((await ada('GET', '/api/auth/me')).status).toBe(401);
    expect(world.count('sessions')).toBe(0);
  });
});
