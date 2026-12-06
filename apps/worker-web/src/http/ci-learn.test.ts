import type { CiLearnProposePayload } from '@codetinder/api/github';
import { PRINCIPLES_PATH, renderPrinciplesDoc } from '@codetinder/core';
import { describe, expect, it } from 'vitest';
import { testWorld, type World, withRound } from '../test-support';

const doc = renderPrinciplesDoc([
  { id: 'guard-clauses', section: 'General', strength: 'tentative', statement: 'Return early.' },
]);

/** A round swiped by ada, whose Done started a run, which `start`s and `propose`s as the CLI does. */
const askedWorld = async () => {
  const world = testWorld();
  const { roundId, prNumber, headSha } = await withRound(world);
  const ada = world.asUser(await world.signIn('ada'));
  const press = async (verdicts: Record<string, string> = { c1: 'like' }) =>
    (await ada('POST', `/api/rounds/${roundId}/done`, { verdicts })).body.askId as string;
  const askId = await press();
  const runFor = (runId = '9001') =>
    world.asRun({ event_name: 'workflow_dispatch', run_id: runId });
  const run = runFor('9001');
  const payload: Record<keyof CiLearnProposePayload, unknown> = {
    roundId,
    askId,
    headSha,
    tone: 'plain',
    proposalMode: 'pull-request',
    principlesDoc: doc,
    principles: { _tag: 'Learned', changes: [] },
    skipped: [],
    writtenRuleUpdates: [],
    writtenRuleFiles: [],
    rewrite: {
      _tag: 'Applied',
      summary: 'Returns early',
      files: ['src/sum.ts'],
      testCommand: 'pnpm test',
    },
    rewrittenFiles: [{ path: 'src/sum.ts', content: 'const sum = () => 3;\n' }],
  };
  return {
    world,
    roundId,
    prNumber,
    headSha,
    askId,
    press,
    ada,
    run,
    runFor,
    start: (ask = askId, runId = '9001') =>
      runFor(runId)('POST', '/api/ci/learn/start', { roundId, askId: ask }),
    propose: (changes: Partial<typeof payload> = {}, runId = '9001') =>
      runFor(runId)('POST', '/api/ci/learn/propose', { ...payload, ...changes }),
    report: (outcome: 'Finished' | 'Failed', message?: string, runId = '9001') =>
      runFor(runId)('POST', '/api/ci/learn/report', {
        roundId,
        askId,
        outcome,
        ...(message === undefined ? {} : { message }),
      }),
    learn: async () => (await ada('GET', `/api/rounds/${roundId}/learn`)).body,
    branch: `codetinder/learn-${roundId}`,
  };
};

const notesOn = (world: World, prNumber: number) =>
  world.github.comments.filter(
    ({ issue, body }) => issue === prNumber && body.includes('<!-- codetinder:learn:'),
  );

const roundCommentOn = (world: World, prNumber: number, roundId: string) =>
  world.github.comments.find(
    ({ issue, body }) =>
      issue === prNumber && body.includes(`<!-- codetinder:round:${roundId} -->`),
  );

