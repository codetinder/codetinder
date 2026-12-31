import { MAX_AGENT_TEST_COMMAND_LENGTH, PR_COMMENT_MARKER } from '@codetinder/core';
import { describe, expect, it } from 'vitest';
import { APP_ID, FORK_ID } from '../test-github';
import {
  makeRound,
  RUN_A,
  RUN_B,
  testWorld,
  type World,
  withPullRequest,
  withRound,
} from '../test-support';

const claimsTable = (world: World) =>
  world.sqlite.prepare('SELECT * FROM claims').all() as Record<string, unknown>[];

describe('who may call /api/ci', () => {
  it.each([
    ['no token', '', 401],
    ['a token that is no JWT', 'nope', 401],
  ])('refuses %s', async (_case, token, status) => {
    const response = await testWorld().sendJson('GET', '/api/ci/questions', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(status);
  });

  it.each([
    ['minted for another service', { aud: 'https://other.example' }],
    ['of another workflow', { workflow_ref: 'acme/web/.github/workflows/ci.yml@refs/heads/main' }],
    ['of an event CodeTinder never runs on', { event_name: 'pull_request_target' }],
  ])('refuses a token %s', async (_case, claims) => {
    const world = testWorld();
    expect(await world.asRun(claims)('GET', '/api/ci/questions')).toMatchObject({
      status: 401,
      body: { code: 'UnauthorizedError' },
    });
    expect(world.github.requests).toEqual([]);
  });

  it('needs the app on the very repository the token names', async () => {
    const world = testWorld();
    expect((await world.asRun()('GET', '/api/ci/questions')).status).toBe(200);
    expect(
      await world.asRun({ repository: 'acme/web', repository_id: '43' })(
        'GET',
        '/api/ci/questions',
      ),
    ).toMatchObject({ status: 403, body: { code: 'ForbiddenError' } });
    world.github.state.isInstalled = false;
    expect((await world.asRun()('GET', '/api/ci/questions')).status).toBe(403);
  });

  it("doesn't blame the run when GitHub can't say whether the app is installed", async () => {
    const world = testWorld();
    world.github.state.interceptors.set('GET /repositories/42/installation', () =>
      Response.json({}, { status: 500 }),
    );
    const pending = world.asRun()('GET', '/api/ci/questions');
    await world.waitForSleeps(1, '200 millis');
    await world.advance('200 millis');
    await world.waitForSleeps(1, '400 millis');
    await world.advance('400 millis');
    expect(await pending).toMatchObject({
      status: 502,
      body: { code: 'UpstreamError' },
    });
  });

  it('is not for a signed-in person', async () => {
    const world = testWorld();
    const ada = world.asUser(await world.signIn('ada'));
    expect((await ada('GET', '/api/ci/questions')).status).toBe(401);
  });
});

describe('POST /api/ci/claims', () => {
  it('claims the head GitHub names, not the one the run does', async () => {
    const world = testWorld();
    const { headSha, prNumber } = withPullRequest(world);
    const claimed = await world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      headSha: '0'.repeat(40),
      runId: RUN_A,
      event: 'pull_request',
    });
    expect(claimed).toMatchObject({
      status: 200,
      body: {
        _tag: 'Claimed',
        prNumber,
        headSha,
        baseBranch: 'main',
        headBranch: 'feature/x',
        isFresh: false,
      },
    });
    expect(claimsTable(world)).toMatchObject([
      { project_id: 'gh:42', head_sha: headSha, run_id: RUN_A, workflow_run_id: '9001' },
    ]);
    expect(world.github.reactions).toEqual([
      { id: 2000, target: 'issue', targetId: prNumber, content: 'eyes' },
    ]);
  });

  it('gives a commit to one run, and the same answer to its owner asking again', async () => {
    const world = testWorld({ vars: { DAILY_ROUND_LIMIT: '1' } });
    const { prNumber } = withPullRequest(world);
    const claim = (runId: string, run_id: string) =>
      world.asRun({ run_id })('POST', '/api/ci/claims', { prNumber, runId, event: 'pull_request' });
    const answers = await Promise.all([claim(RUN_A, '1'), claim(RUN_B, '2')]);
    expect(answers.map(({ body }) => body._tag).toSorted()).toEqual(['Busy', 'Claimed']);
    // Only the winning run reacts; Busy adds no reaction.
    expect(world.github.reactions).toHaveLength(1);
    const isAWinner = answers[0]?.body._tag === 'Claimed';
    const again = await (isAWinner ? claim(RUN_A, '1') : claim(RUN_B, '2'));
    expect(again.body._tag).toBe('Claimed');
    expect(world.count('claims')).toBe(1);
  });

  it('still claims cleanly when posting the eyes reaction fails with 500', async () => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    world.github.state.interceptors.set(`POST /repos/acme/web/issues/${prNumber}/reactions`, () =>
      Response.json({ message: 'Internal Server Error' }, { status: 500 }),
    );
    const claimed = await world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_A,
      event: 'pull_request',
    });
    expect(claimed).toMatchObject({ status: 200, body: { _tag: 'Claimed', prNumber } });
    expect(world.github.reactions).toEqual([]);
    expect(
      world.logs.some(
        line => line.level === 'Warn' && line.message === 'failed to add eyes reaction',
      ),
    ).toBe(true);
  });

  it('still claims cleanly when posting the eyes reaction times out', async () => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    world.github.state.interceptors.set(
      `POST /repos/acme/web/issues/${prNumber}/reactions`,
      () => new Promise<Response>(() => undefined),
    );
    const pending = world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_A,
      event: 'pull_request',
    });
    await world.waitForSleeps(1, '3 seconds');
    await world.advance('3 seconds');
    const claimed = await pending;
    expect(claimed).toMatchObject({ status: 200, body: { _tag: 'Claimed', prNumber } });
    expect(world.github.reactions).toEqual([]);
    expect(
      world.logs.some(
        line => line.level === 'Warn' && line.message === 'failed to add eyes reaction',
      ),
    ).toBe(true);
  });

  it('goes to another run once the one holding it is 81 minutes gone', async () => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    const claim = (runId: string, run_id: string) =>
      world.asRun({ run_id })('POST', '/api/ci/claims', { prNumber, runId, event: 'pull_request' });
    await claim(RUN_A, '1');
    await world.advance('80 minutes');
    expect((await claim(RUN_B, '2')).body._tag).toBe('Busy');
    await world.advance('1 minute');
    expect((await claim(RUN_B, '2')).body._tag).toBe('Claimed');
    expect(claimsTable(world)).toMatchObject([{ run_id: RUN_B, workflow_run_id: '2', version: 2 }]);
  });

  it('retries what a run gave up on only when that run is run again', async () => {
    const world = testWorld();
    const { headSha, prNumber } = withPullRequest(world);
    const claim = (runId: string, run_id: string) =>
      world.asRun({ run_id })('POST', '/api/ci/claims', { prNumber, runId, event: 'pull_request' });
    await claim(RUN_A, '1');
    await world.asRun()('POST', '/api/ci/claims/end', { prNumber, headSha, runId: RUN_B });
    expect((await claim(RUN_B, '2')).body._tag).toBe('Busy');
    const ended = await world.asRun()('POST', '/api/ci/claims/end', {
      prNumber,
      headSha,
      runId: RUN_A,
    });
    expect(ended.status).toBe(204);
    expect((await claim(RUN_B, '2')).body._tag).toBe('Tried');
    expect(world.github.reactions).toHaveLength(1);
    expect((await claim(RUN_B, '1')).body._tag).toBe('Claimed');
  });

  it('refuses a repository its claims past the day’s limit, and starts again the next day', async () => {
    const world = testWorld({ vars: { DAILY_ROUND_LIMIT: '1' } });
    const { prNumber } = withPullRequest(world);
    const claim = () =>
      world.asRun()('POST', '/api/ci/claims', { prNumber, runId: RUN_B, event: 'pull_request' });
    await world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_A,
      event: 'pull_request',
    });
    world.github.push('feature/x', { 'src/sum.ts': 'const sum = () => 9;\n' });
    expect((await claim()).body).toMatchObject({ _tag: 'QuotaExceeded' });
    expect(world.github.reactions).toHaveLength(1);
    expect(world.count('claims')).toBe(1);
    await world.advance('1 day');
    expect((await claim()).body._tag).toBe('Claimed');
  });

  it.each([
    ['closed', { state: 'closed' }, 'closed'],
    ["CodeTinder's own", { headBranch: 'codetinder/learn-x' }, "CodeTinder's own"],
    ['from a fork', { headRepoId: FORK_ID }, 'forks'],
    ['a draft', { draft: true }, 'draft'],
  ] as const)('skips a pull request that is %s, quietly', async (_case, changes, reason) => {
    const world = testWorld();
    withPullRequest(world);
    world.github.push('codetinder/learn-x', { 'a.ts': '' });
    const { number: prNumber } = world.github.openPull({ headBranch: 'feature/x', ...changes });
    const { body } = await world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_A,
      event: 'pull_request',
    });
    expect(body).toMatchObject({ _tag: 'Skip' });
    expect(body.reason).toContain(reason);
    expect(world.count('claims')).toBe(0);
    expect(world.github.comments).toEqual([]);
    expect(world.github.reactions).toEqual([]);
  });

  it('skips a run for no pull request, or one that doesn’t exist', async () => {
    const run = testWorld().asRun();
    for (const prNumber of [undefined, 404]) {
      const { body } = await run('POST', '/api/ci/claims', {
        ...(prNumber === undefined ? {} : { prNumber }),
        runId: RUN_A,
        event: 'workflow_dispatch',
      });
      expect(body._tag).toBe('Skip');
    }
  });
});

