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

describe('adding CodeTinder', () => {
  it('plans what it adds, leaving a symlink alone', async () => {
    const { baseSha, user } = await freshWorld();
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
  });

  it('opens one pull request with it, however often it is asked', async () => {
    const { world, baseSha, user } = await freshWorld();
    const created = await user('POST', '/api/repos/acme/web/setup', { baseSha });
    expect(created).toMatchObject({ status: 200, body: { isExisting: false } });
    const { pullRequestNumber } = created.body;
    const pull = world.github.pulls.find(({ number }) => number === pullRequestNumber);
    expect(pull).toMatchObject({ headBranch: 'codetinder/setup', base: 'main' });
    expect(world.github.fileOn('codetinder/setup', CODETINDER_WORKFLOW_PATH)?.content).toContain(
      'codetinder@',
    );
    expect(world.github.fileOn('codetinder/setup', 'CLAUDE.md')?.mode).toBe('120000');
    expect(world.github.branches.get('main')).toBe(baseSha);

    const before = world.github.branches.get('codetinder/setup');
    const again = await user('POST', '/api/repos/acme/web/setup', {});
    expect(again.body).toEqual({ ...created.body, isExisting: true });
    expect(world.github.branches.get('codetinder/setup')).toBe(before);
  });

  it('starts the branch again after its pull request was closed', async () => {
    const { world, user } = await freshWorld();
    await user('POST', '/api/repos/acme/web/setup', {});
    for (const pull of world.github.pulls) pull.state = 'closed';
    const baseSha = world.github.push('main', { 'README.md': 'new' });
    const again = await user('POST', '/api/repos/acme/web/setup', { baseSha });
    expect(again.body.isExisting).toBe(false);
    expect(world.github.fileOn('codetinder/setup', 'README.md')?.content).toBe('new');
  });

  it('refuses a plan the default branch has moved past, and one with nothing left to add', async () => {
    const { world, baseSha, user } = await freshWorld();
    const setupFiles = (await user('GET', '/api/repos/acme/web/setup-plan')).body.files;
    world.github.push(
      'main',
      Object.fromEntries(
        setupFiles.map(({ path, content }: Record<string, string>) => [path, content]),
      ),
    );
    expect(await user('POST', '/api/repos/acme/web/setup', { baseSha })).toMatchObject({
      status: 409,
      body: { code: 'ConflictError' },
    });
    const done = await user('POST', '/api/repos/acme/web/setup', {});
    expect(done).toMatchObject({ status: 409, body: { message: 'acme/web is already set up.' } });
  });

  it('is for those who can push, where the app is installed', async () => {
    const { world, user: bob } = await freshWorld('bob');
    const ada = world.asUser(await world.signIn('ada'));
    for (const [method, path] of [
      ['GET', 'setup-plan'],
      ['POST', 'setup'],
      ['POST', 'remove'],
    ] as const) {
      const body = path === 'setup' ? {} : undefined;
      expect(await bob(method, `/api/repos/acme/web/${path}`, body)).toMatchObject({
        status: 403,
        body: { code: 'ForbiddenError' },
      });
      world.github.state.isInstalled = false;
      expect((await ada(method, `/api/repos/acme/web/${path}`, body)).status).toBe(404);
      world.github.state.isInstalled = true;
    }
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

describe('removing CodeTinder', () => {
  it('closes an open setup pull request when nothing was merged yet', async () => {
    const { world, baseSha, user } = await freshWorld();
    const setup = await user('POST', '/api/repos/acme/web/setup', { baseSha });
    const removed = await user('POST', '/api/repos/acme/web/remove');
    expect(removed).toMatchObject({
      status: 200,
      body: {
        _tag: 'ClosedSetupPr',
        pullRequestNumber: setup.body.pullRequestNumber,
        pullRequestUrl: setup.body.pullRequestUrl,
      },
    });
    expect(world.github.pulls[0]?.state).toBe('closed');
    expect((await user('GET', '/api/repos')).body.repos[0]?.setupState).toBe('NotAdded');
  });

  it('opens one pull request deleting its automation, and keeps the principles', async () => {
    const { world, user } = await freshWorld();
    expect((await user('POST', '/api/repos/acme/web/remove')).status).toBe(409);
    world.github.push('main', {
      [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder',
      '.codetinder/config.json': '{}',
      [PRINCIPLES_PATH]: '',
    });
    const removed = await user('POST', '/api/repos/acme/web/remove');
    expect(removed).toMatchObject({
      status: 200,
      body: { _tag: 'OpenedRemovalPr', isExisting: false },
    });
    const isThere = (path: string) => world.github.fileOn('codetinder/remove', path) !== undefined;
    expect(isThere(CODETINDER_WORKFLOW_PATH)).toBe(false);
    expect(isThere('.codetinder/config.json')).toBe(false);
    expect(isThere(PRINCIPLES_PATH)).toBe(true);
    expect((await user('POST', '/api/repos/acme/web/remove')).body).toEqual({
      ...removed.body,
      isExisting: true,
    });
  });
});
