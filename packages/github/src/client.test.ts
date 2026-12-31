import { describe, expect, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as TestClock from 'effect/testing/TestClock';
import { GitHubApp } from './app-auth';
import { GitHubClient } from './client';
import { scriptedGitHub, testConfig } from './testing';

const token = Redacted.make('token-1');
const repository = { token, owner: 'acme', repo: 'web' };
const BASE = 'b'.repeat(40);

const withClient = (routes: Parameters<typeof scriptedGitHub>[0]) => {
  const github = scriptedGitHub(routes);
  return {
    github,
    layer: GitHubClient.layer.pipe(
      Layer.provide(GitHubApp.layer),
      Layer.provide(
        Layer.mergeAll(
          github.layer,
          testConfig({ GITHUB_APP_ID: '1234', GITHUB_APP_PRIVATE_KEY: 'unused' }),
        ),
      ),
    ),
  };
};

/** Answers a paged list: `items` cut into pages of the size asked for. */
const paged =
  (items: readonly unknown[], wrap: (page: readonly unknown[]) => unknown = page => page) =>
  ({ url }: { readonly url: string }) => {
    const { searchParams } = new URL(url);
    const size = Number(searchParams.get('per_page'));
    const start = (Number(searchParams.get('page')) - 1) * size;
    return { json: wrap(items.slice(start, start + size)) };
  };

const repoJson = (id: number, name: string, permissions?: Record<string, boolean>) => ({
  id,
  name,
  owner: { login: 'acme' },
  html_url: `https://github.com/acme/${name}`,
  default_branch: 'main',
  private: true,
  ...(permissions === undefined ? {} : { permissions }),
});

const pullJson = (changes: Record<string, unknown> = {}) => ({
  number: 5,
  html_url: 'https://github.com/acme/web/pull/5',
  state: 'open',
  draft: false,
  head: { sha: 'a'.repeat(40), ref: 'feature/x', repo: { id: 42 } },
  base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 42 } },
  merged_at: null,
  ...changes,
});

const commentJson = (id: number, changes: Record<string, unknown> = {}) => ({
  id,
  html_url: `https://github.com/acme/web/pull/5#issuecomment-${id}`,
  issue_url: 'https://api.github.com/repos/acme/web/issues/5',
  body: `comment ${id}`,
  user: { login: 'ada' },
  performed_via_github_app: null,
  ...changes,
});

const tree = (...entries: readonly (readonly [string, string, string, string?])[]) => ({
  json: {
    tree: entries.map(([path, mode, sha, type = 'blob']) => ({ path, mode, sha, type })),
  },
});

const blob = (bytes: Uint8Array) => ({ json: { content: bytes.toBase64(), encoding: 'base64' } });
const utf8 = (text: string) => new TextEncoder().encode(text);
const encodedTree = (directory: string) =>
  `GET /repos/acme/web/git/trees/${encodeURIComponent(`${BASE}:${directory}`)}`;