describe('a /codetinder round comment', () => {
  const commented = async (
    world: World,
    {
      prNumber,
      commentId,
      runId = RUN_A,
      workflowRunId = '2',
    }: {
      readonly prNumber: number;
      readonly commentId?: number;
      readonly runId?: string;
      readonly workflowRunId?: string;
    },
  ) => {
    const run = world.asRun({ event_name: 'issue_comment', run_id: workflowRunId });
    const { body } = await run('POST', '/api/ci/claims', {
      prNumber,
      runId,
      event: 'issue_comment',
      ...(commentId === undefined ? {} : { commentId }),
    });
    return body;
  };

  it('makes a new round on a commit that has one, once per comment', async () => {
    const world = testWorld();
    const { prNumber, roundId } = await withRound(world);
    const automatic = await world.asRun({ run_id: '2' })('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_B,
      event: 'pull_request',
    });
    expect(automatic.body).toEqual({ _tag: 'HasRound', roundId });
    const reactionsBeforeComment = world.github.reactions.length;

    const { id: commentId } = world.github.comment(prNumber, '/codetinder round');
    const asked = await commented(world, { prNumber, commentId, runId: RUN_B });
    expect(asked).toMatchObject({ _tag: 'Claimed', isFresh: true, replacedRoundId: roundId });
    expect(world.github.reactions.slice(reactionsBeforeComment)).toEqual([
      { id: 2001, target: 'comment', targetId: commentId, content: 'eyes' },
    ]);
    // Another run of the same comment, after the first gave up.
    await world.asRun()('POST', '/api/ci/claims/end', {
      prNumber,
      headSha: asked.headSha,
      runId: RUN_B,
    });
    const duplicate = { prNumber, commentId, runId: RUN_A, workflowRunId: '3' };
    expect((await commented(world, duplicate))._tag).toBe('Tried');
    expect(world.github.reactions).toHaveLength(reactionsBeforeComment + 1);
    // The replaced round is still there for those who have its link.
    expect(world.count('rounds')).toBe(1);
  });

  it('runs on a draft', async () => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    for (const pull of world.github.pulls) pull.draft = true;
    const { id: commentId } = world.github.comment(prNumber, 'hey, /codetinder round please');
    expect((await commented(world, { prNumber, commentId }))._tag).toBe('Claimed');
  });

  it.each([
    ['someone who can only read', '/codetinder round', 'bob', "can't push"],
    ['a stranger', '/codetinder round', 'mallory', "can't push"],
    ['someone quoting the command', '> /codetinder round', 'ada', "doesn't ask"],
    ['someone talking about rounds', 'what a round number', 'ada', "doesn't ask"],
  ])('is ignored from %s', async (_case, text, username, reason) => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    const { id: commentId } = world.github.comment(prNumber, text, username);
    const body = await commented(world, { prNumber, commentId });
    expect(body).toMatchObject({ _tag: 'Skip' });
    expect(body.reason).toContain(reason);
    expect(world.count('claims')).toBe(0);
    expect(world.github.comments.filter(({ appId }) => appId !== null)).toEqual([]);
    expect(world.github.reactions).toEqual([]);
  });

  it('is ignored on another pull request than the run says, when it is gone, or when it isn’t named', async () => {
    const world = testWorld();
    const { prNumber } = withPullRequest(world);
    const { id: elsewhere } = world.github.comment(prNumber + 1, '/codetinder round');
    expect((await commented(world, { prNumber, commentId: elsewhere }))._tag).toBe('Skip');
    expect((await commented(world, { prNumber, commentId: 1 }))._tag).toBe('Skip');
    expect((await commented(world, { prNumber }))._tag).toBe('Skip');
  });

  it('posts a skip comment on a fork’s pull request only when whoever asked may push', async () => {
    const world = testWorld();
    withPullRequest(world);
    const { number: prNumber } = world.github.openPull({
      headBranch: 'feature/x',
      headRepoId: FORK_ID,
    });
    const ask = (username: string) =>
      world.github.comment(prNumber, '/codetinder round', username).id;
    expect(await commented(world, { prNumber, commentId: ask('bob') })).toMatchObject({
      _tag: 'Skip',
    });
    expect(world.github.comments.filter(({ appId }) => appId !== null)).toEqual([]);
    expect(await commented(world, { prNumber, commentId: ask('ada') })).toMatchObject({
      _tag: 'Skip',
    });
    const botComments = world.github.comments.filter(({ appId }) => appId !== null);
    expect(botComments).toHaveLength(1);
    expect(botComments[0]?.body).toContain('forks');
    expect(botComments[0]?.body).not.toContain('@codetinder round');
  });
});

