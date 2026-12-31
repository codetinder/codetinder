/// <reference types="node" />
// A GitHub in memory: one repository with real branches, commits and file modes, its pull requests
// and comments, and the people who may see it. It answers the routes CodeTinder calls as GitHub does.
import { createHash } from 'node:crypto';

type TreeFile = { readonly mode: string; readonly content: string };
type Commit = {
  readonly sha: string;
  readonly tree: string;
  readonly parents: readonly string[];
  readonly message: string;
};
type PullRequest = {
  number: number;
  title: string;
  body: string;
  headBranch: string;
  headRepoId: number;
  base: string;
  state: 'open' | 'closed';
  draft: boolean;
  /** Read from the branch unless set, for a fork's. */
  headSha?: string;
  merged?: { commitSha: string; baseSha: string };
};
type Comment = { id: number; issue: number; body: string; username: string; appId: number | null };
type Reaction = {
  readonly id: number;
  readonly target: 'issue' | 'comment';
  readonly targetId: number;
  readonly content: string;
};
type Permission = 'admin' | 'write' | 'read' | 'none';

export type GitHubRequest = {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly token: string;
  readonly body: string;
};

export const APP_ID = '1234';
export const REPO_ID = 42;
export const FORK_ID = 99;
const INSTALLATION_ID = 7;
export const APP_TOKEN = 'ghs_app';

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const answer = (json: unknown, status = 200) => Response.json(json, { status });
const refuse = (status: number, message: string) => answer({ message }, status);

