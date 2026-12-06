import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', {
    location: { origin: 'https://codetinder.test' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
});

import { makeRepo, makeRound } from '../test-support';
import { repoAtom } from './repos';
import { doneAtom, followLearnAtom, learnAtom, saveVerdictsAtom } from './rounds';

const { id } = makeRound();
const askId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

let calls: { readonly call: string; readonly body: unknown }[] = [];
let respond: (call: string) => Response;
Atom.runtime.addGlobalLayer(
  Layer.succeed(FetchHttpClient.Fetch, async (input, init) => {
    const call = `${init?.method ?? 'GET'} ${new URL(input.toString()).pathname}`;
    const { body } = init ?? {};
    calls.push({
      call,
      body: body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : undefined,
    });
    return respond(call);
  }),
);

const LEARN_READ = `GET /api/rounds/${id}/learn`;
const learnReads = () => calls.filter(({ call }) => call === LEARN_READ).length;

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('saveVerdictsAtom', () => {
  it('saves every verdict, then reads where learning them stands again', async () => {
    respond = call =>
      call === LEARN_READ
        ? Response.json({ _tag: 'NotLearned' })
        : new Response(null, { status: 204 });
    const registry = AtomRegistry.make();
    registry.mount(learnAtom(id));
    registry.mount(saveVerdictsAtom(id));
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(learnAtom(id)))).toBe(true));

    registry.set(saveVerdictsAtom(id), { c1: 'like', c2: 'dislike' });

    await vi.waitFor(() => expect(learnReads()).toBe(2));
    expect(calls[1]).toEqual({
      call: `PUT /api/rounds/${id}/swipes`,
      body: { verdicts: { c1: 'like', c2: 'dislike' } },
    });
  });
});

describe('doneAtom', () => {
  it('sends the verdicts, and has read that they are being learned by the time it ends', async () => {
    let isAsked = false;
    respond = call => {
      if (call === LEARN_READ) {
        return Response.json(isAsked ? { _tag: 'Learning', askId } : { _tag: 'NotLearned' });
      }
      isAsked = true;
      return Response.json({
        askId,
        workflowRunUrl: 'https://github.com/octo/shop/actions/runs/1',
      });
    };
    const registry = AtomRegistry.make();
    registry.mount(learnAtom(id));
    registry.mount(doneAtom(id));
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(learnAtom(id)))).toBe(true));

    registry.set(doneAtom(id), { c1: 'like' });
    const exit = await Effect.runPromiseExit(
      AtomRegistry.getResult(registry, doneAtom(id), { suspendOnWaiting: true }),
    );

    expect(exit._tag).toBe('Success');
    expect(calls.find(({ call }) => call.startsWith('POST'))).toEqual({
      call: `POST /api/rounds/${id}/done`,
      body: { verdicts: { c1: 'like' } },
    });
    expect(registry.get(learnAtom(id))).toMatchObject({ value: { _tag: 'Learning' } });
  });
});

describe('a refused Done', () => {
  it('has the repo read again, to say what stands in its way now', async () => {
    const REPO_READ = 'GET /api/repos/octo/shop';
    respond = call => {
      if (call === LEARN_READ) return Response.json({ _tag: 'NotLearned' });
      if (call === REPO_READ) {
        return Response.json({
          repo: makeRepo(),
          principles: { _tag: 'Missing' },
          recentRounds: [],
        });
      }
      return Response.json({ code: 'ConflictError', message: 'closed' }, { status: 409 });
    };
    const registry = AtomRegistry.make();
    const repo = repoAtom({ owner: 'octo', repo: 'shop' });
    registry.mount(repo);
    registry.mount(doneAtom(id));
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(repo))).toBe(true));

    registry.set(doneAtom(id), { c1: 'like' });

    await vi.waitFor(() => expect(calls.filter(({ call }) => call === REPO_READ)).toHaveLength(2));
  });
});

describe('followLearnAtom', () => {
  it('reads every 4 seconds while mounted, through a read that fails, and stops when unmounted', async () => {
    vi.useFakeTimers({ now: 1_781_524_800_000 });
    respond = () => Response.json({ _tag: 'Learning', askId });
    const registry = AtomRegistry.make();
    registry.mount(learnAtom(id));
    const unfollow = registry.mount(followLearnAtom(id));
    await vi.advanceTimersByTimeAsync(0);
    expect(learnReads()).toBe(1);

    await vi.advanceTimersByTimeAsync(3999);
    expect(learnReads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(learnReads()).toBe(2);

    respond = () => new Response('down', { status: 503 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(AsyncResult.isFailure(registry.get(learnAtom(id)))).toBe(true);

    respond = () => Response.json({ _tag: 'Learned' });
    await vi.advanceTimersByTimeAsync(4000);
    expect(registry.get(learnAtom(id))).toMatchObject({ value: { _tag: 'Learned' } });

    const readsSoFar = learnReads();
    unfollow();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(learnReads()).toBe(readsSoFar);
  });
});