describe('POST /api/ci/learn/start', () => {
  it('hands the run the frozen swipes and the pull request as it is now', async () => {
    const { world, ada, roundId, prNumber, headSha, askId, start, learn } = await askedWorld();
    await ada('PUT', `/api/rounds/${roundId}/swipes`, { verdicts: { c1: 'dislike' } });
    const newHead = world.github.push('feature/x', { 'src/new.ts': 'export {};\n' });
    const started = await start();
    expect(started).toMatchObject({
      status: 200,
      body: {
        prNumber,
        baseBranch: 'main',
        headBranch: 'feature/x',
        headSha: newHead,
        roundHeadSha: headSha,
        swipes: [{ userId: 'gh:1', username: 'ada', verdicts: { c1: 'like' } }],
        evidence: [],
      },
    });
    expect(started.body.changedFiles.toSorted()).toEqual([
      'package.json',
      'run.sh',
      'src/new.ts',
      'src/sum.ts',
    ]);
    await ada('PUT', `/api/rounds/${roundId}/swipes`, { verdicts: { c1: 'like' } });
    expect(await learn()).toEqual({
      _tag: 'Learning',
      askId,
      workflowRunUrl: 'https://github.com/acme/web/actions/runs/9001',
    });
  });

  it('starts the same ask again after its run failed or went quiet, and not after it finished', async () => {
    const { world, start, report, learn } = await askedWorld();
    await start();
    expect((await report('Failed', 'The agent crashed.')).status).toBe(204);
    expect(await learn()).toMatchObject({
      _tag: 'Unfinished',
      reason: 'Failed',
      message: 'The agent crashed.',
    });
    expect((await start()).status).toBe(200);
    expect((await learn())._tag).toBe('Learning');

    world.sqlite.exec(
      `UPDATE rounds SET learn_ask_json = json_set(learn_ask_json, '$.startedAt', 1)`,
    );
    expect(await learn()).toMatchObject({ _tag: 'Unfinished', reason: 'Stalled' });
    expect((await start()).status).toBe(200);
    expect((await learn())._tag).toBe('Learning');

    await report('Finished');
    expect(await learn()).toEqual({ _tag: 'Learned' });
    expect((await start()).status).toBe(409);
  });

  it('turns away a run whose ask a newer Done replaced', async () => {
    const { press, start, propose, report, learn } = await askedWorld();
    const newer = await press({ c1: 'dislike' });
    for (const refused of [await start(), await propose()]) {
      expect(refused).toMatchObject({ status: 409, body: { code: 'ConflictError' } });
    }
    await report('Failed', 'Replaced.');
    expect(await learn()).toMatchObject({ _tag: 'Learning', askId: newer });
    expect((await start(newer, '9002')).status).toBe(200);
  });

  it('refuses a non-workflow_dispatch event and a different workflow run id', async () => {
    const { world, roundId, askId, start } = await askedWorld();
    const prRun = world.asRun({ event_name: 'pull_request', run_id: '9001' });
    expect(await prRun('POST', '/api/ci/learn/start', { roundId, askId })).toMatchObject({
      status: 403,
      body: { code: 'ForbiddenError' },
    });
    expect(await start(askId, '9999')).toMatchObject({
      status: 403,
      body: { code: 'ForbiddenError' },
    });
  });

  it('knows no round of another repository, and no pull request closed without merging', async () => {
    const { world, start, roundId, askId } = await askedWorld();
    const elsewhere = { event_name: 'workflow_dispatch', repository_id: '43' };
    world.github.state.interceptors.set('GET /repositories/43/installation', () =>
      Response.json({ id: 8, suspended_at: null }),
    );
    for (const path of ['start', 'report']) {
      const response = await world.asRun(elsewhere)('POST', `/api/ci/learn/${path}`, {
        roundId,
        askId,
        outcome: 'Finished',
      });
      expect(response).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
    }
    for (const pull of world.github.pulls) pull.state = 'closed';
    expect((await start()).status).toBe(409);
  });
});