describe('POST /api/ci/rounds', () => {
  const claimed = async (world: World) => {
    const { headSha, prNumber } = withPullRequest(world);
    await world.asRun()('POST', '/api/ci/claims', {
      prNumber,
      runId: RUN_A,
      event: 'pull_request',
    });
    const create = (runId = RUN_A, round = makeRound()) =>
      world.asRun()('POST', '/api/ci/rounds', { prNumber, headSha, runId, tone: 'plain', round });
    return { headSha, prNumber, create };
  };

  it('stores the round, links it on its claim and tells the pull request once', async () => {
    const world = testWorld();
    const { prNumber, create } = await claimed(world);
    const created = await create();
    expect(created.status).toBe(200);
    const { id, url, commentUrl } = created.body;
    expect(url).toBe(`https://codetinder.dev/rounds/${id}`);
    expect(claimsTable(world)).toMatchObject([{ round_id: id, version: 2 }]);
    const { byte_size } = world.sqlite.prepare('SELECT byte_size FROM rounds').get() as {
      byte_size: number;
    };
    expect(world.totalBytes()).toBe(byte_size);
    expect(world.github.comments).toMatchObject([{ issue: prNumber, username: 'codetinder[bot]' }]);
    expect(commentUrl).toContain(`issuecomment-${world.github.comments[0]?.id}`);
    expect(world.github.comments[0]?.body).toContain(`${url}/qr.svg`);

    // The run asking again, its first answer lost, stores, counts and posts nothing more.
    expect((await create()).body).toEqual(created.body);
    expect(world.count('rounds')).toBe(1);
    expect(world.totalBytes()).toBe(byte_size);
    expect(world.github.comments).toHaveLength(1);
  });

  it('finishes telling the pull request when GitHub failed the first time', async () => {
    const world = testWorld();
    const { prNumber, create } = await claimed(world);
    const comments = `POST /repos/acme/web/issues/${prNumber}/comments`;
    world.github.state.interceptors.set(comments, () => Response.json({}, { status: 502 }));
    expect(await create()).toMatchObject({ status: 502, body: { code: 'UpstreamError' } });
    const bytes = world.totalBytes();
    world.github.state.interceptors.clear();
    expect((await create()).status).toBe(200);
    expect(world.github.comments).toHaveLength(1);
    expect(world.count('rounds')).toBe(1);
    expect(world.totalBytes()).toBe(bytes);
  });

  it('stores one round for the run that asks twice at once', async () => {
    const world = testWorld();
    const { create } = await claimed(world);
    const [first, second] = await Promise.all([create(), create()]);
    expect(first?.body.id).toBe(second?.body.id);
    expect(world.count('rounds')).toBe(1);
    expect(world.totalBytes()).toBe(
      world.sqlite.prepare('SELECT SUM(byte_size) AS n FROM rounds').get()?.n,
    );
  });

  it('refuses a run whose claim another took, or gave up, or that never had one', async () => {
    const world = testWorld();
    const { headSha, prNumber, create } = await claimed(world);
    expect(await create(RUN_B)).toMatchObject({ status: 409, body: { code: 'ConflictError' } });
    // Another run takes the commit between this one's read of the claim and its write.
    world.beforeStatement(/INSERT INTO rounds/, () =>
      world.sqlite.exec(`UPDATE claims SET run_id = '${RUN_B}', version = version + 1`),
    );
    expect((await create()).status).toBe(409);
    await world.asRun()('POST', '/api/ci/claims/end', { prNumber, headSha, runId: RUN_B });
    expect((await create(RUN_B)).status).toBe(409);
    expect(world.count('rounds')).toBe(0);
    expect(world.totalBytes()).toBe(0);
  });

  it('refuses a round over 900 KB', async () => {
    const world = testWorld();
    const { create } = await claimed(world);
    const response = await create(RUN_A, makeRound({ reason: 'é'.repeat(460 * 1024) }));
    expect(response).toMatchObject({ status: 413, body: { code: 'PayloadTooLargeError' } });
    expect(world.count('rounds')).toBe(0);
  });

  it.each([
    ['the database as a whole', { MAX_TOTAL_ROUND_BYTES: '100' }],
    ['the repository’s bytes for the day', { DAILY_REPO_BYTES: '100' }],
  ])('stores nothing past the limit of %s, and leaves the claim unlinked', async (_case, vars) => {
    const world = testWorld({ vars });
    const { create } = await claimed(world);
    expect(await create()).toMatchObject({ status: 429, body: { code: 'RateLimitedError' } });
    expect(world.count('rounds')).toBe(0);
    expect(world.totalBytes()).toBe(0);
    expect(claimsTable(world)).toMatchObject([{ round_id: null, ended_at: null, version: 1 }]);
    expect(world.github.comments).toEqual([]);
  });

  it('counts rounds by the day too, which a comment’s new claim on one commit doesn’t', async () => {
    const world = testWorld({ vars: { DAILY_ROUND_LIMIT: '2' } });
    const { prNumber, create } = await claimed(world);
    expect((await create()).status).toBe(200);
    for (const [runId, status] of [
      [RUN_B, 200],
      [RUN_A, 429],
    ] as const) {
      const { id: commentId } = world.github.comment(prNumber, '/codetinder round');
      const asked = await world.asRun({ event_name: 'issue_comment' })('POST', '/api/ci/claims', {
        prNumber,
        runId,
        event: 'issue_comment',
        commentId,
      });
      expect(asked.body._tag).toBe('Claimed');
      expect((await create(runId)).status).toBe(status);
    }
    const botComments = world.github.comments.filter(({ appId }) => appId !== null);
    expect(botComments).toHaveLength(1);
    expect(botComments[0]?.body.startsWith(`${PR_COMMENT_MARKER}\n`)).toBe(true);
    expect(botComments[0]?.body).toContain('fresh round');
  });

  it('upgrades a legacy CodeTinder comment in place while ignoring spoofed markers from users', async () => {
    const world = testWorld();
    const { prNumber, create } = await claimed(world);
    // A user pastes the sticky marker; our app must ignore it.
    world.github.comment(prNumber, `${PR_COMMENT_MARKER}\nspoofed by user`, 'ada');
    // Legacy comments from our own app exist on an older open PR.
    world.github.comments.push(
      {
        id: 201,
        issue: prNumber,
        body: '<!-- codetinder:round:OLDROUND -->\nold round',
        username: 'codetinder[bot]',
        appId: Number(APP_ID),
      },
      {
        id: 202,
        issue: prNumber,
        body: '<!-- codetinder:learn:OLDASK -->\nold learn',
        username: 'codetinder[bot]',
        appId: Number(APP_ID),
      },
    );

    const created = await create();
    expect(created.status).toBe(200);
    expect(created.body.commentUrl).toContain('issuecomment-202');
    const botComments = world.github.comments.filter(({ appId }) => appId !== null);
    expect(botComments).toHaveLength(2);
    expect(botComments[1]?.id).toBe(202);
    expect(botComments[1]?.body.startsWith(`${PR_COMMENT_MARKER}\n`)).toBe(true);
    expect(botComments[1]?.body).toContain('Swipe on the round');
    expect(world.github.comments[0]?.body).toBe(`${PR_COMMENT_MARKER}\nspoofed by user`);
  });

  it('says what is wrong with a round that isn’t one', async () => {
    const response = await testWorld().asRun()('POST', '/api/ci/rounds', { round: {} });
    expect(response).toMatchObject({ status: 400, body: { code: 'BadRequestError' } });
  });

  it('forwards optional testCommand into the round comment, omits cleanly when absent, and rejects oversized commands', async () => {
    const withCommandWorld = testWorld();
    const first = await claimed(withCommandWorld);
    const createdWithCommand = await withCommandWorld.asRun()('POST', '/api/ci/rounds', {
      prNumber: first.prNumber,
      headSha: first.headSha,
      runId: RUN_A,
      tone: 'plain',
      round: makeRound(),
      testCommand: 'pnpm vitest run src/sum.test.ts',
    });
    expect(createdWithCommand.status).toBe(200);
    expect(withCommandWorld.github.comments[0]?.body).toContain(
      'sanity-checked with `pnpm vitest run src/sum.test.ts`',
    );

    const withoutCommandWorld = testWorld();
    const second = await claimed(withoutCommandWorld);
    const oversized = await withoutCommandWorld.asRun()('POST', '/api/ci/rounds', {
      prNumber: second.prNumber,
      headSha: second.headSha,
      runId: RUN_A,
      tone: 'plain',
      round: makeRound(),
      testCommand: 'x'.repeat(MAX_AGENT_TEST_COMMAND_LENGTH + 1),
    });
    expect(oversized).toMatchObject({ status: 400, body: { code: 'BadRequestError' } });

    const createdWithoutCommand = await second.create();
    expect(createdWithoutCommand.status).toBe(200);
    expect(withoutCommandWorld.github.comments[0]?.body).toContain('(no targeted tests ran)');
  });
});

