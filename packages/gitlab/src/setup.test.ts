import { describe, expect, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Redacted from 'effect/Redacted';
import { GitLabSetup } from './setup';

const scriptedFetch = (
  handler: (request: Request) => Response | Promise<Response>,
): typeof globalThis.fetch => {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    return handler(request);
  };
  return fetch;
};

const withSetup = (fetch: typeof globalThis.fetch) =>
  Layer.mergeAll(GitLabSetup.layer, Layer.succeed(FetchHttpClient.Fetch, fetch));

describe('GitLabSetup.openSetupMergeRequest', () => {
  const files = [
    { path: '.codetinder/config.json', action: 'create', content: '{}' },
    { path: '.codetinder/principles.md', action: 'create', content: '' },
    { path: 'AGENTS.md', action: 'update', content: '# Agents\n' },
  ] as const;

  it.effect('replaces a leftover setup branch with no open MR, then opens the MR', () => {
    const calls: string[] = [];
    let commits = 0;
    return Effect.gen(function* () {
      const setup = yield* GitLabSetup;
      const url = yield* setup.openSetupMergeRequest({
        token: Redacted.make('oauth-token'),
        projectId: '87434709',
        defaultBranch: 'main',
        baseSha: 'base-sha',
        files,
        description: 'MR description',
      });
      expect(url).toBe('https://gitlab.com/group/project/-/merge_requests/9');
      expect(calls).toEqual([
        'POST /repository/commits',
        'GET /merge_requests',
        'DELETE /repository/branches/codetinder%2Fsetup',
        'POST /repository/commits',
        'POST /merge_requests',
      ]);
    }).pipe(
      Effect.provide(
        withSetup(
          scriptedFetch(async request => {
            const path = new URL(request.url).pathname.replace('/api/v4/projects/87434709', '');
            calls.push(`${request.method} ${path}`);
            const json = (body: unknown, status: number) =>
              new Response(JSON.stringify(body), {
                status,
                headers: { 'content-type': 'application/json' },
              });
            if (path === '/repository/commits') {
              commits += 1;
              return commits === 1
                ? json({ message: "A branch called 'codetinder/setup' already exists" }, 400)
                : json({ id: 'abc' }, 201);
            }
            if (path === '/merge_requests' && request.method === 'GET') {
              // A fork's MR from a branch of the same name: not CodeTinder's.
              return json(
                [
                  {
                    web_url: 'https://gitlab.com/fork/project/-/merge_requests/3',
                    source_project_id: 1,
                  },
                ],
                200,
              );
            }
            if (path.startsWith('/repository/branches/')) {
              return new Response(null, { status: 204 });
            }
            if (path === '/merge_requests') {
              return json(
                {
                  web_url: 'https://gitlab.com/group/project/-/merge_requests/9',
                  source_project_id: 87434709,
                },
                201,
              );
            }
            return new Response('Not Found', { status: 404 });
          }),
        ),
      ),
    );
  });

  it.effect('handles 409 conflict when opening MR by finding existing open MR', () =>
    Effect.gen(function* () {
      const setup = yield* GitLabSetup;
      const url = yield* setup.openSetupMergeRequest({
        token: Redacted.make('oauth-token'),
        projectId: '87434709',
        defaultBranch: 'main',
        baseSha: 'base-sha',
        files,
        description: 'MR description',
      });
      expect(url).toBe('https://gitlab.com/project/-/merge_requests/99');
    }).pipe(
      Effect.provide(
        withSetup(
          scriptedFetch(async request => {
            if (request.url.endsWith('/repository/commits')) {
              return new Response(JSON.stringify({ id: 'commit-sha' }), { status: 201 });
            }
            if (request.url.endsWith('/merge_requests') && request.method === 'POST') {
              return new Response(JSON.stringify({ message: ['Another MR already exists'] }), {
                status: 409,
              });
            }
            if (request.url.includes('/merge_requests') && request.method === 'GET') {
              return new Response(
                JSON.stringify([
                  {
                    web_url: 'https://gitlab.com/project/-/merge_requests/99',
                    source_project_id: 87434709,
                  },
                ]),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            return new Response('Not Found', { status: 404 });
          }),
        ),
      ),
    ),
  );
});