describe('what a user may see', () => {
  it.effect('lists every page of every live installation', () => {
    const { layer } = withClient({
      'GET /user/installations': paged(
        [{ id: 1, suspended_at: null }, { id: 2, suspended_at: '2026-01-01T00:00:00Z' }, { id: 3 }],
        installations => ({ installations }),
      ),
      'GET /user/installations/1/repositories': paged(
        Array.from({ length: 101 }, (_repo, index) =>
          repoJson(index, `repo-${index}`, { pull: true, push: index === 0 }),
        ),
        repositories => ({ repositories }),
      ),
      'GET /user/installations/3/repositories': paged([], repositories => ({ repositories })),
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const repos = yield* client.listUserInstallationsAndRepos(token);
      expect(repos).toHaveLength(101);
      expect(repos[0]).toEqual({
        id: 0,
        owner: 'acme',
        name: 'repo-0',
        fullName: 'acme/repo-0',
        htmlUrl: 'https://github.com/acme/repo-0',
        defaultBranch: 'main',
        isPrivate: true,
        canRead: true,
        canWrite: true,
      });
      expect(repos[100]?.canWrite).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'reads a permission as write from push, maintain or admin, and from nothing less',
    () => {
      const { layer } = withClient({
        'GET /repositories/1': { json: repoJson(1, 'web', { pull: true, triage: true }) },
        'GET /repositories/2': { json: repoJson(2, 'web', { pull: true, maintain: true }) },
        'GET /repositories/3': { json: repoJson(3, 'web', { pull: true, admin: true }) },
        'GET /repositories/4': { json: repoJson(4, 'web') },
      });
      return Effect.gen(function* () {
        const client = yield* GitHubClient;
        const rights = yield* Effect.forEach([1, 2, 3, 4, 5], repositoryId =>
          client
            .getRepoByIdForUser({ token, repositoryId })
            .pipe(Effect.map(Option.map(({ canRead, canWrite }) => [canRead, canWrite]))),
        );
        expect(rights).toEqual([
          Option.some([true, false]),
          Option.some([true, true]),
          Option.some([true, true]),
          Option.some([false, false]),
          Option.none(),
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("reads setup progress in batches, ignoring a fork's PR of the same branch name", () => {
    const { github, layer } = withClient({
      'POST /graphql': ({ body }) => {
        const { variables } = JSON.parse(body) as { variables: Record<string, string> };
        const count = Object.keys(variables).length / 2;
        const none = { nodes: [] };
        return {
          json: {
            data: Object.fromEntries(
              Array.from({ length: count }, (_repo, index) => [
                `repo${index}`,
                index === 0
                  ? {
                      workflow: { __typename: 'Blob' },
                      setup: {
                        nodes: [
                          { url: 'https://github.com/fork', isCrossRepository: true },
                          { url: 'https://github.com/own', isCrossRepository: false },
                        ],
                      },
                      removal: none,
                    }
                  : null,
              ]),
            ),
          },
        };
      },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const progress = yield* client.getSetupProgress({
        token,
        repos: Array.from({ length: 41 }, (_repo, id) => ({ id, owner: 'acme', name: `r${id}` })),
      });
      expect(github.sent).toHaveLength(2);
      expect(progress.size).toBe(41);
      expect(progress.get(0)).toEqual({
        hasWorkflow: true,
        setupPrUrl: 'https://github.com/own',
        removalPrUrl: undefined,
      });
      expect(progress.get(1)?.hasWorkflow).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect('tells a revoked token, a refusal and an outage apart', () => {
    const { github, layer } = withClient({
      'GET /repos/acme/revoked': { status: 401, json: { message: 'Bad credentials' } },
      'GET /repos/acme/blocked': { status: 451, json: { message: 'DMCA' } },
      'GET /repos/acme/down': { status: 502 },
      'GET /repos/acme/limited': { status: 429 },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const failure = (repo: string) =>
        Effect.flip(client.getRepoForUser({ token, owner: 'acme', repo }));
      expect((yield* failure('revoked'))._tag).toBe('GitHubTokenRejectedError');
      expect(yield* failure('blocked')).toMatchObject({ _tag: 'GitHubRefusedError', status: 451 });
      expect(github.sent).toHaveLength(2);
      const down = yield* Effect.forkChild(failure('down'));
      const limited = yield* Effect.forkChild(failure('limited'));
      yield* TestClock.adjust('5 seconds');
      expect((yield* Fiber.join(down))._tag).toBe('GitHubUnavailableError');
      expect((yield* Fiber.join(limited))._tag).toBe('GitHubUnavailableError');
      // Each of the two reads was sent three times.
      expect(github.sent).toHaveLength(8);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'treats a 403 rate limit as unavailable and a plain 403 as refused, stripping query strings',
    () => {
      const { github, layer } = withClient({
        'GET /repos/acme/forbidden': { status: 403, json: { message: 'Forbidden' } },
        'GET /repos/acme/exhausted': {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' },
          json: { message: 'API rate limit exceeded' },
        },
        'GET /repos/acme/secondary': {
          status: 403,
          headers: { 'retry-after': '60' },
          json: { message: 'Secondary rate limit' },
        },
        'GET /repos/acme/web/pulls/5/files': { status: 403, json: { message: 'No access' } },
      });
      return Effect.gen(function* () {
        const client = yield* GitHubClient;
        const failure = (repo: string) =>
          Effect.flip(client.getRepoForUser({ token, owner: 'acme', repo }));
        expect(yield* failure('forbidden')).toMatchObject({
          _tag: 'GitHubRefusedError',
          status: 403,
        });
        const filesError = yield* Effect.flip(
          client.listPullRequestFiles({ ...repository, prNumber: 5 }),
        );
        expect(filesError.message).not.toContain('?');
        expect(filesError.message).not.toContain('per_page=');
        expect(github.sent).toHaveLength(2);

        const exhausted = yield* Effect.forkChild(failure('exhausted'));
        const secondary = yield* Effect.forkChild(failure('secondary'));
        yield* TestClock.adjust('5 seconds');
        expect((yield* Fiber.join(exhausted))._tag).toBe('GitHubUnavailableError');
        expect((yield* Fiber.join(secondary))._tag).toBe('GitHubUnavailableError');
        expect(github.sent).toHaveLength(8);
      }).pipe(Effect.provide(layer));
    },
  );
});

describe('reading files', () => {
  it.effect('tells text, a symlink, bytes and nothing apart, at any depth', () => {
    const { layer } = withClient({
      [`GET /repos/acme/web/git/trees/${BASE}`]: tree(
        ['AGENTS.md', '100644', 'agents'],
        ['CLAUDE.md', '120000', 'link'],
        ['GEMINI.md', '100644', 'latin1'],
        ['docs', '040000', 'docs', 'tree'],
      ),
      [encodedTree('.github/workflows')]: tree(['codetinder.yml', '100644', 'workflow']),
      'GET /repos/acme/web/git/blobs/agents': blob(utf8('﻿café\r\n')),
      'GET /repos/acme/web/git/blobs/latin1': blob(new Uint8Array([0x63, 0xe9])),
      'GET /repos/acme/web/git/blobs/workflow': blob(utf8('name: CodeTinder')),
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const read = (path: string) => client.readFile({ ...repository, path, ref: BASE });
      expect(yield* read('AGENTS.md')).toEqual({
        _tag: 'Text',
        content: '﻿café\r\n',
        sha: 'agents',
      });
      expect(yield* read('CLAUDE.md')).toEqual({ _tag: 'Symlink' });
      expect(yield* read('GEMINI.md')).toEqual({ _tag: 'NotUtf8' });
      expect(yield* read('CONTRIBUTING.md')).toEqual({ _tag: 'Missing' });
      expect(yield* read('.github/workflows/codetinder.yml')).toMatchObject({ _tag: 'Text' });
      expect(yield* read('.codetinder/config.json')).toEqual({ _tag: 'Missing' });
      expect((yield* Effect.flip(read('docs')))._tag).toBe('GitHubRefusedError');
    }).pipe(Effect.provide(layer));
  });

  it.effect('reads the default branch and its root, and none for an empty repository', () => {
    const { layer } = withClient({
      'GET /repos/acme/web': { json: { default_branch: 'trunk/main' } },
      'GET /repos/acme/web/branches/trunk%2Fmain': { json: { commit: { sha: BASE } } },
      [`GET /repos/acme/web/git/trees/${BASE}`]: tree(['pnpm-lock.yaml', '100644', 'lock']),
      'GET /repos/acme/empty': { json: { default_branch: 'main' } },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect(yield* client.getRepoMeta(repository)).toEqual(
        Option.some({
          defaultBranch: 'trunk/main',
          baseSha: BASE,
          rootFiles: ['pnpm-lock.yaml'],
        }),
      );
      expect(yield* client.getRepoMeta({ ...repository, repo: 'empty' })).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });
});

describe('pull requests', () => {
  it.effect('reads a PR, and a fork, gone or not, as a fork', () => {
    const { layer } = withClient({
      'GET /repos/acme/web/pulls/5': { json: pullJson() },
      'GET /repos/acme/web/pulls/6': {
        json: pullJson({ head: { sha: 'c', ref: 'main', repo: { id: 99 } } }),
      },
      'GET /repos/acme/web/pulls/7': {
        json: pullJson({ state: 'closed', head: { sha: 'c', ref: 'main', repo: null } }),
      },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const get = (prNumber: number) => client.getPullRequest({ ...repository, prNumber });
      expect(yield* get(5)).toEqual(
        Option.some({
          number: 5,
          url: 'https://github.com/acme/web/pull/5',
          isOpen: true,
          isDraft: false,
          isFromFork: false,
          headSha: 'a'.repeat(40),
          headBranch: 'feature/x',
          baseBranch: 'main',
        }),
      );
      expect(Option.getOrThrow(yield* get(6)).isFromFork).toBe(true);
      expect(Option.getOrThrow(yield* get(7))).toMatchObject({ isFromFork: true, isOpen: false });
      expect(yield* get(8)).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  it.effect('asks GraphQL what a merged PR became, as REST no longer says', () => {
    const { layer } = withClient({
      'GET /repos/acme/web/pulls/5': { json: pullJson() },
      'GET /repos/acme/web/pulls/6': {
        json: pullJson({ state: 'closed', merged_at: '2026-01-01T00:00:00Z' }),
      },
      'POST /graphql': ({ body }) => {
        const { variables } = JSON.parse(body) as { variables: unknown };
        expect(variables).toEqual({ owner: 'acme', name: 'web', number: 6 });
        return {
          json: { data: { repository: { pullRequest: { mergeCommit: { oid: 'd'.repeat(40) } } } } },
        };
      },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const get = (prNumber: number) => client.getPullRequest({ ...repository, prNumber });
      expect(Option.getOrThrow(yield* get(5)).merged).toBeUndefined();
      expect(Option.getOrThrow(yield* get(6))).toMatchObject({
        isOpen: false,
        merged: { commitSha: 'd'.repeat(40), baseSha: 'b'.repeat(40) },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists every page of a PR's files, without the deleted ones", () => {
    const files = Array.from({ length: 150 }, (_file, index) => ({
      filename: `src/${index}.ts`,
      status: index === 149 ? 'removed' : 'modified',
    }));
    const { layer } = withClient({ 'GET /repos/acme/web/pulls/5/files': paged(files) });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const listed = yield* client.listPullRequestFiles({ ...repository, prNumber: 5 });
      expect(listed).toHaveLength(149);
      expect(listed.at(-1)).toBe('src/148.ts');
    }).pipe(Effect.provide(layer));
  });

  it.effect('reads who commented where, and whether they may push now', () => {
    const { layer } = withClient({
      'GET /repos/acme/web/issues/comments/8': { json: commentJson(8) },
      'GET /repos/acme/web/issues/comments/9': { json: commentJson(9, { user: null, body: null }) },
      'GET /repos/acme/web/collaborators/ada/permission': { json: { permission: 'write' } },
      'GET /repos/acme/web/collaborators/bob/permission': { json: { permission: 'read' } },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect(yield* client.getIssueComment({ ...repository, commentId: 8 })).toEqual(
        Option.some({ issueNumber: 5, body: 'comment 8', username: 'ada' }),
      );
      expect(yield* client.getIssueComment({ ...repository, commentId: 9 })).toEqual(
        Option.some({ issueNumber: 5, body: '', username: undefined }),
      );
      const canWrite = (username: string) => client.hasWritePermission({ ...repository, username });
      expect(yield* canWrite('ada')).toBe(true);
      expect(yield* canWrite('bob')).toBe(false);
      expect(yield* canWrite('nobody')).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'upserts a marked comment in place, skipping redundant edits and ignoring spoofed markers',
    () => {
      const marker = '<!-- codetinder:pr -->';
      const comments: Record<string, unknown>[] = [
        // Someone else (and another app) pasting the marker doesn't stop ours.
        commentJson(0, { body: `${marker}\nspoofed` }),
        commentJson(1, { body: `${marker}\nother app`, performed_via_github_app: { id: 9999 } }),
        ...Array.from({ length: 120 }, (_comment, index) => commentJson(index + 2)),
      ];
      const { github, layer } = withClient({
        'GET /repos/acme/web/issues/5/comments': request => paged(comments)(request),
        'POST /repos/acme/web/issues/5/comments': ({ body }) => {
          const posted = commentJson(500, {
            body: (JSON.parse(body) as { body: string }).body,
            performed_via_github_app: { id: 1234 },
          });
          comments.push(posted);
          return { status: 201, json: posted };
        },
        'PATCH /repos/acme/web/issues/comments/500': ({ body }) => {
          const existing = comments.find(comment => comment.id === 500)!;
          existing.body = (JSON.parse(body) as { body: string }).body;
          return { json: existing };
        },
      });
      return Effect.gen(function* () {
        const client = yield* GitHubClient;
        const firstBody = `${marker}\nhello`;
        const first = yield* client.upsertMarkedComment({
          ...repository,
          prNumber: 5,
          marker,
          body: firstBody,
        });
        expect(first.url).toContain('issuecomment-500');
        // Identical body skips PATCH and POST.
        expect(
          yield* client.upsertMarkedComment({
            ...repository,
            prNumber: 5,
            marker,
            body: firstBody,
          }),
        ).toEqual(first);
        expect(github.bodies('POST /repos/acme/web/issues/5/comments')).toHaveLength(1);
        expect(github.bodies('PATCH /repos/acme/web/issues/comments/500')).toHaveLength(0);

        // Different body edits the same comment in place.
        const secondBody = `${marker}\nupdated`;
        const second = yield* client.upsertMarkedComment({
          ...repository,
          prNumber: 5,
          marker,
          body: secondBody,
        });
        expect(second).toEqual(first);
        expect(github.bodies('POST /repos/acme/web/issues/5/comments')).toHaveLength(1);
        expect(github.bodies('PATCH /repos/acme/web/issues/comments/500')).toEqual([
          { body: secondBody },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    'upgrades the most recent own legacy comment and falls back to POST when PATCH returns 404',
    () => {
      const marker = '<!-- codetinder:pr -->';
      const fallbackPrefix = '<!-- codetinder:';
      const comments: Record<string, unknown>[] = [
        commentJson(10, {
          body: '<!-- codetinder:round:old -->\nfirst',
          performed_via_github_app: { id: 1234 },
        }),
        commentJson(11, {
          body: '<!-- codetinder:learn:ask-1 -->\nsecond',
          performed_via_github_app: { id: 1234 },
        }),
        commentJson(12, {
          body: '<!-- codetinder:skip:abc -->\nspoofed',
          performed_via_github_app: null,
        }),
      ];
      let shouldReturnNotFoundOnPatch = false;
      const { github, layer } = withClient({
        'GET /repos/acme/web/issues/5/comments': request => paged(comments)(request),
        'PATCH /repos/acme/web/issues/comments/11': ({ body }) => {
          if (shouldReturnNotFoundOnPatch) return { status: 404, json: { message: 'Not Found' } };
          const existing = comments.find(comment => comment.id === 11)!;
          existing.body = (JSON.parse(body) as { body: string }).body;
          return { json: existing };
        },
        'POST /repos/acme/web/issues/5/comments': ({ body }) => {
          const posted = commentJson(501, {
            body: (JSON.parse(body) as { body: string }).body,
            performed_via_github_app: { id: 1234 },
          });
          comments.push(posted);
          return { status: 201, json: posted };
        },
      });
      return Effect.gen(function* () {
        const client = yield* GitHubClient;
        // Picks most recent own legacy comment (11), ignoring spoofed (12), and upgrades it to marker.
        const upgraded = yield* client.upsertMarkedComment({
          ...repository,
          prNumber: 5,
          marker,
          fallbackPrefix,
          body: `${marker}\nupgraded`,
        });
        expect(upgraded.url).toContain('issuecomment-11');
        expect(github.bodies('PATCH /repos/acme/web/issues/comments/11')).toEqual([
          { body: `${marker}\nupgraded` },
        ]);
        expect(github.bodies('POST /repos/acme/web/issues/5/comments')).toHaveLength(0);

        // When PATCH returns 404 (comment deleted concurrently), falls through to POST.
        shouldReturnNotFoundOnPatch = true;
        const recreated = yield* client.upsertMarkedComment({
          ...repository,
          prNumber: 5,
          marker,
          fallbackPrefix,
          body: `${marker}\nrecreated`,
        });
        expect(recreated.url).toContain('issuecomment-501');
        expect(github.bodies('POST /repos/acme/web/issues/5/comments')).toEqual([
          { body: `${marker}\nrecreated` },
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    'finds only our own marked comment (preferring primary over fallbackPrefix) and updates when present',
    () => {
      const marker = '<!-- codetinder:pr -->';
      const fallbackPrefix = '<!-- codetinder:';
      const comments = [
        commentJson(1, { body: `${marker}\nspoofed` }),
        commentJson(2, {
          body: '<!-- codetinder:round:r1 -->\nlegacy-1',
          performed_via_github_app: { id: 1234 },
        }),
        commentJson(3, {
          body: '<!-- codetinder:skip:s1 -->\nlegacy-2',
          performed_via_github_app: { id: 1234 },
        }),
      ];
      const { github, layer } = withClient({
        'GET /repos/acme/web/issues/5/comments': request => paged(comments)(request),
        'PATCH /repos/acme/web/issues/comments/3': ({ body }) => ({
          json: commentJson(3, {
            body: (JSON.parse(body) as { body: string }).body,
            performed_via_github_app: { id: 1234 },
          }),
        }),
        'PATCH /repos/acme/web/issues/comments/99': { status: 404, json: { message: 'Not Found' } },
      });
      return Effect.gen(function* () {
        const client = yield* GitHubClient;
        // Without fallbackPrefix, primary marker isn't matched by spoofed comment 1.
        expect(yield* client.findMarkedComment({ ...repository, prNumber: 5, marker })).toEqual(
          Option.none(),
        );
        // Legacy comments that embed the primary marker later in the body don't hijack exact match.
        comments.splice(
          1,
          0,
          commentJson(20, {
            body: `<!-- codetinder:skip:s0 -->\nRan \`echo "${marker}"\``,
            performed_via_github_app: { id: 1234 },
          }),
        );
        // With fallbackPrefix, returns the most recent own legacy comment (3).
        expect(
          yield* client.findMarkedComment({ ...repository, prNumber: 5, marker, fallbackPrefix }),
        ).toEqual(
          Option.some({
            id: 3,
            body: '<!-- codetinder:skip:s1 -->\nlegacy-2',
            url: 'https://github.com/acme/web/pull/5#issuecomment-3',
          }),
        );
        // Once own comments with primary marker exist, prefers the newest exact match over older/legacy ones.
        comments.unshift(
          commentJson(4, {
            body: `${marker}\nprimary-older`,
            performed_via_github_app: { id: 1234 },
          }),
        );
        comments.push(
          commentJson(5, {
            body: `${marker}\nprimary-newer`,
            performed_via_github_app: { id: 1234 },
          }),
        );
        expect(
          yield* client.findMarkedComment({ ...repository, prNumber: 5, marker, fallbackPrefix }),
        ).toEqual(
          Option.some({
            id: 5,
            body: `${marker}\nprimary-newer`,
            url: 'https://github.com/acme/web/pull/5#issuecomment-5',
          }),
        );

        expect(
          yield* client.updateIssueComment({
            ...repository,
            commentId: 3,
            body: `${marker}\nupdated`,
          }),
        ).toEqual(Option.some({ url: 'https://github.com/acme/web/pull/5#issuecomment-3' }));
        expect(github.bodies('PATCH /repos/acme/web/issues/comments/3')).toEqual([
          { body: `${marker}\nupdated` },
        ]);
        expect(
          yield* client.updateIssueComment({ ...repository, commentId: 99, body: 'gone' }),
        ).toEqual(Option.none());
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect('adds eyes reactions to pull requests and comments', () => {
    const { github, layer } = withClient({
      'POST /repos/acme/web/issues/5/reactions': { status: 201, json: { id: 1 } },
      'POST /repos/acme/web/issues/comments/8/reactions': { status: 200, json: { id: 2 } },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      yield* client.addIssueReaction({ ...repository, prNumber: 5, content: 'eyes' });
      yield* client.addIssueCommentReaction({ ...repository, commentId: 8, content: 'eyes' });
      expect(github.bodies('POST /repos/acme/web/issues/5/reactions')).toEqual([
        { content: 'eyes' },
      ]);
      expect(github.bodies('POST /repos/acme/web/issues/comments/8/reactions')).toEqual([
        { content: 'eyes' },
      ]);
    }).pipe(Effect.provide(layer));
  });
});

const commitRoutes = {
  [`GET /repos/acme/web/git/commits/${BASE}`]: {
    json: { sha: BASE, tree: { sha: 'base-tree' }, parents: [] },
  },
  [`GET /repos/acme/web/git/trees/${BASE}`]: tree(
    ['run.sh', '100755', 'run'],
    ['CLAUDE.md', '120000', 'link'],
    ['old.txt', '100644', 'old'],
  ),
  'POST /repos/acme/web/git/trees': { status: 201, json: { sha: 'new-tree' } },
  'POST /repos/acme/web/git/commits': { status: 201, json: { sha: 'new-commit' } },
};

describe('pushCommit', () => {
  const push = {
    ...repository,
    branch: 'feature/x',
    parentSha: BASE,
    message: 'Apply',
    files: [
      { path: 'run.sh', content: 'echo hi\n' },
      { path: 'src/new.ts', content: 'export {};\n' },
    ],
    deletions: ['old.txt', 'never-there.txt'],
  };

  it.effect('commits whole files with their modes, and moves the branch without forcing it', () => {
    const { github, layer } = withClient({
      ...commitRoutes,
      'GET /repos/acme/web/git/ref/heads/feature/x': { json: { object: { sha: BASE } } },
      'PATCH /repos/acme/web/git/refs/heads/feature/x': {},
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect(yield* client.pushCommit(push)).toEqual({ sha: 'new-commit' });
      expect(github.bodies('POST /repos/acme/web/git/trees')).toEqual([
        {
          base_tree: 'base-tree',
          tree: [
            { path: 'run.sh', mode: '100755', type: 'blob', content: 'echo hi\n' },
            { path: 'src/new.ts', mode: '100644', type: 'blob', content: 'export {};\n' },
            { path: 'old.txt', mode: '100644', type: 'blob', sha: null },
          ],
        },
      ]);
      expect(github.bodies('POST /repos/acme/web/git/commits')).toEqual([
        { message: 'Apply', tree: 'new-tree', parents: [BASE] },
      ]);
      expect(github.bodies('PATCH /repos/acme/web/git/refs/heads/feature/x')).toEqual([
        { sha: 'new-commit', force: false },
      ]);
    }).pipe(Effect.provide(layer));
  });

  const refused = { status: 422, json: { message: 'Update is not a fast forward' } };
  const branchAt = (head: { tree: string; parent: string }) => ({
    ...commitRoutes,
    'GET /repos/acme/web/git/ref/heads/feature/x': { json: { object: { sha: 'head' } } },
    'GET /repos/acme/web/git/commits/head': {
      json: { sha: 'head', tree: { sha: head.tree }, parents: [{ sha: head.parent }] },
    },
  });

  it.effect('finds its own commit when it is sent again', () => {
    const { layer } = withClient(branchAt({ tree: 'new-tree', parent: BASE }));
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect(yield* client.pushCommit(push)).toEqual({ sha: 'head' });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    'recovers our commit and rejects another push when the branch moves before PATCH',
    () => {
      const racedWith = (treeSha: string) =>
        withClient({
          ...commitRoutes,
          'GET /repos/acme/web/git/ref/heads/feature/x': [
            { json: { object: { sha: BASE } } },
            { json: { object: { sha: 'raced-head' } } },
          ],
          'PATCH /repos/acme/web/git/refs/heads/feature/x': refused,
          'GET /repos/acme/web/git/commits/raced-head': {
            json: { sha: 'raced-head', tree: { sha: treeSha }, parents: [{ sha: BASE }] },
          },
        });
      const ownRetry = racedWith('new-tree');
      const otherPush = racedWith('their-tree');
      const runPush = Effect.gen(function* () {
        const client = yield* GitHubClient;
        return yield* client.pushCommit(push);
      });
      return Effect.gen(function* () {
        expect(yield* Effect.provide(runPush, ownRetry.layer)).toEqual({ sha: 'raced-head' });
        expect(ownRetry.github.bodies('PATCH /repos/acme/web/git/refs/heads/feature/x')).toEqual([
          { sha: 'new-commit', force: false },
        ]);
        expect((yield* Effect.provide(Effect.flip(runPush), otherPush.layer))._tag).toBe(
          'BranchMovedError',
        );
        expect(otherPush.github.bodies('PATCH /repos/acme/web/git/refs/heads/feature/x')).toEqual([
          { sha: 'new-commit', force: false },
        ]);
      });
    },
  );

  it.effect('refuses to push when the branch was reset to an earlier commit', () => {
    const { github, layer } = withClient({
      ...commitRoutes,
      'GET /repos/acme/web/git/ref/heads/feature/x': { json: { object: { sha: 'older-sha' } } },
      'GET /repos/acme/web/git/commits/older-sha': {
        json: { sha: 'older-sha', tree: { sha: 'older-tree' }, parents: [] },
      },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect((yield* Effect.flip(client.pushCommit(push)))._tag).toBe('BranchMovedError');
      expect(github.bodies('PATCH /repos/acme/web/git/refs/heads/feature/x')).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect('says the branch moved when someone else pushed, or it is gone', () => {
    const moved = withClient(branchAt({ tree: 'their-tree', parent: BASE }));
    const gone = withClient({
      ...commitRoutes,
      'PATCH /repos/acme/web/git/refs/heads/feature/x': refused,
    });
    const failure = Effect.gen(function* () {
      const client = yield* GitHubClient;
      return yield* Effect.flip(client.pushCommit(push));
    });
    return Effect.gen(function* () {
      expect((yield* Effect.provide(failure, moved.layer))._tag).toBe('BranchMovedError');
      expect((yield* Effect.provide(failure, gone.layer))._tag).toBe('BranchMovedError');
    });
  });

  it.effect('never writes through a symlink', () => {
    const { github, layer } = withClient(commitRoutes);
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const error = yield* Effect.flip(
        client.pushCommit({ ...push, files: [{ path: 'CLAUDE.md', content: 'x' }] }),
      );
      expect(error).toMatchObject({ _tag: 'NotRegularFileError', path: 'CLAUDE.md' });
      expect(github.bodies('POST /repos/acme/web/git/trees')).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe('createBranchAndCommitAndPr', () => {
  const proposal = {
    ...repository,
    branch: 'codetinder/learn-x',
    base: 'feature/x',
    title: 'Title',
    body: 'Body',
    parentSha: BASE,
    message: 'Apply',
    files: [{ path: 'src/new.ts', content: 'x' }],
  };

  it.effect('opens a PR from a new branch', () => {
    const { github, layer } = withClient({
      ...commitRoutes,
      'POST /repos/acme/web/git/refs': { status: 201 },
      'POST /repos/acme/web/pulls': {
        status: 201,
        json: { number: 6, html_url: 'https://github.com/acme/web/pull/6' },
      },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      expect(yield* client.createBranchAndCommitAndPr(proposal)).toEqual({
        number: 6,
        url: 'https://github.com/acme/web/pull/6',
        isExisting: false,
      });
      expect(github.bodies('POST /repos/acme/web/git/refs')).toEqual([
        { ref: 'refs/heads/codetinder/learn-x', sha: 'new-commit' },
      ]);
      expect(github.bodies('POST /repos/acme/web/pulls')).toEqual([
        { title: 'Title', body: 'Body', head: 'codetinder/learn-x', base: 'feature/x' },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect('reuses the branch and the open PR an earlier attempt left', () => {
    const exists = { status: 422, json: { message: 'already exists' } };
    const { github, layer } = withClient({
      ...commitRoutes,
      'POST /repos/acme/web/git/refs': exists,
      'PATCH /repos/acme/web/git/refs/heads/codetinder/learn-x': {},
      'POST /repos/acme/web/pulls': exists,
      'GET /repos/acme/web/pulls': {
        json: [
          pullJson({ number: 9, head: { sha: 'f', ref: 'codetinder/learn-x', repo: { id: 99 } } }),
          pullJson({ number: 6, head: { sha: 'f', ref: 'codetinder/learn-x', repo: { id: 42 } } }),
        ],
      },
      'PATCH /repos/acme/web/pulls/6': {},
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const result = yield* client.createBranchAndCommitAndPr(proposal);
      expect(result).toMatchObject({ number: 6, isExisting: true });
      expect(github.bodies('PATCH /repos/acme/web/git/refs/heads/codetinder/learn-x')).toEqual([
        { sha: 'new-commit', force: true },
      ]);
      expect(github.bodies('PATCH /repos/acme/web/pulls/6')).toEqual([
        { title: 'Title', body: 'Body', base: 'feature/x' },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("passes GitHub's refusal on when there is no open PR to reuse", () => {
    const { layer } = withClient({
      ...commitRoutes,
      'POST /repos/acme/web/git/refs': { status: 201 },
      'POST /repos/acme/web/pulls': { status: 422, json: { message: 'base is invalid' } },
      'GET /repos/acme/web/pulls': { json: [] },
    });
    return Effect.gen(function* () {
      const client = yield* GitHubClient;
      const error = yield* Effect.flip(client.createBranchAndCommitAndPr(proposal));
      expect(error).toMatchObject({ _tag: 'GitHubRefusedError', status: 422 });
    }).pipe(Effect.provide(layer));
  });
});

describe('dispatchLearnWorkflow', () => {
  const route = 'POST /repos/acme/web/actions/workflows/codetinder.yml/dispatches';
  const dispatch = Effect.gen(function* () {
    const client = yield* GitHubClient;
    return yield* client.dispatchLearnWorkflow({
      ...repository,
      defaultBranch: 'main',
      roundId: 'round-1',
      askId: 'ask-1',
    });
  });

  it.effect('names the run it started, when GitHub does', () => {
    const { github, layer } = withClient({
      [route]: [
        { json: { workflow_run_id: 77, run_url: 'x', html_url: 'https://github.com/run/77' } },
        { status: 204 },
      ],
    });
    return Effect.gen(function* () {
      expect(yield* dispatch).toEqual(
        Option.some({ workflowRunId: 77, url: 'https://github.com/run/77' }),
      );
      expect(yield* dispatch).toEqual(Option.none());
      expect(github.bodies(route)[0]).toEqual({
        ref: 'main',
        inputs: { mode: 'learn', round_id: 'round-1', ask_id: 'ask-1' },
        return_run_details: true,
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([404, 422, 403])('knows %d started nothing', status => {
    const { layer } = withClient({ [route]: { status, json: { message: 'No' } } });
    return Effect.gen(function* () {
      expect(yield* Effect.flip(dispatch)).toMatchObject({ _tag: 'DispatchRejectedError', status });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "can't tell after an outage, lost connection or timeout, and never sends it twice",
    () => {
      const { github, layer } = withClient({
        [route]: ({ url }) => {
          const attempt = github.sent.filter(request => request.url === url).length;
          if (attempt === 1) return { status: 500 };
          if (attempt === 2) return Promise.reject(new TypeError('fetch failed'));
          return new Promise(() => {});
        },
      });
      return Effect.gen(function* () {
        expect((yield* Effect.flip(dispatch))._tag).toBe('DispatchUncertainError');
        expect((yield* Effect.flip(dispatch))._tag).toBe('DispatchUncertainError');
        const timedOut = yield* Effect.forkChild(Effect.flip(dispatch));
        yield* TestClock.adjust('10 seconds');
        expect((yield* Fiber.join(timedOut))._tag).toBe('DispatchUncertainError');
        expect(github.sent).toHaveLength(3);
      }).pipe(Effect.provide(layer));
    },
  );
});
