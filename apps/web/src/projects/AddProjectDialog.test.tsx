import type { SetupPlanSuccess } from '@codetinder/api/github';
import { WIZARD_COMMAND } from '@codetinder/core';
import { RegistryProvider } from '@effect/atom-react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { setupPlanAtom } from '../state/repos';
import { makeRepo, renderMarkup, SHA } from '../test-support';
import { SetupSteps } from './AddProjectDialog';

const plan: SetupPlanSuccess = {
  baseSha: SHA,
  files: [
    { path: '.github/workflows/codetinder.yml', action: 'create', content: 'name: CodeTinder' },
    {
      path: 'AGENTS.md',
      action: 'update',
      content: '# Guide\n\nRead the principles.',
      added: 'Read the principles.',
      summary: 'adds a section',
    },
  ],
  untouched: [],
  notices: [],
};

describe('AddProjectDialog, step two', () => {
  it('hands over the setup command beside the files its PR adds, with nothing to press to add', async () => {
    const markup = await renderMarkup(
      <RegistryProvider
        initialValues={[
          [setupPlanAtom({ owner: 'octo', repo: 'shop' }), AsyncResult.success(plan)],
        ]}
      >
        <SetupSteps repo={makeRepo()} onBack={() => undefined} onDone={() => undefined} />
      </RegistryProvider>,
    );
    expect(markup).toContain('Run in your clone of octo/shop');
    expect(markup).toContain(`>${WIZARD_COMMAND}</code>`);
    expect(markup).toContain('>Copy</span>');
    expect(markup).toContain('.github/workflows/codetinder.yml');
    expect(markup).toContain('adds a section');
    expect(markup).toContain('>Back</button>');
    expect(markup).toContain('>Done</button>');
    expect(markup).not.toContain('Add to repo');
  });
});