describe('POST /api/ci/learn/propose', () => {
  it('opens a pull request into the pull request, and says so once', async () => {
    const { world, roundId, prNumber, headSha, branch, start, propose, report, learn } =
      await askedWorld();
    await start();
    const proposed = await propose();
    expect(proposed).toMatchObject({ status: 200, body: { delivery: { _tag: 'PullRequest' } } });
    const { number, url } = proposed.body.delivery;
    expect(world.github.pulls.find(pull => pull.number === number)).toMatchObject({
      headBranch: branch,
      base: 'feature/x',
    });
    expect(world.github.fileOn(branch, 'src/sum.ts')?.content).toBe('const sum = () => 3;\n');
    expect(world.github.fileOn(branch, PRINCIPLES_PATH)?.content).toBe(doc);
    expect(world.github.commits.get(world.github.branches.get(branch) ?? '')?.parents).toEqual([
      headSha,
    ]);
    expect(notesOn(world, prNumber)).toHaveLength(1);
    const updatedRound = roundCommentOn(world, prNumber, roundId);
    expect(updatedRound?.body).toContain(`<!-- codetinder:round:${roundId} -->`);
    expect(updatedRound?.body).toContain('**CodeTinder round learned: `sum`** · `src/sum.ts`');
    expect(updatedRound?.body).toContain('1/3 cards swiped (1 like, 0 dislikes).');
    expect(updatedRound?.body).toContain(`**[#${number}](${url})**`);
    expect(updatedRound?.body).toContain(
      `[View round →](https://codetinder.dev/rounds/${roundId})`,
    );
    expect(updatedRound?.body).toContain('`@codetinder round`');
    expect(updatedRound?.body).not.toContain('Swipe on the round');
    expect(updatedRound?.body).not.toContain('qr.png');
    expect(await learn()).toEqual({ _tag: 'Learned', deliveryUrl: url });

    // The answer lost, and the run reporting late or sending it all again: nothing more happens.
    const calls = world.github.requests.length;
    expect((await propose()).body).toEqual(proposed.body);
    await report('Failed', 'Too late.');
    expect(await learn()).toEqual({ _tag: 'Learned', deliveryUrl: url });
    const since = world.github.requests.slice(calls);
    expect(since.filter(({ method, path }) => method !== 'GET' && path !== '/graphql')).toEqual([]);
  });

  it('finishes what an attempt that died left half done, once its lease expires', async () => {
    const { world, prNumber, start, propose } = await askedWorld();
    await start();
    world.beforeStatement(/UPDATE publications/, () => {
      throw new Error('the isolate died');
    });
    expect((await propose()).status).toBe(500);
    expect((await propose()).status).toBe(409);
    world.sqlite.exec('UPDATE publications SET created_at = 1');
    expect((await propose()).status).toBe(200);
    expect(world.github.pulls.filter(({ base }) => base === 'feature/x')).toHaveLength(1);
    expect(notesOn(world, prNumber)).toHaveLength(1);
    expect(world.count('publications')).toBe(1);
  });

  it('rejects a concurrent publish while the first attempt still holds the reservation', async () => {
    const { world, prNumber, start, propose } = await askedWorld();
    await start();
    const committing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    world.github.state.interceptors.set('POST /repos/acme/web/git/commits', async () => {
      committing.resolve();
      await release.promise;
      return undefined;
    });
    const first = propose();
    await committing.promise;
    const racing = await propose();
    release.resolve();
    expect(racing).toMatchObject({ status: 409, body: { code: 'ConflictError' } });
    expect((await first).status).toBe(200);
    expect(world.github.pulls.filter(({ base }) => base === 'feature/x')).toHaveLength(1);
    expect(notesOn(world, prNumber)).toHaveLength(1);
  });

  it('updates the proposal a round already has when its swipes are learned again', async () => {
    const { world, branch, press, start, propose } = await askedWorld();
    await start();
    const first = await propose();
    const askId = await press({ c1: 'dislike' });
    await start(askId, '9002');
    const rewrittenFiles = [{ path: 'src/sum.ts', content: 'const sum = () => 4;\n' }];
    const second = await propose({ askId, rewrittenFiles }, '9002');
    expect(second.body.delivery).toEqual(first.body.delivery);
    expect(world.github.fileOn(branch, 'src/sum.ts')?.content).toBe('const sum = () => 4;\n');
  });

  it('pushes onto the branch when the project asks for that, keeping file modes', async () => {
    const { world, headSha, start, propose, learn } = await askedWorld();
    await start();
    const rewrittenFiles = [{ path: 'run.sh', content: 'echo 3\n' }];
    const pushed = await propose({ proposalMode: 'push', rewrittenFiles });
    const head = world.github.branches.get('feature/x') ?? '';
    expect(pushed.body.delivery).toEqual({ _tag: 'Pushed', sha: head });
    expect(world.github.commits.get(head)?.parents).toEqual([headSha]);
    expect(world.github.fileOn('feature/x', 'run.sh')).toEqual({
      mode: '100755',
      content: 'echo 3\n',
    });
    expect(await learn()).toEqual({
      _tag: 'Learned',
      deliveryUrl: `https://github.com/acme/web/commit/${head}`,
    });
  });

  it('finds its own push after dying before it was recorded', async () => {
    const { world, start, propose } = await askedWorld();
    await start();
    world.beforeStatement(/UPDATE publications/, () => {
      throw new Error('the isolate died');
    });
    await propose({ proposalMode: 'push' });
    const head = world.github.branches.get('feature/x');
    world.sqlite.exec('UPDATE publications SET created_at = 1');
    const again = await propose({ proposalMode: 'push' });
    expect(again.body.delivery).toEqual({ _tag: 'Pushed', sha: head });
    expect(world.github.branches.get('feature/x')).toBe(head);
  });

  it('proposes instead of pushing when someone else pushed meanwhile', async () => {
    const { world, branch, start, propose } = await askedWorld();
    await start();
    const theirs = world.github.push('feature/x', { 'src/theirs.ts': 'x' });
    const proposed = await propose({ proposalMode: 'push' });
    expect(proposed.body.delivery._tag).toBe('PullRequest');
    expect(world.github.branches.get('feature/x')).toBe(theirs);
    expect(world.github.fileOn(branch, 'src/sum.ts')?.content).toBe('const sum = () => 3;\n');
  });

  it.each([
    ['climbs out of the repository', '../../etc/passwd'],
    ['climbs back to a changed file', 'src/../src/sum.ts'],
    ['is absolute', '/src/sum.ts'],
    ['this pull request doesn’t change', 'README.md'],
    ['is a workflow', '.github/workflows/codetinder.yml'],
    ['decides what the tests do, though the pull request changes it', 'package.json'],
    ['is an agent’s settings', '.claude/settings.json'],
  ])('refuses to rewrite a file that %s', async (_case, path) => {
    const { world, start, propose } = await askedWorld();
    // Whatever a pull request changes, these stay out of a rewrite's reach.
    world.github.push('feature/x', {
      '.github/workflows/codetinder.yml': 'name: changed\n',
      '.claude/settings.json': '{}',
    });
    const { headSha } = (await start()).body;
    const refused = await propose({ headSha, rewrittenFiles: [{ path, content: 'x' }] });
    expect(refused).toMatchObject({ status: 400, body: { code: 'BadRequestError' } });
    expect(refused.body.message).toContain(path);
    expect(world.count('publications')).toBe(0);
    expect(world.github.requests.filter(({ path: called }) => called.includes('/git/'))).toEqual(
      [],
    );
  });

  it('takes written rules only in the files teams write them in, and never through a symlink', async () => {
    const { world, branch, start, propose } = await askedWorld();
    world.github.push('feature/x', {
      'AGENTS.md': 'old rule\n',
      'CLAUDE.md': { mode: '120000', content: 'AGENTS.md' },
    });
    const { headSha } = (await start()).body;
    const write = (path: string) =>
      propose({ headSha, writtenRuleFiles: [{ path, content: 'new rule\n' }] });
    expect((await write('docs/rules.md')).status).toBe(400);
    expect((await write('CLAUDE.md')).status).toBe(400);
    expect(world.github.branches.has(branch)).toBe(false);
    expect((await write('AGENTS.md')).status).toBe(200);
    expect(world.github.fileOn(branch, 'AGENTS.md')?.content).toBe('new rule\n');
  });

  it('commits no code from a rewrite that was dropped, nor a doc it can’t read back', async () => {
    const { world, branch, start, propose } = await askedWorld();
    await start();
    expect((await propose({ principlesDoc: '# Not ours' })).status).toBe(400);
    expect((await propose({ rewrite: { _tag: 'Dropped', reason: 'tests failed' } })).status).toBe(
      200,
    );
    expect(world.github.fileOn(branch, 'src/sum.ts')?.content).toBe('const sum = () => 1;\n');
    expect(world.github.fileOn(branch, PRINCIPLES_PATH)?.content).toBe(doc);
  });

  it('refuses a commit the run didn’t start from, and a run already reported over', async () => {
    const { start, propose, report } = await askedWorld();
    await start();
    expect((await propose({ headSha: '0'.repeat(40) })).status).toBe(409);
    await report('Failed');
    expect((await propose()).status).toBe(409);
  });

  it('keeps the proposal when only telling the pull request fails', async () => {
    const { world, prNumber, start, propose, learn } = await askedWorld();
    await start();
    world.github.state.interceptors.set(`POST /repos/acme/web/issues/${prNumber}/comments`, () =>
      Response.json({ message: 'locked' }, { status: 403 }),
    );
    const proposed = await propose();
    expect(proposed.status).toBe(200);
    expect(proposed.body).not.toHaveProperty('commentUrl');
    expect((await learn())._tag).toBe('Learned');
  });

  it('keeps the proposal when the original round comment was deleted or cannot be edited', async () => {
    const deleted = await askedWorld();
    await deleted.start();
    deleted.world.github.comments.length = 0;
    expect((await deleted.propose()).status).toBe(200);
    expect((await deleted.learn())._tag).toBe('Learned');

    const locked = await askedWorld();
    await locked.start();
    const commentId = roundCommentOn(locked.world, locked.prNumber, locked.roundId)?.id;
    locked.world.github.state.interceptors.set(
      `PATCH /repos/acme/web/issues/comments/${commentId}`,
      () => Response.json({ message: 'locked' }, { status: 403 }),
    );
    expect((await locked.propose()).status).toBe(200);
    expect((await locked.learn())._tag).toBe('Learned');
  });

  it('updates the round comment again on re-learn with mischievous tone and new swipes', async () => {
    const { world, roundId, prNumber, press, start, propose } = await askedWorld();
    await start();
    await propose({ tone: 'mischievous' });
    const firstBody = roundCommentOn(world, prNumber, roundId)?.body;
    expect(firstBody).toContain('💘 **Round learned: `sum`** · `src/sum.ts`');
    expect(firstBody).toContain('1/3 cards swiped (1 like, 0 dislikes).');

    const nextAsk = await press({ c1: 'dislike', c2: 'like' });
    await start(nextAsk, '9002');
    await propose({ askId: nextAsk, tone: 'mischievous' }, '9002');
    const secondBody = roundCommentOn(world, prNumber, roundId)?.body;
    expect(secondBody).toContain('2/3 cards swiped (1 like, 1 dislike).');
    expect(
      world.github.comments.filter(({ body }) =>
        body.includes(`<!-- codetinder:round:${roundId} -->`),
      ),
    ).toHaveLength(1);
  });

  it('updates the round comment on no-change finish, preserving mischievous tone, without clobbering a proposal', async () => {
    const { world, roundId, prNumber, start, report } = await askedWorld();
    const original = roundCommentOn(world, prNumber, roundId);
    if (original === undefined) throw new Error('expected round comment');
    original.body = original.body.replace('**CodeTinder round:', '💘 **');
    await start();
    await report('Failed', 'Transient error.');
    expect(roundCommentOn(world, prNumber, roundId)?.body).toContain('Swipe on the round');

    await start();
    expect((await report('Finished', 'No changes needed.')).status).toBe(204);
    const finishedBody = roundCommentOn(world, prNumber, roundId)?.body;
    expect(finishedBody).toContain('💘 **Round learned: `sum`** · `src/sum.ts`');
    expect(finishedBody).toContain('No changes needed — your code and principles already matched.');
    expect(finishedBody).not.toContain('qr.png');

    // A late report('Finished') after propose must not overwrite the proposal PR link.
    const proposed = await askedWorld();
    await proposed.start();
    const delivery = (await proposed.propose()).body.delivery;
    await proposed.report('Finished');
    expect(roundCommentOn(proposed.world, proposed.prNumber, proposed.roundId)?.body).toContain(
      `**[#${delivery.number}](${delivery.url})**`,
    );
  });
});

