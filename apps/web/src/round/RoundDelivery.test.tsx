import { AskIdSchema } from '@codetinder/api';
import type { GitHubLearnState } from '@codetinder/api/github';
import * as Schema from 'effect/Schema';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { makeRound, renderWithRouter } from '../test-support';
import { deliveryLink, doneState, learnLine, sentLine } from './doneState';
import { RoundEnd } from './RoundEnd';
import { RoundSent } from './RoundSent';

const ASK_ID = Schema.decodeSync(AskIdSchema)('7c9e6679-7425-40de-944b-e07fc1f90ae7');
const PROPOSAL_PR_URL = 'https://github.com/octo/shop/pull/99';
const COMMIT_URL = 'https://github.com/octo/shop/commit/0123456789abcdef';
const RUN_URL = 'https://github.com/octo/shop/actions/runs/77';

describe('deliveryLink', () => {
  it('labels proposal PR URLs with their PR number and commit URLs as View commit', () => {
    expect(deliveryLink({ _tag: 'Learned', deliveryUrl: PROPOSAL_PR_URL })).toEqual({
      label: 'Review proposal PR #99',
      href: PROPOSAL_PR_URL,
    });
    expect(deliveryLink({ _tag: 'Learned', deliveryUrl: COMMIT_URL })).toEqual({
      label: 'View commit',
      href: COMMIT_URL,
    });
    expect(deliveryLink({ _tag: 'Learned' })).toBeUndefined();
    expect(deliveryLink({ _tag: 'NotLearned' })).toBeUndefined();
    expect(deliveryLink(undefined)).toBeUndefined();
  });
});

describe('learnLine and sentLine', () => {
  it('reflects proposal PR and commit deliveries in Learned copy', () => {
    expect(learnLine({ _tag: 'Learned', deliveryUrl: PROPOSAL_PR_URL })).toBe(
      'CodeTinder learned these swipes.',
    );
    expect(learnLine({ _tag: 'Learned' })).toBe(
      'CodeTinder learned these swipes. Swipe again to change them.',
    );

    expect(
      sentLine({ learn: { _tag: 'Learned', deliveryUrl: PROPOSAL_PR_URL }, swipedCount: 3 }),
    ).toBe('CodeTinder learned from your 3 swipes and opened proposal PR #99.');
    expect(sentLine({ learn: { _tag: 'Learned', deliveryUrl: COMMIT_URL }, swipedCount: 1 })).toBe(
      'CodeTinder learned from your 1 swipe and committed the update to the pull request.',
    );
    expect(sentLine({ learn: { _tag: 'Learned' }, swipedCount: 2 })).toBe(
      'CodeTinder learned from your 2 swipes. Its reply is on the pull request.',
    );
  });
});

