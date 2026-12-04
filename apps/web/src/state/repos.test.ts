import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import type * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', {
    location: { origin: 'https://codetinder.test' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
});

import { makeRepo } from '../test-support';
import { clearAgentAuthAtom, closeSetupPrAtom, repoAtom, reposAtom } from './repos';

type Call = {
  readonly path: string;
  readonly method: string;
  readonly credentials: RequestCredentials | undefined;
  readonly headers: Headers;
};
let calls: Call[] = [];
let respond: (call: Call) => Response;

Atom.runtime.addGlobalLayer(
  Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
    const call = {
      path: new URL(input.toString()).pathname.replace(/\/$/, ''),
      method: init?.method ?? 'GET',
      credentials: init?.credentials,
      headers: new Headers(init?.headers),
    };
    calls.push(call);
    return respond(call);
  }),
);

const SHOP = { owner: 'octo', repo: 'shop' };
const appInstallUrl = 'https://github.com/apps/codetinder/installations/new';
const pullRequest = {
  pullRequestNumber: 7,
  pullRequestUrl: 'https://github.com/octo/shop/pull/7',
};

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => Effect.runPromiseExit(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }));

const write = async <W, A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Writable<AsyncResult.AsyncResult<A, E>, W>,
  value: W,
) => {
  registry.mount(atom);
  registry.set(atom, value);
  await settled(registry, atom);
};

const readsOf = (path: string) =>
  calls.filter(call => call.method === 'GET' && call.path === path).length;

const writePaths = () => calls.filter(({ method }) => method === 'POST').map(({ path }) => path);

beforeEach(() => {
  calls = [];
});

describe('the repos', () => {
  it("are read with the visitor's session cookie and no tracing headers", async () => {
    respond = () => Response.json({ appInstallUrl, repos: [] });
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    await settled(registry, reposAtom);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.credentials).toBe('include');
    expect(calls[0]?.headers.has('b3')).toBe(false);
    expect(calls[0]?.headers.has('traceparent')).toBe(false);
  });

  it('are read again, the list and the repo, once the setup PR is closed', async () => {
    respond = ({ method, path }) => {
      if (method === 'POST') return Response.json(pullRequest);
      if (path === '/api/repos') return Response.json({ appInstallUrl, repos: [makeRepo()] });
      return Response.json({
        repo: makeRepo(),
        principles: { _tag: 'Missing' },
        recentRounds: [],
      });
    };
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    registry.mount(repoAtom(SHOP));
    await Promise.all([settled(registry, reposAtom), settled(registry, repoAtom(SHOP))]);

    await write(registry, closeSetupPrAtom, SHOP);

    await vi.waitFor(() => {
      expect(readsOf('/api/repos')).toBe(2);
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
    });
    expect(writePaths()).toEqual(['/api/repos/octo/shop/setup/close']);
  });

  it('are read again, the list and the repo, once the stored credential is removed', async () => {
    respond = ({ method, path }) => {
      if (method === 'DELETE') return new Response(null, { status: 204 });
      if (path === '/api/repos') return Response.json({ appInstallUrl, repos: [makeRepo()] });
      return Response.json({
        repo: makeRepo(),
        principles: { _tag: 'Missing' },
        recentRounds: [],
      });
    };
    const registry = AtomRegistry.make();
    registry.mount(reposAtom);
    registry.mount(repoAtom(SHOP));
    await Promise.all([settled(registry, reposAtom), settled(registry, repoAtom(SHOP))]);

    await write(registry, clearAgentAuthAtom, SHOP);

    await vi.waitFor(() => {
      expect(readsOf('/api/repos')).toBe(2);
      expect(readsOf('/api/repos/octo/shop')).toBe(2);
    });
    expect(calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path)).toEqual([
      '/api/repos/octo/shop/agent-auth',
    ]);
  });
});