describe('a merged pull request', () => {
  it('is learned from the commit it became, whose branch may be gone', async () => {
    const { world, prNumber, branch, start, propose, learn } = await askedWorld();
    const { commitSha, baseSha } = world.github.mergePull(prNumber);
    const started = await start();
    expect(started).toMatchObject({
      status: 200,
      body: {
        baseBranch: 'main',
        headBranch: 'main',
        headSha: commitSha,
        roundHeadSha: commitSha,
        baseSha,
      },
    });
    expect(started.body.changedFiles).toContain('src/sum.ts');

    // Asked to push, it still only proposes: the branch to push to is now `main`.
    const proposed = await propose({ headSha: commitSha, proposalMode: 'push' });
    expect(proposed).toMatchObject({ status: 200, body: { delivery: { _tag: 'PullRequest' } } });
    const { number, url } = proposed.body.delivery;
    const proposal = world.github.pulls.find(pull => pull.number === number);
    expect(proposal).toMatchObject({ headBranch: branch, base: 'main' });
    expect(proposal?.body).toContain('into `main`');
    expect(world.github.branches.get('main')).toBe(commitSha);
    expect(world.github.commits.get(world.github.branches.get(branch) ?? '')?.parents).toEqual([
      commitSha,
    ]);
    expect(notesOn(world, prNumber)[0]?.body).toContain('into `main` to accept');
    expect(await learn()).toEqual({ _tag: 'Learned', deliveryUrl: url });
  });

  it('keeps telling the run of commits pushed after the round', async () => {
    const { world, prNumber, headSha, start } = await askedWorld();
    world.github.push('feature/x', { 'src/new.ts': 'export {};\n' });
    const { commitSha } = world.github.mergePull(prNumber);
    expect((await start()).body).toMatchObject({ headSha: commitSha, roundHeadSha: headSha });
  });

  it('sends back a run it was merged under, which starts the same ask again', async () => {
    const { world, prNumber, branch, start, propose } = await askedWorld();
    await start();
    const { commitSha } = world.github.mergePull(prNumber);
    expect(await propose()).toMatchObject({
      status: 409,
      body: { code: 'ConflictError', reason: 'PullRequestMerged' },
    });
    expect(world.github.branches.has(branch)).toBe(false);
    expect((await start()).body.headSha).toBe(commitSha);
    expect((await propose({ headSha: commitSha })).status).toBe(200);
  });

  it('can still be asked about with Done', async () => {
    const { world, prNumber, press, start } = await askedWorld();
    world.github.mergePull(prNumber);
    expect((await start(await press({ c1: 'dislike' }), '9002')).status).toBe(200);
  });
});

describe('evidence', () => {
  it('is what the rounds before this one say about the principles it tests', async () => {
    const { world, ada, roundId, start } = await askedWorld();
    // The same round, stored a day earlier with another developer's swipe.
    world.sqlite.exec(`
      INSERT INTO rounds (id, project_id, repo_full_name, pr_number, head_sha, round_json, byte_size, created_at)
        SELECT '000000000001', project_id, repo_full_name, 1, head_sha, round_json, byte_size, created_at - 86400000
        FROM rounds WHERE id = '${roundId}';
      INSERT INTO rounds (id, project_id, repo_full_name, pr_number, head_sha, round_json, byte_size, created_at)
        SELECT '000000000002', project_id, repo_full_name, 1, head_sha, round_json, byte_size, created_at + 1000
        FROM rounds WHERE id = '${roundId}';
    `);
    for (const id of ['000000000001', '000000000002']) {
      await ada('PUT', `/api/rounds/${id}/swipes`, { verdicts: { c1: 'like' } });
    }
    expect((await start()).body.evidence).toMatchObject([
      { id: 'principle-0', for: 1, against: 0, confirming: { ref: '000000000001/c1' } },
    ]);
  });
});
