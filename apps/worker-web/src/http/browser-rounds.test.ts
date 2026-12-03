import { describe, expect, it } from 'vitest';
import { testWorld, type World, withRound } from '../test-support';

const DISPATCH = 'POST /repos/acme/web/actions/workflows/codetinder.yml/dispatches';

const signedIn = async (world: World) => ({
  ada: world.asUser(await world.signIn('ada')),
  bob: world.asUser(await world.signIn('bob')),
});

const askOf = (world: World) =>
  JSON.parse(
    String(world.sqlite.prepare('SELECT learn_ask_json FROM rounds').get()?.learn_ask_json),
  );

describe('GET /api/rounds/:id', () => {
  it('shows the round to whoever can read its repository', async () => {
    const world = testWorld();
    const { roundId, prNumber, headSha } = await withRound(world);
    const { ada, bob } = await signedIn(world);
    const seen = await ada('GET', `/api/rounds/${roundId}`);
    expect(seen).toMatchObject({
      status: 200,
      body: {
        id: roundId,
        projectId: 'gh:42',
        repoFullName: 'acme/web',
        prNumber,
        prUrl: `https://github.com/acme/web/pull/${prNumber}`,
        headSha,
        myVerdicts: {},
        canSwipe: true,
        learn: { _tag: 'NotLearned' },
      },
    });
    expect(seen.body.round.cards).toHaveLength(3);
    expect(seen.body.isPrHeadMoved).toBeUndefined();
    expect(seen.headers.get('cache-control')).toBe('no-store');
    expect((await bob('GET', `/api/rounds/${roundId}`)).body.canSwipe).toBe(false);

    world.github.push('feature/x', { 'src/sum.ts': 'export const sum = () => 99;\n' });
    expect((await ada('GET', `/api/rounds/${roundId}`)).body.isPrHeadMoved).toBe(true);
  });

  it('answers the same for a round that isn’t there and one the user may not see', async () => {
    const world = testWorld();
    const { roundId } = await withRound(world);
    const { bob } = await signedIn(world);
    world.github.state.permissions.bob = 'none';
    const hidden = await bob('GET', `/api/rounds/${roundId}`);
    const missing = await bob('GET', '/api/rounds/000000000000');
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.body.message.replace(roundId, '')).toBe(
      missing.body.message.replace('000000000000', ''),
    );
    expect((await bob('GET', `/api/rounds/${roundId}/learn`)).status).toBe(404);
  });

  it('lets a stranger read a public repository’s round, and do nothing to it', async () => {
    const world = testWorld();
    const { roundId } = await withRound(world);
    world.github.state.isPrivate = false;
    world.github.state.permissions = {};
    const { bob } = await signedIn(world);
    expect((await bob('GET', `/api/rounds/${roundId}`)).body.canSwipe).toBe(false);
    expect((await bob('GET', `/api/rounds/${roundId}/learn`)).status).toBe(200);
    for (const [method, path, body] of [
      ['PUT', 'swipes', { verdicts: { c1: 'like' } }],
      ['POST', 'done', {}],
    ] as const) {
      expect(await bob(method, `/api/rounds/${roundId}/${path}`, body)).toMatchObject({
        status: 403,
        body: { code: 'ForbiddenError' },
      });
    }
    expect(world.count('swipes')).toBe(0);
    expect(world.github.dispatches).toEqual([]);
  });
});

describe('PUT /api/rounds/:id/swipes', () => {
  it('keeps each developer’s latest verdicts', async () => {
    const world = testWorld();
    const { roundId } = await withRound(world);
    const { ada, bob } = await signedIn(world);
    const swipe = (user: typeof ada, verdicts: Record<string, string>) =>
      user('PUT', `/api/rounds/${roundId}/swipes`, { verdicts });
    expect((await swipe(ada, { c1: 'like' })).status).toBe(204);
    await swipe(ada, { c1: 'dislike', c2: 'like' });
    world.github.state.permissions.bob = 'write';
    await swipe(bob, { c3: 'like' });
    expect((await ada('GET', `/api/rounds/${roundId}`)).body.myVerdicts).toEqual({
      c1: 'dislike',
      c2: 'like',
    });
    expect(world.count('swipes')).toBe(2);
  });

  it('refuses a card the round doesn’t have, and a verdict that isn’t one', async () => {
    const world = testWorld();
    const { roundId } = await withRound(world);
    const { ada } = await signedIn(world);
    for (const verdicts of [{ c9: 'like' }, { c1: 'love' }]) {
      expect(await ada('PUT', `/api/rounds/${roundId}/swipes`, { verdicts })).toMatchObject({
        status: 400,
        body: { code: 'BadRequestError' },
      });
    }
    expect(world.count('swipes')).toBe(0);
  });
});

