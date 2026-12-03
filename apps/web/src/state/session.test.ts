import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Atom from 'effect/reactivity/Atom';
import * as AtomRegistry from 'effect/reactivity/AtomRegistry';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const location = vi.hoisted(() => {
  const stub = { origin: 'https://codetinder.test', assign: vi.fn() };
  vi.stubGlobal('window', { location: stub });
  return stub;
});

import { logoutAtom, signInUrl, startSignIn } from './session';
import { toastManager } from './toasts';

let respond: () => Response;
Atom.runtime.addGlobalLayer(Layer.succeed(FetchHttpClient.Fetch, async () => respond()));

const logout = async () => {
  const registry = AtomRegistry.make();
  registry.mount(logoutAtom);
  registry.set(logoutAtom, undefined);
  await Effect.runPromiseExit(
    AtomRegistry.getResult(registry, logoutAtom, { suspendOnWaiting: true }),
  );
};

beforeEach(() => {
  vi.restoreAllMocks();
  location.assign.mockReset();
});

describe('startSignIn', () => {
  it("leaves for the Worker's sign-in, to come back to the page it began on", () => {
    startSignIn('/rounds/AAAAbbbb1234');

    expect(location.assign).toHaveBeenCalledExactlyOnceWith(
      '/auth/github/start?returnTo=%2Frounds%2FAAAAbbbb1234',
    );
  });

  it('never asks to come back to another origin', () => {
    for (const elsewhere of ['https://evil.test', '//evil.test', '/\\evil.test', 'projects', '']) {
      expect(signInUrl(elsewhere)).toBe('/auth/github/start?returnTo=%2Fprojects');
    }
  });
});

describe('logoutAtom', () => {
  it('leaves for the landing page once signed out', async () => {
    respond = () => new Response(null, { status: 204 });
    await logout();
    expect(location.assign).toHaveBeenCalledOnce();
  });

  it('counts a session that already ended as signed out', async () => {
    respond = () => Response.json({ code: 'UnauthorizedError', message: 'gone' }, { status: 401 });
    await logout();
    expect(location.assign).toHaveBeenCalledOnce();
  });

  it('stays, and says so, when the sign-out was not answered', async () => {
    const addToast = vi.spyOn(toastManager, 'add').mockReturnValue('toast');
    respond = () => new Response('down', { status: 503 });
    await logout();
    expect(location.assign).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Couldn't sign you out" }),
    );
  });
});
