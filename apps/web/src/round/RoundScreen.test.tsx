import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  vi.stubGlobal('window', { location: { origin: 'https://codetinder.test' } });
});

import { makeRound, renderMarkup } from '../test-support';
import { ReadOnlyRoundScreen } from './ReadOnlyRoundScreen';
import { RoundScreen } from './RoundScreen';
import { RoundSent } from './RoundSent';

describe('RoundScreen, for someone who can push', () => {
  it('names the pull request and function, and offers the verdicts and Done', async () => {
    const markup = await renderMarkup(<RoundScreen details={makeRound()} />);
    expect(markup).toContain('#42');
    expect(markup).toContain('href="https://github.com/octo/shop/pull/42/files"');
    expect(markup).toContain('1 of 3');
    expect(markup).toContain('Nope');
    expect(markup).toContain('Like');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Done/);
    expect(markup).not.toContain('Read-only');
  });

  it('carries on from the cards already swiped', async () => {
    const markup = await renderMarkup(
      <RoundScreen details={makeRound({ myVerdicts: { c1: 'like' } })} />,
    );
    expect(markup).toContain('2 of 3');
    expect(markup).toContain('Undo last swipe');
    expect(markup).toMatch(/<button[^>]*>Done/);
    expect(markup).not.toMatch(/<button[^>]*disabled=""[^>]*>Done/);
  });

  it('opens on the learn already running for its swipes', async () => {
    const markup = await renderMarkup(
      <RoundScreen
        details={makeRound({
          myVerdicts: { c1: 'like', c2: 'like', c3: 'dislike' },
          learn: { _tag: 'Learning', askId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' },
        })}
      />,
    );
    expect(markup).toContain('Learning…');
    expect(markup).toContain('You liked 2 of 3.');
  });
});

describe('ReadOnlyRoundScreen, for someone who can only read', () => {
  it('steps through the cards, with nothing to swipe or send, and says why', async () => {
    const markup = await renderMarkup(
      <ReadOnlyRoundScreen details={makeRound({ canSwipe: false })} />,
    );
    expect(markup).toContain('Read-only</span>');
    expect(markup).toContain('you need push access to octo/shop to swipe and trigger learn.');
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Previous/);
    expect(markup).toContain('Next');
    for (const control of ['>Done', 'Undo', 'aria-keyshortcuts']) {
      expect(markup).not.toContain(control);
    }
  });
});

describe('RoundSent', () => {
  const render = (learn: Parameters<typeof RoundSent>[0]['learn'], startedRunUrl?: string) =>
    renderMarkup(
      <RoundSent
        details={makeRound()}
        swipedCount={3}
        learn={learn}
        startedRunUrl={startedRunUrl}
        done={{ label: 'Learn again', canFinish: true, hasHeart: true }}
        onDone={() => undefined}
      />,
    );
  const runUrl = 'https://github.com/octo/shop/actions/runs/1';

  it('leads back to the pull request while it learns, with the run once its URL is known', async () => {
    const markup = await render({ _tag: 'Learned' }, runUrl);
    expect(markup).toContain('Sent to #42');
    expect(markup).toContain('href="https://github.com/octo/shop/pull/42"');
    expect(markup).toContain(`href="${runUrl}"`);
    expect(markup).toContain('href="/projects/octo/shop"');
    expect(markup).not.toContain('Learn again');
    expect(await render({ _tag: 'Learned' })).not.toContain('View workflow run');
  });

  it("offers to learn again when the run didn't finish", async () => {
    const { learn } = makeRound({
      learn: {
        _tag: 'Unfinished',
        askId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
        reason: 'Failed',
        workflowRunUrl: runUrl,
      },
    });
    const markup = await render(learn);
    expect(markup).toMatch(/<button[^>]*>Learn again/);
    expect(markup).toContain(`href="${runUrl}"`);
  });
});
