import { WIZARD_COMMAND } from '@codetinder/core';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

// A dialog's portal renders nothing without a DOM: its contents are what is under test.
vi.mock('../components/ui/Modal', () => ({
  Modal: ({ children }: { readonly children: ReactNode }) => children,
}));

import { makeRepo, renderMarkup } from '../test-support';
import { RemoveProjectDialog } from './RemoveProjectDialog';

const setupPrUrl = 'https://github.com/octo/shop/pull/3';
const modal = { open: true, onOpenChange: () => undefined, onClosed: () => undefined };

const render = (repo: Parameters<typeof makeRepo>[0]) =>
  renderMarkup(<RemoveProjectDialog modal={modal} repo={makeRepo(repo)} />);

describe('RemoveProjectDialog', () => {
  it('closes an unmerged setup PR from the page', async () => {
    const markup = await render({ setupState: 'SetupOpen', setupPrUrl });
    expect(markup).toContain('Close setup PR');
    expect(markup).toContain('Cancel');
    expect(markup).toContain('>CODETINDER_REPO_PRIVATE_KEY</code>');
    expect(markup).not.toContain(WIZARD_COMMAND);
  });

  it('hands over the wizard, and what to choose in it, once CodeTinder is merged', async () => {
    const markup = await render({ setupState: 'Ready' });
    expect(markup).toContain(`>${WIZARD_COMMAND}</code>`);
    expect(markup).toContain('>Remove CodeTinder</strong>');
    expect(markup).toContain('>CODETINDER_REPO_PRIVATE_KEY</code>');
    expect(markup).toContain('>Copy</span>');
    expect(markup).toContain('>Close</button>');
    expect(markup).not.toContain('Close setup PR');
    expect(markup).not.toMatch(/>Remove[^<]*<\/button>/u);
  });

  it('also offers to close a setup PR left open beside a merged one', async () => {
    const markup = await render({ setupState: 'Ready', setupPrUrl });
    expect(markup).toContain('Close setup PR');
    expect(markup).toContain(WIZARD_COMMAND);
  });
});