describe('POST /api/rounds/:id/done', () => {
  const swipedWorld = async () => {
    const world = testWorld();
    const round = await withRound(world);
    const users = await signedIn(world);
    world.github.state.permissions.bob = 'write';
    const path = `/api/rounds/${round.roundId}`;
    const learn = async () => (await users.ada('GET', `${path}/learn`)).body;
    return { world, ...round, ...users, path, learn };
  };

  it('freezes everyone’s swipes and starts a learn run on the default branch', async () => {
    const { world, roundId, headSha, ada, bob, path, learn } = await swipedWorld();
    await bob('PUT', `${path}/swipes`, { verdicts: { c2: 'dislike' } });
    const done = await ada('POST', `${path}/done`, { verdicts: { c1: 'like' } });
    expect(done).toMatchObject({
      status: 200,
      body: { workflowRunUrl: 'https://github.com/acme/web/actions/runs/9001' },
    });
    const { askId } = done.body;
    expect(world.github.dispatches).toEqual([
      {
        ref: 'main',
        inputs: { mode: 'learn', round_id: roundId, ask_id: askId },
        return_run_details: true,
      },
    ]);
    expect(await learn()).toEqual({ _tag: 'Learning', ...done.body });
    const frozen = {
      id: askId,
      headSha,
      swipes: [
        { userId: 'gh:1', username: 'ada', verdicts: { c1: 'like' } },
        { userId: 'gh:2', username: 'bob', verdicts: { c2: 'dislike' } },
      ],
    };
    expect(askOf(world)).toMatchObject(frozen);

    // A swipe after Done is for the next one: what this run learns stays as it was.
    await bob('PUT', `${path}/swipes`, { verdicts: { c2: 'like' } });
    expect(askOf(world)).toMatchObject(frozen);
    expect(await learn()).toEqual({ _tag: 'NotLearned' });
    // Taking it back brings the same swipes, and so the same run, back.
    await bob('PUT', `${path}/swipes`, { verdicts: { c2: 'dislike' } });
    expect((await learn())._tag).toBe('Learning');
  });

  it('starts one run for the same swipes, however many press it', async () => {
    const { world, ada, bob, path } = await swipedWorld();
    await ada('PUT', `${path}/swipes`, { verdicts: { c1: 'like' } });
    const answers = await Promise.all([
      ada('POST', `${path}/done`, {}),
      bob('POST', `${path}/done`, {}),
    ]);
    expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 409]);
    expect(world.github.dispatches).toHaveLength(1);
  });

  it('needs a swipe, and an open pull request', async () => {
    const { world, ada, bob, path } = await swipedWorld();
    expect((await ada('POST', `${path}/done`, {})).status).toBe(400);
    expect((await ada('POST', `${path}/done`, { verdicts: {} })).status).toBe(400);
    expect((await bob('POST', `${path}/done`, { verdicts: { c9: 'like' } })).status).toBe(400);
    for (const pull of world.github.pulls) pull.state = 'closed';
    expect((await ada('POST', `${path}/done`, { verdicts: { c1: 'like' } })).status).toBe(409);
    expect(world.github.dispatches).toEqual([]);
  });

  it.each([
    [403, 'ActionsUnavailable'],
    [404, 'WorkflowMissing'],
    [422, 'WorkflowMissing'],
  ] as const)(
    'ends the ask at once when GitHub answers %d, and lets Done be pressed again',
    async (status, reason) => {
      const { world, ada, path, learn } = await swipedWorld();
      world.github.state.interceptors.set(DISPATCH, () =>
        Response.json({ message: 'No' }, { status }),
      );
      const refused = await ada('POST', `${path}/done`, { verdicts: { c1: 'like' } });
      expect(refused).toMatchObject({
        status: 409,
        body: { code: 'ConflictError', reason },
      });
      expect(await learn()).toMatchObject({
        _tag: 'Unfinished',
        reason: 'Failed',
        message: refused.body.message,
      });
      expect(refused.body.message).toContain('.github/workflows/codetinder.yml is on main');
      world.github.state.interceptors.clear();
      expect((await ada('POST', `${path}/done`, {})).status).toBe(200);
    },
  );

  it('waits for a run GitHub may have started, then offers Done again', async () => {
    const { world, ada, path, learn } = await swipedWorld();
    world.github.state.interceptors.set(DISPATCH, () => Response.json({}, { status: 500 }));
    const done = await ada('POST', `${path}/done`, { verdicts: { c1: 'like' } });
    expect(done.status).toBe(200);
    expect(done.body).not.toHaveProperty('workflowRunUrl');
    expect(world.github.countCalls('POST', DISPATCH.slice('POST '.length))).toBe(1);
    expect(await learn()).toEqual({ _tag: 'Learning', askId: done.body.askId });
    world.sqlite.exec(
      `UPDATE rounds SET learn_ask_json = json_set(learn_ask_json, '$.askedAt', ${Date.now() - 6 * 60_000})`,
    );
    expect(await learn()).toMatchObject({ _tag: 'Unfinished', reason: 'NotStarted' });
    world.github.state.interceptors.clear();
    const again = await ada('POST', `${path}/done`, {});
    expect(again.status).toBe(200);
    expect(again.body.askId).not.toBe(done.body.askId);
  });

  it('says so when the app has been uninstalled', async () => {
    const { world, ada, path } = await swipedWorld();
    world.github.state.isInstalled = false;
    const done = await ada('POST', `${path}/done`, { verdicts: { c1: 'like' } });
    expect(done).toMatchObject({
      status: 409,
      body: { code: 'ConflictError', reason: 'AppNotInstalled' },
    });
  });
});
