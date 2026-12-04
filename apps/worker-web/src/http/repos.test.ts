import { CODETINDER_WORKFLOW_PATH, PRINCIPLES_PATH, renderPrinciplesDoc } from '@codetinder/core';
import { describe, expect, it } from 'vitest';
import { FORK_ID } from '../test-github';
import { testWorld, withRound } from '../test-support';

const freshWorld = async (login: 'ada' | 'bob' = 'ada') => {
  const world = testWorld();
  const baseSha = world.github.push('main', {
    'pnpm-lock.yaml': '',
    'AGENTS.md': '# Agents\n',
    'CLAUDE.md': { mode: '120000', content: 'AGENTS.md' },
  });
  return { world, baseSha, user: world.asUser(await world.signIn(login)) };
};

describe('GET /api/repos', () => {
  it('lists where the app is installed, with what the user may do and how far setup is', async () => {
    const { world, user } = await freshWorld();
    const listed = async () => (await user('GET', '/api/repos')).body;
    expect(await listed()).toEqual({
      appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
      repos: [
        {
          id: 'gh:42',
          owner: 'acme',
          name: 'web',
          fullName: 'acme/web',
          htmlUrl: 'https://github.com/acme/web',
          defaultBranch: 'main',
          isPrivate: true,
          canManage: true,
          setupState: 'NotAdded',
        },
      ],
    });
    // A fork's PR from a branch of the same name isn't ours.
    world.github.openPull({ headBranch: 'codetinder/setup', headRepoId: FORK_ID });
    expect((await listed()).repos[0].setupState).toBe('NotAdded');
    const setup = world.github.openPull({ headBranch: 'codetinder/setup' });
    expect((await listed()).repos[0]).toMatchObject({
      setupState: 'SetupOpen',
      setupPrUrl: `https://github.com/acme/web/pull/${setup.number}`,
    });
    setup.state = 'closed';
    world.github.push('main', { [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder' });
    expect((await listed()).repos[0].setupState).toBe('Ready');
    world.github.openPull({ headBranch: 'codetinder/remove' });
    expect((await listed()).repos[0].setupState).toBe('Removing');
  });

  it("says the sign-in is over when GitHub no longer takes the user's token", async () => {
    const { world, user } = await freshWorld();
    world.github.state.interceptors.set('GET /user/installations', () =>
      Response.json({ message: 'Bad credentials' }, { status: 401 }),
    );
    expect(await user('GET', '/api/repos')).toMatchObject({
      status: 401,
      body: { code: 'UnauthorizedError' },
    });
  });
});

describe('GET /api/repos/:owner/:repo', () => {
  it('shows the principles and the latest rounds', async () => {
    const world = testWorld();
    const { roundId, prNumber } = await withRound(world);
    const bob = world.asUser(await world.signIn('bob'));
    const detail = async () => (await bob('GET', '/api/repos/acme/web')).body;
    expect(await detail()).toMatchObject({
      repo: { canManage: false, setupState: 'Ready' },
      principles: { _tag: 'Missing' },
      recentRounds: [{ id: roundId, prNumber, symbol: 'sum', file: 'src/sum.ts', cardCount: 3 }],
    });
    expect((await detail()).recentRounds[0].createdAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);

    const docUrl = `https://github.com/acme/web/blob/main/${PRINCIPLES_PATH}`;
    const principle = {
      id: 'guard-clauses',
      section: 'General',
      strength: 'strong',
      statement: 'Return early.',
    } as const;
    world.github.push('main', { [PRINCIPLES_PATH]: renderPrinciplesDoc([principle]) });
    expect((await detail()).principles).toEqual({
      _tag: 'Parsed',
      principles: [principle],
      docUrl,
    });
    world.github.push('main', { [PRINCIPLES_PATH]: renderPrinciplesDoc([]) });
    expect((await detail()).principles).toEqual({ _tag: 'Empty', docUrl });
    world.github.push('main', { [PRINCIPLES_PATH]: '# My own doc' });
    expect((await detail()).principles).toMatchObject({ _tag: 'Unparseable', docUrl });
  });

  it('has nothing for a repository the user can’t see, or the app isn’t on', async () => {
    const { world, user } = await freshWorld();
    expect((await user('GET', '/api/repos/acme/secret')).status).toBe(404);
    world.github.state.isInstalled = false;
    const missing = await user('GET', '/api/repos/acme/web');
    expect(missing).toMatchObject({ status: 404, body: { code: 'NotFoundError' } });
    expect(missing.body.message).toContain('/apps/codetinder/installations/new');
  });

  it('refuses a name GitHub has no room for', async () => {
    const { user } = await freshWorld();
    expect(await user('GET', '/api/repos/acme/a%2Fb')).toMatchObject({ status: 400 });
  });
});

describe('GET /api/repos/:owner/:repo/setup-plan', () => {
  it('plans what it adds, leaving a symlink alone', async () => {
    const { world, baseSha, user } = await freshWorld();
    const plan = await user('GET', '/api/repos/acme/web/setup-plan');
    expect(plan.status).toBe(200);
    expect(plan.body.baseSha).toBe(baseSha);
    expect(
      plan.body.files.map(({ path, action }: Record<string, string>) => [path, action]),
    ).toEqual([
      [CODETINDER_WORKFLOW_PATH, 'create'],
      ['.codetinder/config.json', 'create'],
      [PRINCIPLES_PATH, 'create'],
      ['AGENTS.md', 'update'],
    ]);
    expect(plan.body.files[1].content).toContain('pnpm install --frozen-lockfile');
    expect(plan.body.untouched).toMatchObject([{ path: 'CLAUDE.md' }]);
    expect([...world.github.branches]).toEqual([['main', baseSha]]);
    expect(world.github.pulls).toEqual([]);
  });

  it('says so when the repository has no commits', async () => {
    const world = testWorld();
    const ada = world.asUser(await world.signIn('ada'));
    const plan = await ada('GET', '/api/repos/acme/web/setup-plan');
    expect(plan).toMatchObject({ status: 404 });
    expect(plan.body.message).toContain('no commits yet');
  });
});

const CLOSE = '/api/repos/acme/web/setup/close';

describe('POST /api/repos/:owner/:repo/setup/close', () => {
  it('closes the open setup pull request, and no other', async () => {
    const { world, user } = await freshWorld();
    world.github.push('codetinder/setup', { [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder' });
    const other = world.github.openPull({ headBranch: 'feature/x' });
    const setup = world.github.openPull({ headBranch: 'codetinder/setup' });
    expect(await user('POST', CLOSE)).toMatchObject({
      status: 200,
      body: {
        pullRequestNumber: setup.number,
        pullRequestUrl: `https://github.com/acme/web/pull/${setup.number}`,
      },
    });
    expect([other.state, setup.state]).toEqual(['open', 'closed']);
    expect((await user('GET', '/api/repos')).body.repos[0]?.setupState).toBe('NotAdded');
  });

  it('says so when none is open', async () => {
    const { user } = await freshWorld();
    expect(await user('POST', CLOSE)).toMatchObject({
      status: 409,
      body: {
        code: 'ConflictError',
        message:
          'No open setup pull request was found on acme/web — it may already be closed or merged.',
      },
    });
  });
});

describe('managing setup', () => {
  it('is for those who can push, where the app is installed', async () => {
    const { world, user: bob } = await freshWorld('bob');
    const ada = world.asUser(await world.signIn('ada'));
    const setup = world.github.openPull({ headBranch: 'codetinder/setup' });
    for (const [method, path] of [
      ['GET', 'setup-plan'],
      ['POST', 'setup/close'],
    ] as const) {
      expect(await bob(method, `/api/repos/acme/web/${path}`)).toMatchObject({
        status: 403,
        body: { code: 'ForbiddenError' },
      });
      world.github.state.isInstalled = false;
      expect((await ada(method, `/api/repos/acme/web/${path}`)).status).toBe(404);
      world.github.state.isInstalled = true;
    }
    expect(setup.state).toBe('open');
  });
});