describe('POST /api/ci/rounds/skip', () => {
  const skipBody = { tone: 'plain', reason: 'no function qualifies' };

  it('tells the pull request why once, and gives the commit up', async () => {
    const world = testWorld();
    const { headSha, prNumber } = withPullRequest(world);
    const run = world.asRun();
    await run('POST', '/api/ci/claims', { prNumber, runId: RUN_A, event: 'pull_request' });
    const skip = () =>
      run('POST', '/api/ci/rounds/skip', { prNumber, headSha, runId: RUN_A, ...skipBody });
    expect((await skip()).status).toBe(204);
    expect((await skip()).status).toBe(204);
    expect(world.github.comments).toHaveLength(1);
    expect(world.github.comments[0]?.body).toContain('No function qualifies.');
    expect(claimsTable(world)[0]?.ended_at).not.toBeNull();
  });

  it('says nothing once another run has the commit, or it has its round', async () => {
    const world = testWorld();
    const { headSha, prNumber } = await withRound(world);
    const posted = world.github.comments.length;
    for (const runId of [RUN_A, RUN_B]) {
      const skipped = await world.asRun()('POST', '/api/ci/rounds/skip', {
        prNumber,
        headSha,
        runId,
        ...skipBody,
      });
      expect(skipped.status).toBe(204);
    }
    expect(world.github.comments).toHaveLength(posted);
    expect(claimsTable(world)[0]?.ended_at).toBeNull();
  });

  it('says nothing when no claim exists for the commit', async () => {
    const world = testWorld();
    const { headSha, prNumber } = withPullRequest(world);
    const skipped = await world.asRun()('POST', '/api/ci/rounds/skip', {
      prNumber,
      headSha,
      runId: RUN_A,
      ...skipBody,
    });
    expect(skipped.status).toBe(204);
    expect(world.github.comments).toEqual([]);
  });

  it('edits the existing comment in place on later skips and skips redundant PATCHes for identical bodies', async () => {
    const world = testWorld();
    const { headSha, prNumber } = withPullRequest(world);
    const run = world.asRun();
    await run('POST', '/api/ci/claims', { prNumber, runId: RUN_A, event: 'pull_request' });
    await run('POST', '/api/ci/rounds/skip', { prNumber, headSha, runId: RUN_A, ...skipBody });
    const botCommentsAfterFirst = world.github.comments.filter(({ appId }) => appId !== null);
    expect(botCommentsAfterFirst).toHaveLength(1);
    const commentId = botCommentsAfterFirst[0]!.id;

    // A later /codetinder round on the same commit skipping with the same reason sends no PATCH.
    const { id: firstAskId } = world.github.comment(prNumber, '/codetinder round');
    const askedSame = await world.asRun({ event_name: 'issue_comment', run_id: '2' })(
      'POST',
      '/api/ci/claims',
      { prNumber, runId: RUN_B, event: 'issue_comment', commentId: firstAskId },
    );
    expect(askedSame.body._tag).toBe('Claimed');
    await world.asRun({ event_name: 'issue_comment', run_id: '2' })('POST', '/api/ci/rounds/skip', {
      prNumber,
      headSha,
      runId: RUN_B,
      ...skipBody,
    });
    expect(world.github.comments.filter(({ appId }) => appId !== null)).toHaveLength(1);
    expect(world.github.countCalls('PATCH', `/repos/acme/web/issues/comments/${commentId}`)).toBe(
      0,
    );

    // Skipping with a different reason edits the same comment in place.
    const { id: secondAskId } = world.github.comment(prNumber, '/codetinder round');
    const askedDifferent = await world.asRun({ event_name: 'issue_comment', run_id: '3' })(
      'POST',
      '/api/ci/claims',
      { prNumber, runId: RUN_A, event: 'issue_comment', commentId: secondAskId },
    );
    expect(askedDifferent.body._tag).toBe('Claimed');
    await world.asRun({ event_name: 'issue_comment', run_id: '3' })('POST', '/api/ci/rounds/skip', {
      prNumber,
      headSha,
      runId: RUN_A,
      tone: 'plain',
      reason: 'tests failed before any change',
    });
    const botCommentsFinal = world.github.comments.filter(({ appId }) => appId !== null);
    expect(botCommentsFinal).toHaveLength(1);
    expect(botCommentsFinal[0]?.id).toBe(commentId);
    expect(botCommentsFinal[0]?.body).toContain('Tests failed before any change.');
    expect(world.github.countCalls('PATCH', `/repos/acme/web/issues/comments/${commentId}`)).toBe(
      1,
    );
  });
});

describe('GET /api/ci/questions', () => {
  it("is what this repository's rounds asked, with how it was answered", async () => {
    const world = testWorld();
    const { roundId } = await withRound(world);
    const ada = world.asUser(await world.signIn('ada'));
    await ada('PUT', `/api/rounds/${roundId}/swipes`, { verdicts: { c1: 'like' } });
    const { body } = await world.asRun()('GET', '/api/ci/questions');
    expect(body.questions).toMatchObject([
      { id: 'principle-0', supports: { likes: 1, dislikes: 0 }, roundsSinceJudged: 0 },
      { id: 'principle-1', supports: { likes: 0, dislikes: 0 }, roundsSinceJudged: null },
      { id: 'principle-2' },
    ]);
  });
});
