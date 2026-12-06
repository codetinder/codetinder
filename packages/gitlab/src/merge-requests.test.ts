import { describe, expect, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { GITLAB_BASE_URL } from './gitlab';
import { GitLabMergeRequests } from './merge-requests';

const withConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ GITLAB_TOKEN: 'test-gitlab-token' }),
);

const scriptedFetch = (
  handler: (request: Request) => Response | Promise<Response>,
): typeof globalThis.fetch => {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    return handler(request);
  };
  return fetch;
};

const withMergeRequests = (fetch: typeof globalThis.fetch) =>
  GitLabMergeRequests.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    Layer.provide(withConfig),
  );

describe('GitLabMergeRequests.list', () => {
  it.effect("searches the project's own MRs in the state, leaving out a fork's", () =>
    Effect.gen(function* () {
      const mr = yield* GitLabMergeRequests;
      const listed = yield* mr.list({
        projectId: '42',
        state: 'closed',
        search: 'codetinder:sandbox-fix',
      });
      expect(listed).toEqual([
        {
          iid: 3,
          webUrl: 'https://gitlab.com/x/-/merge_requests/3',
          description: '',
          sourceBranch: 'codetinder/sandbox-fix-a',
          targetBranch: 'main',
        },
      ]);
    }).pipe(
      Effect.provide(
        withMergeRequests(
          scriptedFetch(request => {
            const url = new URL(request.url);
            expect(url.pathname).toBe('/api/v4/projects/42/merge_requests');
            expect(url.searchParams.get('search')).toBe('codetinder:sandbox-fix');
            expect(url.searchParams.get('state')).toBe('closed');
            const listed = (iid: number, projectId: number) => ({
              iid,
              web_url: `https://gitlab.com/x/-/merge_requests/${iid}`,
              description: null,
              source_branch: 'codetinder/sandbox-fix-a',
              target_branch: 'main',
              source_project_id: projectId,
            });
            return new Response(JSON.stringify([listed(3, 42), listed(4, 99)]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }),
        ),
      ),
    ),
  );
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('GitLabMergeRequests.replyToNote', () => {
  const discussionsPage1 = [{ id: 'first', notes: [{ id: 11 }, { id: 12 }] }];
  const discussionsPage2 = [{ id: 'second', notes: [{ id: 22 }] }];

  const paginatedDiscussions = (request: Request) => {
    const page = new URL(request.url).searchParams.get('page');
    if (page === '2') return json(discussionsPage2);
    return json(discussionsPage1, 200, { 'x-next-page': '2' });
  };

  it.effect('replies in the discussion holding the note, found on a later page', () => {
    const posted: string[] = [];
    return Effect.gen(function* () {
      const mr = yield* GitLabMergeRequests;
      yield* mr.replyToNote({ projectId: '42', mergeRequestIid: 7, noteId: 22, body: 'Done' });
      expect(posted).toEqual([
        `${GITLAB_BASE_URL}/api/v4/projects/42/merge_requests/7/discussions/second/notes`,
      ]);
    }).pipe(
      Effect.provide(
        withMergeRequests(
          scriptedFetch(async request => {
            if (request.method === 'GET') return paginatedDiscussions(request);
            posted.push(request.url);
            expect(await request.json()).toEqual({ body: 'Done' });
            return json({ id: 77 }, 201);
          }),
        ),
      ),
    );
  });

  it.effect('fails with NoteNotFound, and posts nothing, when no discussion holds the note', () => {
    let posts = 0;
    return Effect.gen(function* () {
      const mr = yield* GitLabMergeRequests;
      const error = yield* Effect.flip(
        mr.replyToNote({ projectId: '42', mergeRequestIid: 7, noteId: 999, body: 'Done' }),
      );
      expect(error._tag).toBe('NoteNotFound');
      expect(posts).toBe(0);
    }).pipe(
      Effect.provide(
        withMergeRequests(
          scriptedFetch(request => {
            if (request.method !== 'GET') posts += 1;
            return paginatedDiscussions(request);
          }),
        ),
      ),
    );
  });
});

describe('GitLabMergeRequests.latestReviewRequest', () => {
  const NOTES_PATH = '/api/v4/projects/42/merge_requests/3/notes';

  const latestRequest = (notes: readonly { id: number; system: boolean; body: string }[]) => {
    const fetch = scriptedFetch(request => {
      const url = new URL(request.url);
      expect(url.pathname).toBe(NOTES_PATH);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        sort: 'desc',
        order_by: 'created_at',
        per_page: '100',
      });
      return json(notes);
    });
    return Effect.gen(function* () {
      const mr = yield* GitLabMergeRequests;
      return yield* mr.latestReviewRequest({
        projectId: '42',
        mergeRequestIid: 3,
        reviewer: 'ai-codetinder-acme',
      });
    }).pipe(Effect.provide(withMergeRequests(fetch)));
  };

  it.effect("answers the newest system note requesting the reviewer's review", () =>
    Effect.gen(function* () {
      const request = yield* latestRequest([
        { id: 9, system: false, body: 'requested review from @ai-codetinder-acme' },
        { id: 8, system: true, body: 'requested review from @dev' },
        { id: 7, system: true, body: 'requested review from @dev and @ai-codetinder-acme' },
        { id: 6, system: true, body: 'requested review from @ai-codetinder-acme' },
      ]);
      expect(request).toEqual(Option.some(7));
    }),
  );

  it.effect('answers none when no note requests it, or one only removes it', () =>
    Effect.gen(function* () {
      const request = yield* latestRequest([
        {
          id: 5,
          system: true,
          body: 'requested review from @dev and removed review request for @ai-codetinder-acme',
        },
        { id: 4, system: true, body: 'requested review from @ai-codetinder-acme-2' },
      ]);
      expect(request).toEqual(Option.none());
    }),
  );
});
