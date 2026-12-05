import { ForbiddenError, NotFoundError, UnauthorizedError } from '@codetinder/api/github';
import { WIZARD_COMMAND } from '@codetinder/core';
import { RegistryProvider } from '@effect/atom-react';
import * as Cause from 'effect/Cause';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

// A dialog's portal renders nothing without a DOM: its title and contents are what is under test.
vi.mock('../components/ui/Modal', () => ({
  Modal: ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
    <>
      <h2>{title}</h2>
      {children}
    </>
  ),
}));

import { clearAgentAuthAtom } from '../state/repos';
import { makeRepo, renderMarkup } from '../test-support';
import { RemoveCredentialDialog } from './RemoveCredentialDialog';

const modal = { open: true, onOpenChange: () => undefined, onClosed: () => undefined };

const render = (result: AsyncResult.AsyncResult<unknown, unknown> = AsyncResult.initial()) =>
  renderMarkup(
    <RegistryProvider initialValues={[[clearAgentAuthAtom, result]]}>
      <RemoveCredentialDialog modal={modal} repo={makeRepo()} />
    </RegistryProvider>,
  );

describe('RemoveCredentialDialog', () => {
  it('says what is deleted and how to connect again, before anything is', async () => {
    const markup = await render();
    expect(markup).toContain('Remove stored credential?');
    expect(markup).toContain('any pending uploads for octo/shop from codetinder.dev');
    expect(markup).toContain(`>${WIZARD_COMMAND}</code>`);
    expect(markup).toContain('>Cancel</button>');
    expect(markup).toContain('Remove credential');
    expect(markup).not.toContain('disabled=""');
    expect(markup).not.toContain('role="alert"');
  });

  it('locks both buttons while removing', async () => {
    const markup = await render(AsyncResult.initial(true));
    expect(markup).toContain('Removing…');
    expect(markup.match(/disabled=""/gu)).toHaveLength(2);
  });

  it.each([
    [new UnauthorizedError({ message: 'no session' }), 'GitHub signed you out.'],
    [new ForbiddenError({ message: 'no' }), 'You need push access to octo/shop'],
    [new NotFoundError({ message: 'There is no octo/shop.' }), 'There is no octo/shop.'],
    [new Error('offline'), 'remove the credential. Try again.'],
  ])('keeps the dialog up and says why it failed: %s', async (error, text) => {
    const markup = await render(AsyncResult.failure(Cause.fail(error)));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain(text);
  });
});
