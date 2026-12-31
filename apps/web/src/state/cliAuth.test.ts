import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { beforeEach, expect, it, vi } from 'vitest';

const storageEntries = vi.hoisted(() => {
  const entries = new Map<string, string>();
  const localStorage: Storage = {
    get length() {
      return entries.size;
    },
    clear: () => entries.clear(),
    getItem: key => entries.get(key) ?? null,
    key: index => [...entries.keys()][index] ?? null,
    removeItem: key => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
  vi.stubGlobal('window', {
    location: { origin: 'https://codetinder.test' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    localStorage,
  });
  return entries;
});

import { makeRepo } from '../test-support';
import { type CliAuthDecision, cliAuthRequestAtom, decideCliAuthAtom } from './cliAuth';
import {
  readCachedRepoDetail,
  readCachedRepos,
  reconcileCacheUser,
  writeCachedRepoDetail,
  writeCachedRepos,
} from './repoCache';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const REQUEST_PATH = `/api/cli/agent-auth/requests/${ID}`;

let calls: string[] = [];
let respond: (call: string) => Response;
Atom.runtime.addGlobalLayer(
  Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
    const call = `${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`;
    calls.push(call);
    return respond(call);
  }),
);

const requestAs = (status: string) =>
  Response.json({
    id: ID,
    repoFullName: 'octo/shop',
    repoHtmlUrl: 'https://github.com/octo/shop',
    agent: 'codex',
    mode: 'subscription',
    userCode: '7KQ4-M2XP',
    status,
    expiresAt: '2026-12-04T14:35:00.000Z',
    isAppInstalled: true,
    appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
  });

const decide = async (decision: CliAuthDecision) => {
  const registry = AtomRegistry.make();
  const settled = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    Effect.runPromiseExit(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }));
  const [requestAtom, decisionAtom] = [cliAuthRequestAtom(ID), decideCliAuthAtom(ID)];
  registry.mount(requestAtom);
  registry.mount(decisionAtom);
  await settled(requestAtom);
  registry.set(decisionAtom, decision);
  await settled(decisionAtom);
  return { request: registry.get(requestAtom), decision: registry.get(decisionAtom) };
};

beforeEach(() => {
  calls = [];
  storageEntries.clear();
});

const seedRepoCache = () => {
  reconcileCacheUser('gh:1');
  writeCachedRepos('gh:1', {
    appInstallUrl: 'https://github.com/apps/codetinder/installations/new',
    repos: [makeRepo()],
  });
  writeCachedRepoDetail(
    'gh:1',
    { owner: 'octo', repo: 'shop' },
    { repo: makeRepo(), principles: { _tag: 'Missing' }, recentRounds: [] },
  );
};

it.each(['approve', 'reject'] as const)('sends the decision to %s', async decision => {
  seedRepoCache();
  respond = call =>
    call.startsWith('POST')
      ? Response.json({ status: decision === 'approve' ? 'approved' : 'rejected' })
      : requestAs('pending');
  const { decision: result } = await decide(decision);

  expect(AsyncResult.isSuccess(result)).toBe(true);
  expect(calls).toContain(`POST ${REQUEST_PATH}/${decision}`);
  const cachedDetail = readCachedRepoDetail('gh:1', { owner: 'octo', repo: 'shop' });
  const cachedList = readCachedRepos('gh:1');
  expect(cachedDetail === undefined).toBe(decision === 'approve');
  expect(cachedList === undefined).toBe(decision === 'approve');
});

it('has read the request again by the time a refused decision ends', async () => {
  let status = 'pending';
  respond = call => {
    if (!call.startsWith('POST')) return requestAs(status);
    status = 'approved';
    return Response.json(
      { code: 'ConflictError', message: 'Already decided', reason: 'RequestSettled' },
      { status: 409 },
    );
  };
  const { request, decision } = await decide('approve');

  expect(AsyncResult.isFailure(decision)).toBe(true);
  expect(AsyncResult.isSuccess(request) && request.value.status).toBe('approved');
  expect(calls.filter(call => call === `GET ${REQUEST_PATH}`)).toHaveLength(2);
});

it('re-reads the request after an ambiguous server failure on decision', async () => {
  seedRepoCache();
  let status = 'pending';
  respond = call => {
    if (!call.startsWith('POST')) return requestAs(status);
    status = 'approved';
    return new Response('bad gateway', { status: 502 });
  };
  const { request, decision } = await decide('approve');

  expect(AsyncResult.isFailure(decision)).toBe(true);
  expect(AsyncResult.isSuccess(request) && request.value.status).toBe('approved');
  expect(calls.filter(call => call === `GET ${REQUEST_PATH}`)).toHaveLength(2);
  expect(readCachedRepoDetail('gh:1', { owner: 'octo', repo: 'shop' })).toBeUndefined();
  expect(readCachedRepos('gh:1')).toBeUndefined();
});