export const fakeGitHub = ({ jwks }: { readonly jwks: { readonly keys: readonly unknown[] } }) => {
  const trees = new Map<string, ReadonlyMap<string, TreeFile>>();
  const blobs = new Map<string, string>();
  const commits = new Map<string, Commit>();
  const branches = new Map<string, string>();
  const pulls: PullRequest[] = [];
  const comments: Comment[] = [];
  const reactions: Reaction[] = [];
  const requests: GitHubRequest[] = [];
  const dispatches: unknown[] = [];
  const state = {
    isInstalled: true,
    isPrivate: true,
    defaultBranch: 'main',
    permissions: { ada: 'write', bob: 'read' } as Record<string, Permission>,
    /** Who each user token signs in, and the refresh token that renews it. */
    userTokens: new Map([
      ['ghu_ada', { id: 1, login: 'ada' }],
      ['ghu_bob', { id: 2, login: 'bob' }],
    ]),
    /** Answers the next requests to `METHOD path` in place of GitHub, until it answers undefined. */
    interceptors: new Map<
      string,
      (request: GitHubRequest) => Response | undefined | Promise<Response | undefined>
    >(),
    oauthAnswers: [] as unknown[],
    nextCommentId: 1000,
    nextReactionId: 2000,
  };

  const storeTree = (files: ReadonlyMap<string, TreeFile>) => {
    const sha = sha1(JSON.stringify([...files].toSorted()));
    trees.set(sha, files);
    for (const { content } of files.values()) blobs.set(sha1(`blob ${content}`), content);
    return sha;
  };

  const storeCommit = (commit: Omit<Commit, 'sha'>) => {
    const sha = sha1(JSON.stringify([commit, commits.size]));
    commits.set(sha, { ...commit, sha });
    return sha;
  };

  const filesAt = (commitSha: string) => trees.get(commits.get(commitSha)?.tree ?? '');

  /** Commits whole files onto a branch, made from `from` when it is new. */
  const push = (
    branch: string,
    files: Readonly<Record<string, string | TreeFile | null>>,
    from = state.defaultBranch,
  ) => {
    const parent = branches.get(branch) ?? branches.get(from);
    const next = new Map(parent === undefined ? [] : filesAt(parent));
    for (const [path, file] of Object.entries(files)) {
      if (file === null) {
        next.delete(path);
        continue;
      }
      next.set(path, typeof file === 'string' ? { mode: '100644', content: file } : file);
    }
    const sha = storeCommit({
      tree: storeTree(next),
      parents: parent === undefined ? [] : [parent],
      message: 'push',
    });
    branches.set(branch, sha);
    return sha;
  };

  const openPull = (pull: Partial<PullRequest> & { readonly headBranch: string }) => {
    const opened = {
      number: pulls.length + 5,
      title: 'A change',
      body: '',
      headRepoId: REPO_ID,
      base: state.defaultBranch,
      state: 'open' as const,
      draft: false,
      ...pull,
    };
    pulls.push(opened);
    return opened;
  };

  /** Squashes a pull request into its base, and deletes its branch as many repositories do. */
  const mergePull = (number: number) => {
    const pull = pulls.find(candidate => candidate.number === number);
    const headSha = branches.get(pull?.headBranch ?? '');
    const baseSha = branches.get(pull?.base ?? '');
    if (pull === undefined || headSha === undefined || baseSha === undefined) {
      throw new Error(`#${number} can't be merged`);
    }
    const commitSha = push(pull.base, Object.fromEntries(filesAt(headSha) ?? []));
    Object.assign(pull, { state: 'closed', headSha, merged: { commitSha, baseSha } });
    branches.delete(pull.headBranch);
    return { commitSha, baseSha };
  };

  const comment = (issue: number, body: string, username = 'ada') => {
    const posted = { id: state.nextCommentId++, issue, body, username, appId: null };
    comments.push(posted);
    return posted;
  };

  const pullJson = (pull: PullRequest) => ({
    number: pull.number,
    html_url: `https://github.com/acme/web/pull/${pull.number}`,
    state: pull.state,
    draft: pull.draft,
    head: {
      sha: pull.headSha ?? branches.get(pull.headBranch),
      ref: pull.headBranch,
      repo: { id: pull.headRepoId },
    },
    base: {
      ref: pull.base,
      sha: pull.merged?.baseSha ?? branches.get(pull.base) ?? '',
      repo: { id: REPO_ID },
    },
    merged_at: pull.merged === undefined ? null : '2026-01-01T00:00:00Z',
  });

  const commentJson = ({ id, issue, body, username, appId }: Comment) => ({
    id,
    html_url: `https://github.com/acme/web/pull/${issue}#issuecomment-${id}`,
    issue_url: `https://api.github.com/repos/acme/web/issues/${issue}`,
    body,
    user: { login: username },
    performed_via_github_app: appId === null ? null : { id: appId },
  });

  const permissionOf = (login: string): Permission =>
    state.permissions[login] ?? (state.isPrivate ? 'none' : 'read');

  const repoJson = (login: string | undefined) => {
    const permission = login === undefined ? 'read' : permissionOf(login);
    return {
      id: REPO_ID,
      name: 'web',
      owner: { login: 'acme' },
      html_url: 'https://github.com/acme/web',
      default_branch: state.defaultBranch,
      private: state.isPrivate,
      permissions: {
        admin: permission === 'admin',
        push: permission === 'admin' || permission === 'write',
        pull: permission !== 'none',
      },
    };
  };

  const changedFiles = (pull: PullRequest) => {
    const head = filesAt(pull.headSha ?? branches.get(pull.headBranch) ?? '') ?? new Map();
    const base = filesAt(pull.merged?.baseSha ?? branches.get(pull.base) ?? '') ?? new Map();
    return [...head]
      .filter(([path, file]) => base.get(path)?.content !== file.content)
      .map(([filename]) => ({ filename, status: 'modified' }));
  };

  const page = <Item>(items: readonly Item[], search: URLSearchParams) => {
    const size = Number(search.get('per_page') ?? 30);
    const start = (Number(search.get('page') ?? 1) - 1) * size;
    return items.slice(start, start + size);
  };

  const readTree = (ref: string) => {
    const [revision = '', directory = ''] = decodeURIComponent(ref).split(':');
    const files = filesAt(branches.get(revision) ?? revision);
    if (files === undefined) return refuse(404, 'Not Found');
    const prefix = directory === '' ? '' : `${directory}/`;
    const inside = [...files].filter(([path]) => path.startsWith(prefix));
    if (inside.length === 0) return refuse(404, 'Not Found');
    const entries = new Map(
      inside.map(([path, { mode, content }]) => {
        const [name = '', ...deeper] = path.slice(prefix.length).split('/');
        return [
          name,
          deeper.length > 0
            ? { path: name, mode: '040000', type: 'tree', sha: 'a-tree' }
            : { path: name, mode, type: 'blob', sha: sha1(`blob ${content}`) },
        ];
      }),
    );
    return answer({ tree: [...entries.values()] });
  };

  const createTree = (body: string) => {
    const { base_tree, tree } = JSON.parse(body) as {
      base_tree: string;
      tree: { path: string; mode: string; content?: string; sha?: null }[];
    };
    const next = new Map(trees.get(base_tree));
    for (const { path, mode, content } of tree) {
      if (content === undefined) {
        next.delete(path);
        continue;
      }
      next.set(path, { mode, content });
    }
    return answer({ sha: storeTree(next) }, 201);
  };

  const isAncestor = (ancestor: string | undefined, sha: string): boolean =>
    ancestor === sha ||
    (commits.get(sha)?.parents ?? []).some(parent => isAncestor(ancestor, parent));

  const moveBranch = (branch: string, body: string) => {
    const { sha, force } = JSON.parse(body) as { sha: string; force: boolean };
    const current = branches.get(branch);
    if (current === undefined) return refuse(422, 'Reference does not exist');
    if (!force && !isAncestor(current, sha)) return refuse(422, 'Update is not a fast forward');
    branches.set(branch, sha);
    return answer({});
  };

  const createPull = (body: string) => {
    const { title, body: text, head, base } = JSON.parse(body) as Record<string, string>;
    if (pulls.some(pull => pull.headBranch === head && pull.state === 'open')) {
      return refuse(422, 'A pull request already exists');
    }
    return answer(
      pullJson(
        openPull({
          title: title ?? '',
          body: text ?? '',
          headBranch: head ?? '',
          base: base ?? '',
        }),
      ),
      201,
    );
  };

  const graphql = ({ body }: GitHubRequest) => {
    const { query, variables } = JSON.parse(body);
    if (query.includes('mergeCommit')) {
      const pull = pulls.find(candidate => candidate.number === variables.number);
      const pullRequest = pull && {
        mergeCommit: pull.merged === undefined ? null : { oid: pull.merged.commitSha },
      };
      return answer({ data: { repository: { pullRequest: pullRequest ?? null } } });
    }
    const open = (branch: string) => ({
      nodes: pulls
        .filter(pull => pull.headBranch === branch && pull.state === 'open')
        .map(pull => ({
          url: `https://github.com/acme/web/pull/${pull.number}`,
          isCrossRepository: pull.headRepoId !== REPO_ID,
        })),
    });
    const files = filesAt(branches.get(state.defaultBranch) ?? '');
    return answer({
      data: {
        repo0: {
          workflow: files?.has('.github/workflows/codetinder.yml') ? { __typename: 'Blob' } : null,
          setup: open('codetinder/setup'),
          removal: open('codetinder/remove'),
        },
      },
    });
  };

  type Route = readonly [
    RegExp,
    (request: GitHubRequest, match: readonly string[]) => Response | Promise<Response>,
  ];
  const routes: readonly Route[] = [
    [
      /^GET \/user$/,
      ({ token }) => {
        const user = state.userTokens.get(token);
        return user === undefined ? refuse(401, 'Bad credentials') : answer(user);
      },
    ],
    [
      /^GET \/user\/installations$/,
      () =>
        answer({
          installations: state.isInstalled ? [{ id: INSTALLATION_ID, suspended_at: null }] : [],
        }),
    ],
    [
      /^GET \/user\/installations\/7\/repositories$/,
      ({ token }) => answer({ repositories: [repoJson(state.userTokens.get(token)?.login)] }),
    ],
    [/^POST \/graphql$/, graphql],
    [
      /^GET \/(?:repos\/acme\/web|repositories\/42)\/installation$/,
      () =>
        state.isInstalled
          ? answer({ id: INSTALLATION_ID, suspended_at: null })
          : refuse(404, 'Not Found'),
    ],
    [/^POST \/app\/installations\/7\/access_tokens$/, () => answer({ token: APP_TOKEN }, 201)],
    [
      // GitHub takes an owner and a name in any casing, and answers with its own.
      /^GET \/(?:repos\/acme\/web|repositories\/42)$/iu,
      ({ token }) => {
        if (token === APP_TOKEN) return answer(repoJson(undefined));
        const user = state.userTokens.get(token);
        if (user === undefined) return refuse(401, 'Bad credentials');
        return permissionOf(user.login) === 'none'
          ? refuse(404, 'Not Found')
          : answer(repoJson(user.login));
      },
    ],
    [
      /^GET \/repos\/acme\/web\/branches\/(.+)$/,
      (_request, [, branch = '']) => {
        const sha = branches.get(decodeURIComponent(branch));
        return sha === undefined ? refuse(404, 'Branch not found') : answer({ commit: { sha } });
      },
    ],
    [/^GET \/repos\/acme\/web\/git\/trees\/(.+)$/, (_request, [, ref = '']) => readTree(ref)],
    [
      /^GET \/repos\/acme\/web\/git\/blobs\/(.+)$/,
      (_request, [, sha = '']) =>
        answer({
          content: Buffer.from(blobs.get(sha) ?? '').toString('base64'),
          encoding: 'base64',
        }),
    ],
    [
      /^GET \/repos\/acme\/web\/git\/commits\/(.+)$/,
      (_request, [, sha = '']) => {
        const commit = commits.get(sha);
        return commit === undefined
          ? refuse(404, 'Not Found')
          : answer({
              sha,
              tree: { sha: commit.tree },
              parents: commit.parents.map(parent => ({ sha: parent })),
            });
      },
    ],
    [/^POST \/repos\/acme\/web\/git\/trees$/, ({ body }) => createTree(body)],
    [
      /^POST \/repos\/acme\/web\/git\/commits$/,
      ({ body }) => answer({ sha: storeCommit(JSON.parse(body) as Omit<Commit, 'sha'>) }, 201),
    ],
    [
      /^POST \/repos\/acme\/web\/git\/refs$/,
      ({ body }) => {
        const { ref, sha } = JSON.parse(body) as { ref: string; sha: string };
        const branch = ref.slice('refs/heads/'.length);
        if (branches.has(branch)) return refuse(422, 'Reference already exists');
        branches.set(branch, sha);
        return answer({}, 201);
      },
    ],
    [
      /^PATCH \/repos\/acme\/web\/git\/refs\/heads\/(.+)$/,
      ({ body }, [, branch = '']) => moveBranch(branch, body),
    ],
    [
      /^GET \/repos\/acme\/web\/git\/ref\/heads\/(.+)$/,
      (_request, [, branch = '']) =>
        branches.has(branch)
          ? answer({ object: { sha: branches.get(branch) } })
          : refuse(404, 'Not Found'),
    ],
    [
      /^GET \/repos\/acme\/web\/pulls$/,
      ({ search }) =>
        answer(
          pulls
            .filter(
              pull => pull.state === 'open' && `acme:${pull.headBranch}` === search.get('head'),
            )
            .map(pullJson),
        ),
    ],
    [/^POST \/repos\/acme\/web\/pulls$/, ({ body }) => createPull(body)],
    [
      /^(GET|PATCH) \/repos\/acme\/web\/pulls\/(\d+)$/,
      ({ body }, [, method, number]) => {
        const pull = pulls.find(candidate => candidate.number === Number(number));
        if (pull === undefined) return refuse(404, 'Not Found');
        if (method === 'PATCH') Object.assign(pull, JSON.parse(body));
        return answer(pullJson(pull));
      },
    ],
    [
      /^GET \/repos\/acme\/web\/pulls\/(\d+)\/files$/,
      ({ search }, [, number]) => {
        const pull = pulls.find(candidate => candidate.number === Number(number));
        return answer(pull === undefined ? [] : page(changedFiles(pull), search));
      },
    ],
    [
      /^POST \/repos\/acme\/web\/issues\/comments\/(\d+)\/reactions$/,
      ({ body }, [, commentId]) => {
        const id = state.nextReactionId++;
        reactions.push({
          id,
          target: 'comment',
          targetId: Number(commentId),
          content: (JSON.parse(body) as { content: string }).content,
        });
        return answer({ id }, 201);
      },
    ],
    [
      /^POST \/repos\/acme\/web\/issues\/(\d+)\/reactions$/,
      ({ body }, [, issueNumber]) => {
        const id = state.nextReactionId++;
        reactions.push({
          id,
          target: 'issue',
          targetId: Number(issueNumber),
          content: (JSON.parse(body) as { content: string }).content,
        });
        return answer({ id }, 201);
      },
    ],
    [
      /^(GET|PATCH) \/repos\/acme\/web\/issues\/comments\/(\d+)$/,
      ({ body }, [, method, id]) => {
        const found = comments.find(candidate => candidate.id === Number(id));
        if (found === undefined) return refuse(404, 'Not Found');
        if (method === 'PATCH') found.body = (JSON.parse(body) as { body: string }).body;
        return answer(commentJson(found));
      },
    ],
    [
      /^GET \/repos\/acme\/web\/issues\/(\d+)\/comments$/,
      ({ search }, [, issue]) =>
        answer(
          page(
            comments.filter(candidate => candidate.issue === Number(issue)),
            search,
          ).map(commentJson),
        ),
    ],
    [
      /^POST \/repos\/acme\/web\/issues\/(\d+)\/comments$/,
      ({ body }, [, issue]) => {
        const posted = {
          id: state.nextCommentId++,
          issue: Number(issue),
          body: (JSON.parse(body) as { body: string }).body,
          username: 'codetinder[bot]',
          appId: Number(APP_ID),
        };
        comments.push(posted);
        return answer(commentJson(posted), 201);
      },
    ],
    [
      /^GET \/repos\/acme\/web\/collaborators\/([^/]+)\/permission$/,
      (_request, [, login = '']) => answer({ permission: permissionOf(login) }),
    ],
    [
      /^POST \/repos\/acme\/web\/actions\/workflows\/codetinder.yml\/dispatches$/,
      ({ body }) => {
        const parsed = JSON.parse(body) as { return_run_details?: boolean };
        dispatches.push(parsed);
        if (parsed.return_run_details !== true) return new Response(null, { status: 204 });
        const id = 9000 + dispatches.length;
        return answer({
          workflow_run_id: id,
          run_url: `https://api.github.com/repos/acme/web/actions/runs/${id}`,
          html_url: `https://github.com/acme/web/actions/runs/${id}`,
        });
      },
    ],
  ];

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const native = new Request(input, init);
    const { origin, pathname, searchParams } = new URL(native.url);
    if (origin === 'https://token.actions.githubusercontent.com') return answer(jwks);
    const request: GitHubRequest = {
      method: native.method,
      path: pathname,
      search: searchParams,
      token: native.headers.get('authorization')?.replace('Bearer ', '') ?? '',
      body: await native.text(),
    };
    requests.push(request);
    const call = `${request.method} ${pathname}`;
    const intercepted = await state.interceptors.get(call)?.(request);
    if (intercepted !== undefined) return intercepted;
    if (origin === 'https://github.com' && pathname === '/login/oauth/access_token') {
      return answer(state.oauthAnswers.shift() ?? { error: 'bad_verification_code' });
    }
    for (const [pattern, respond] of routes) {
      const match = pattern.exec(call);
      if (match !== null) return respond(request, match);
    }
    return refuse(404, `The fake has no ${call}`);
  };

  return {
    state,
    fetch,
    requests,
    dispatches,
    comments,
    reactions,
    pulls,
    branches,
    commits,
    push,
    openPull,
    mergePull,
    comment,
    /** A file on a branch: its content and mode. */
    fileOn: (branch: string, path: string) => filesAt(branches.get(branch) ?? '')?.get(path),
    countCalls: (method: string, path: string) =>
      requests.filter(request => request.method === method && request.path === path).length,
  };
};
