import { describe, expect, it } from 'vitest';
import { jsonRequest, ORIGIN, SIGNUP_ALLOWANCE, testWorld, VALID } from '../test-support';

const answer = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
});

describe('an invalid request', () => {
  const refused = async (body: unknown) => {
    const world = testWorld();
    const response = await answer(await world.api(jsonRequest(body)));
    expect(world.entries()).toEqual([]);
    return response;
  };

  it.each([
    ['no email', { consent: 'v1' }],
    ['an empty email', { ...VALID, email: '' }],
    ['an email of spaces', { ...VALID, email: '   ' }],
    ['no @', { ...VALID, email: 'ada.example.com' }],
    ['no domain dot', { ...VALID, email: 'ada@localhost' }],
    ['a numeric TLD', { ...VALID, email: 'ada@example.123' }],
    ['a space inside', { ...VALID, email: 'a da@example.com' }],
    ['two addresses', { ...VALID, email: 'ada@example.com, bob@example.com' }],
    ['a display name', { ...VALID, email: 'Ada <ada@example.com>' }],
    ['a leading dot', { ...VALID, email: '.ada@example.com' }],
    ['two dots', { ...VALID, email: 'ada..l@example.com' }],
    ['a non-ASCII local part', { ...VALID, email: 'adä@example.com' }],
    ['a non-ASCII domain', { ...VALID, email: 'ada@exämple.com' }],
    ['a local part over 64 characters', { ...VALID, email: `${'a'.repeat(65)}@example.com` }],
    [
      'an address over 254 characters',
      {
        ...VALID,
        email: `a@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.${'e'.repeat(63)}.com`,
      },
    ],
    ['an email that is not a string', { ...VALID, email: 42 }],
    ['an unknown platform', { ...VALID, platform: 'bitbucket' }],
    ['a null platform', { ...VALID, platform: null }],
    ['no consent id', { email: VALID.email }],
    ['an unknown consent id', { ...VALID, consent: 'v2' }],
    ['a hidden field that is not a string', { ...VALID, website: 1 }],
    ['a body that is not an object', ['ada@example.com']],
    ['a body that is null', null],
  ])('refuses %s with 400 and stores nothing', async (_name, body) => {
    const response = await refused(body);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'InvalidRequestError' });
    expect(response.body).toHaveProperty('message');
  });

  it('refuses a body that is not JSON with 400', async () => {
    const world = testWorld();
    const response = await answer(await world.api(jsonRequest('{"email":')));
    expect(response.status).toBe(400);
    expect(world.entries()).toEqual([]);
  });

  it.each([
    'application/x-www-form-urlencoded',
    'text/plain',
    'application/jsonp',
    'text/json',
    '',
  ])(
    'refuses a body sent as "%s" with 400 in the error shape, and stores nothing',
    async contentType => {
      const world = testWorld();
      const response = await answer(
        await world.api(jsonRequest(VALID, { 'content-type': contentType })),
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'InvalidRequestError' });
      expect(world.entries()).toEqual([]);
    },
  );

  it('refuses a body sent with no Content-Type, which a page on another origin can send without a preflight', async () => {
    const world = testWorld();
    const response = await answer(
      await world.api(jsonRequest(VALID, { 'content-type': undefined })),
    );
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'InvalidRequestError' });
    expect(world.entries()).toEqual([]);
  });

  it('takes application/json with a charset, in any case', async () => {
    const world = testWorld();
    const response = await world.api(
      jsonRequest(VALID, { 'content-type': 'Application/JSON; charset=utf-8' }),
    );
    expect(response.status).toBe(200);
  });

  it.each(['/api/waitlist?email=ada@example.com', '/api/waitlist?'])(
    'refuses %s: an address never travels in the URL',
    async path => {
      const world = testWorld();
      const response = await answer(await world.api(jsonRequest(VALID, {}, 'POST', path)));
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'InvalidRequestError' });
      expect(world.entries()).toEqual([]);
    },
  );

  it('accepts the longest address the schema allows', async () => {
    const world = testWorld();
    const email = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
    expect(email.length).toBe(254);
    const response = await world.api(jsonRequest({ ...VALID, email }));
    expect(response.status).toBe(200);
  });
});