describe('RoundSent', () => {
  const details = makeRound();
  const noop = () => undefined;

  it('promotes Review proposal PR #N as primary pill and keeps Back to the pull request secondary', async () => {
    const learn: GitHubLearnState = { _tag: 'Learned', deliveryUrl: PROPOSAL_PR_URL };
    const markup = await renderWithRouter(
      <RoundSent
        details={details}
        swipedCount={3}
        learn={learn}
        startedRunUrl={RUN_URL}
        done={doneState({ isSending: false, learn, hasSwipes: true })}
        onDone={noop}
      />,
    );

    expect(markup).toContain('Learned on #42');
    expect(markup).toContain(`href="${PROPOSAL_PR_URL}"`);
    expect(markup).toContain('Review proposal PR #99');
    expect(markup).toContain(`href="${details.prUrl}"`);
    expect(markup).toContain('Back to the pull request');
    expect(markup).toContain('href="/projects/octo/shop"');
    expect(markup).toContain('>See shop</a>');
  });

  it('promotes View commit as primary pill when deliveryUrl is a commit URL', async () => {
    const learn: GitHubLearnState = { _tag: 'Learned', deliveryUrl: COMMIT_URL };
    const markup = await renderWithRouter(
      <RoundSent
        details={details}
        swipedCount={2}
        learn={learn}
        startedRunUrl={undefined}
        done={doneState({ isSending: false, learn, hasSwipes: true })}
        onDone={noop}
      />,
    );

    expect(markup).toContain('Learned on #42');
    expect(markup).toContain(`href="${COMMIT_URL}"`);
    expect(markup).toContain('View commit');
    expect(markup).toContain('Back to the pull request');
  });

  it('uses state-aware heading for Unfinished and Learning states', async () => {
    const unfinished: GitHubLearnState = {
      _tag: 'Unfinished',
      askId: ASK_ID,
      reason: 'Failed',
    };
    const unfinishedMarkup = await renderWithRouter(
      <RoundSent
        details={details}
        swipedCount={3}
        learn={unfinished}
        startedRunUrl={RUN_URL}
        done={doneState({ isSending: false, learn: unfinished, hasSwipes: true })}
        onDone={noop}
      />,
    );
    expect(unfinishedMarkup).toContain('Learn didn&#x27;t finish');
    expect(unfinishedMarkup).toContain('Learn again');
    expect(unfinishedMarkup).toContain('Back to the pull request');

    const learning: GitHubLearnState = {
      _tag: 'Learning',
      askId: ASK_ID,
    };
    const learningMarkup = await renderWithRouter(
      <RoundSent
        details={details}
        swipedCount={3}
        learn={learning}
        startedRunUrl={RUN_URL}
        done={doneState({ isSending: false, learn: learning, hasSwipes: true })}
        onDone={noop}
      />,
    );
    expect(learningMarkup).toContain('Sent to #42');
    expect(learningMarkup).toContain('Back to the pull request');
  });
});

describe('RoundEnd', () => {
  const noop = () => undefined;

  it('replaces the disabled Learned button with Review proposal PR #N and keeps Swipe again', () => {
    const learn: GitHubLearnState = { _tag: 'Learned', deliveryUrl: PROPOSAL_PR_URL };
    const markup = renderToStaticMarkup(
      <RoundEnd
        likedCount={2}
        total={3}
        learn={learn}
        done={doneState({ isSending: false, learn, hasSwipes: true })}
        isSending={false}
        onDone={noop}
        onSwipeAgain={noop}
      />,
    );

    expect(markup).toContain(`href="${PROPOSAL_PR_URL}"`);
    expect(markup).toContain('target="_blank"');
    expect(markup).toContain('Review proposal PR #99');
    expect(markup).not.toContain('Learned ✓');
    expect(markup).toContain('Swipe again');
  });

  it('renders View commit when deliveryUrl is a commit URL', () => {
    const learn: GitHubLearnState = { _tag: 'Learned', deliveryUrl: COMMIT_URL };
    const markup = renderToStaticMarkup(
      <RoundEnd
        likedCount={2}
        total={3}
        learn={learn}
        done={doneState({ isSending: false, learn, hasSwipes: true })}
        isSending={false}
        onDone={noop}
        onSwipeAgain={noop}
      />,
    );

    expect(markup).toContain(`href="${COMMIT_URL}"`);
    expect(markup).toContain('View commit');
    expect(markup).not.toContain('Learned ✓');
    expect(markup).toContain('Swipe again');
  });

  it('keeps the DoneButton when Learned has no deliveryUrl', () => {
    const learn: GitHubLearnState = { _tag: 'Learned' };
    const markup = renderToStaticMarkup(
      <RoundEnd
        likedCount={0}
        total={3}
        learn={learn}
        done={doneState({ isSending: false, learn, hasSwipes: true })}
        isSending={false}
        onDone={noop}
        onSwipeAgain={noop}
      />,
    );

    expect(markup).toContain('Learned ✓');
    expect(markup).toContain('Swipe again');
  });
});
