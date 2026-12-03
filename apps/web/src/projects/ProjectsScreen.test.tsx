import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { makeRepo, renderMarkup } from '../test-support';
import { ProjectsScreen } from './ProjectsScreen';

const appInstallUrl = 'https://github.com/apps/codetinder/installations/new';

describe('ProjectsScreen', () => {
  it('asks to install the app while it can see no repo', async () => {
    const markup = await renderMarkup(<ProjectsScreen appInstallUrl={appInstallUrl} repos={[]} />);
    expect(markup).toContain('Install CodeTinder on GitHub');
    expect(markup).toContain(`href="${appInstallUrl}"`);
    expect(markup).not.toContain('Add a repo');
  });

  it('asks to add a repo once the app is installed on one', async () => {
    const markup = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[makeRepo({ setupState: 'NotAdded' })]}
      />,
    );
    expect(markup).toContain('No matches yet');
    expect(markup).toContain('Add a repo');
    expect(markup).toContain('Manage repos on GitHub');
  });

  it('lists the matches, each with the one PR it waits on, and leaves out repos not added', async () => {
    const markup = await renderMarkup(
      <ProjectsScreen
        appInstallUrl={appInstallUrl}
        repos={[
          makeRepo(),
          makeRepo({
            id: 'gh:2',
            name: 'setting-up',
            setupState: 'SetupOpen',
            setupPrUrl: 'https://github.com/octo/setting-up/pull/3',
          }),
          makeRepo({
            id: 'gh:3',
            name: 'leaving',
            setupState: 'Removing',
            removalPrUrl: 'https://github.com/octo/leaving/pull/9',
          }),
          makeRepo({ id: 'gh:4', name: 'single', setupState: 'NotAdded' }),
        ]}
      />,
    );
    expect(markup).toContain('Your matches');
    expect(markup).toContain('href="/projects/octo/shop"');
    expect(markup).toContain('Swiping on your pull requests');
    expect(markup).toContain('href="https://github.com/octo/setting-up/pull/3"');
    expect(markup).toContain('Removing. Merge #9 to finish.');
    expect(markup).toContain('Review removal PR');
    expect(markup).not.toContain('single');
  });
});