describe('the body cap', () => {
  it('refuses a body over 1024 bytes with 413 and stores nothing', async () => {
    const world = testWorld();
    const response = await answer(
      await world.api(jsonRequest({ ...VALID, website: 'x'.repeat(1100) })),
    );
    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({ code: 'PayloadTooLargeError' });
    expect(world.entries()).toEqual([]);
  });

  it.each(['/api/waitlist/', '/api/WAITLIST'])(
    'holds on %s too, which the router answers the same',
    async path => {
      const world = testWorld();
      const response = await world.api(
        jsonRequest({ ...VALID, website: 'x'.repeat(1100) }, {}, 'POST', path),
      );
      expect(response.status).toBe(413);
      expect(world.signupLimit.keys).toHaveLength(1);
    },
  );

  it('takes a body of exactly 1024 bytes', async () => {
    const world = testWorld();
    const filler = 1024 - JSON.stringify({ ...VALID, website: '' }).length;
    const body = { ...VALID, website: 'x'.repeat(filler) };
    expect(JSON.stringify(body).length).toBe(1024);
    const response = await world.api(jsonRequest(body));
    // A filled hidden field: a success, stored nowhere.
    expect(response.status).toBe(200);
  });

  it.each(['', 'abc', '-1', '1e3', '0x10', '1.5'])(
    'refuses a malformed Content-Length "%s" with 413 and stores nothing',
    async contentLength => {
      const world = testWorld();
      const response = await answer(
        await world.api(jsonRequest(VALID, { 'content-length': contentLength })),
      );
      expect(response.status).toBe(413);
      expect(response.body).toMatchObject({ code: 'PayloadTooLargeError' });
      expect(world.entries()).toEqual([]);
    },
  );

  it.each(['', 'abc', '-1'])(
    'refuses an oversized body that sends the malformed Content-Length "%s"',
    async contentLength => {
      const world = testWorld();
      const response = await world.api(
        jsonRequest({ ...VALID, website: 'x'.repeat(5000) }, { 'content-length': contentLength }),
      );
      expect(response.status).toBe(413);
      expect(world.entries()).toEqual([]);
    },
  );

  it('refuses a body sent without a Content-Length', async () => {
    const world = testWorld();
    const request = new Request(`${ORIGIN}/api/waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
      body: JSON.stringify(VALID),
    });
    const response = await answer(await world.api(request));
    expect(response.status).toBe(413);
    expect(world.entries()).toEqual([]);
  });
});

describe('the rate limit', () => {
  it(`refuses the ${SIGNUP_ALLOWANCE + 1}th request of one client with 429 and stores nothing`, async () => {
    const world = testWorld();
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= SIGNUP_ALLOWANCE; attempt++) {
      const response = await world.api(
        jsonRequest({ ...VALID, email: `person${attempt}@example.com` }),
      );
      statuses.push(response.status);
    }
    expect(statuses).toEqual([...Array.from({ length: SIGNUP_ALLOWANCE }, () => 200), 429]);
    expect(world.entries()).toHaveLength(SIGNUP_ALLOWANCE);

    const limited = await answer(await world.api(jsonRequest(VALID)));
    expect(limited.body).toMatchObject({ code: 'RateLimitedError' });
  });

  it('counts a request that would be refused for its body too', async () => {
    const world = testWorld();
    for (let attempt = 0; attempt < SIGNUP_ALLOWANCE; attempt++) {
      await world.api(jsonRequest({ email: 'nope' }));
    }
    expect((await world.api(jsonRequest(VALID))).status).toBe(429);
  });

  it('gives each client its own allowance', async () => {
    const world = testWorld();
    for (let attempt = 0; attempt <= SIGNUP_ALLOWANCE; attempt++) {
      await world.api(jsonRequest(VALID, { 'cf-connecting-ip': '198.51.100.1' }));
    }
    const other = await world.api(jsonRequest(VALID, { 'cf-connecting-ip': '198.51.100.2' }));
    expect(other.status).toBe(200);
  });

  it('is stricter than, and apart from, the allowance of the rest of /api', async () => {
    const world = testWorld();
    for (let attempt = 0; attempt <= SIGNUP_ALLOWANCE; attempt++) {
      await world.api(jsonRequest(VALID));
    }
    expect((await world.send('GET', '/api/auth/me')).status).toBe(401);
    expect(world.signupLimit.keys).toHaveLength(SIGNUP_ALLOWANCE + 1);
  });

  it('keys the limit on the client address, and keeps the address nowhere else', async () => {
    const world = testWorld();
    await world.api(jsonRequest(VALID, { 'cf-connecting-ip': '198.51.100.1' }));
    expect(world.signupLimit.keys).toEqual(['198.51.100.1']);
    expect(JSON.stringify(world.entries())).not.toContain('198.51.100.1');
  });
});

describe('a page on another origin', () => {
  it('gets no CORS headers from the preflight, so the browser refuses the request', async () => {
    const world = testWorld();
    const response = await world.api(
      jsonRequest(
        undefined,
        {
          origin: 'https://other.example',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
          'content-type': undefined,
          'content-length': undefined,
        },
        'OPTIONS',
      ),
    );
    const corsHeaders = [...response.headers.keys()].filter(name =>
      name.startsWith('access-control-allow-'),
    );
    expect(corsHeaders).toEqual([]);
    expect(world.entries()).toEqual([]);
  });

  it.each(['https://other.example', 'https://sub.codetinder.dev', 'null'])(
    'is refused when it posts from %s, gets no CORS headers, and stores nothing',
    async origin => {
      const world = testWorld();
      const response = await world.api(jsonRequest(VALID, { origin }));
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
      expect(await answer(response)).toMatchObject({
        status: 400,
        body: { code: 'InvalidRequestError' },
      });
      expect(world.entries()).toEqual([]);
    },
  );

  it('is not what a request without an Origin is: no browser sent it', async () => {
    const world = testWorld();
    expect((await world.api(jsonRequest(VALID, { origin: undefined }))).status).toBe(200);
  });
});

describe('every answer', () => {
  it.each([
    ['a join', jsonRequest(VALID), 200],
    ['a refusal', jsonRequest({ email: 'nope' }), 400],
    ['another method', jsonRequest(VALID, {}, 'GET'), 405],
  ])('to %s is not to be cached', async (_name, request, status) => {
    const response = await testWorld().api(request);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('an address in punycode', () => {
  it.each(['dev@example.xn--p1ai', 'dev@sub.example.xn--80asehdb', 'dev@example.XN--P1AI'])(
    'is accepted: %s',
    async email => {
      const world = testWorld();
      expect((await world.api(jsonRequest({ ...VALID, email }))).status).toBe(200);
      expect(world.entries()).toHaveLength(1);
    },
  );

  it.each([
    'dev@example.xn--',
    'dev@example.xn--p1ai-',
    'dev@example.xn---',
    'dev@example.1xn--p1ai',
    'dev@xn--p1ai',
    `dev@example.xn--${'a'.repeat(60)}`,
    `dev@${'a-'.repeat(400)}.com`,
  ])('is refused when malformed: %s', async email => {
    const world = testWorld();
    expect((await world.api(jsonRequest({ ...VALID, email }))).status).toBe(400);
    expect(world.entries()).toEqual([]);
  });
});

describe('a database failure', () => {
  it('answers a generic JSON 500 and logs no address', async () => {
    const world = testWorld();
    world.sqlite.exec('DROP TABLE waitlist_entry');

    const response = await answer(
      await world.api(jsonRequest({ ...VALID, email: 'secret.person@example.com' })),
    );

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      code: 'InternalServerError',
      message: 'An unexpected error occurred on the server — try again shortly.',
    });
    expect(world.logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(world.logs)).not.toContain('secret.person');
  });
});

describe('concurrent signups', () => {
  it('of one address leave one row, and each is answered joined', async () => {
    const world = testWorld();
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        world.api(
          jsonRequest(
            { ...VALID, email: index % 2 === 0 ? 'Ada@Example.com' : ' ada@example.com ' },
            { 'cf-connecting-ip': `198.51.100.${index}` },
          ),
        ),
      ),
    );
    expect(responses.map(({ status }) => status)).toEqual(Array.from({ length: 8 }, () => 200));
    expect(world.entries()).toHaveLength(1);
  });
});

describe('another method', () => {
  it.each(['GET', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'answers %s /api/waitlist with 405, naming POST, and stores nothing',
    async method => {
      const world = testWorld();
      const response = await world.api(jsonRequest(VALID, {}, method));
      expect(response.headers.get('allow')).toBe('POST');
      expect(await answer(response)).toMatchObject({
        status: 405,
        body: { code: 'MethodNotAllowed' },
      });
      expect(world.entries()).toEqual([]);
    },
  );
});
