import type { GitHubLearnState } from '@codetinder/api/github';
import { pullRequestNumber } from '../github-urls';

/** What Done reads in each learn state, and whether it asks for a learn. */
const DONE_BY_LEARN: Record<
  GitHubLearnState['_tag'],
  { readonly label: string; readonly canAsk: boolean }
> = {
  NotLearned: { label: 'Done', canAsk: true },
  Learning: { label: 'Learning…', canAsk: false },
  Learned: { label: 'Learned ✓', canAsk: false },
  Unfinished: { label: 'Learn again', canAsk: true },
};

const UNFINISHED_LINES: Record<
  Extract<GitHubLearnState, { readonly _tag: 'Unfinished' }>['reason'],
  string
> = {
  Failed: 'The learn workflow failed. Check the Actions log for why, then press Learn again.',
  NotStarted: "The learn workflow didn't start on GitHub. Press Learn again to retry.",
  Stalled: 'The learn workflow timed out before finishing. Press Learn again to retry.',
};

/** The Done button: what it reads, whether it can be pressed, and whether it wears its heart. */
export type DoneState = {
  readonly label: string;
  readonly canFinish: boolean;
  readonly hasHeart: boolean;
};

export type DeliveryLink = {
  readonly label: string;
  readonly href: string;
};

/** Where a completed learn delivered its changes, when GitHub gave a URL. */
export const deliveryLink = (learn: GitHubLearnState | undefined): DeliveryLink | undefined => {
  if (learn?._tag !== 'Learned' || learn.deliveryUrl === undefined) return undefined;
  const pr = pullRequestNumber(learn.deliveryUrl);
  return {
    label: pr !== undefined ? `Review proposal PR #${pr}` : 'View commit',
    href: learn.deliveryUrl,
  };
};

/**
 * Done asks for swipes no learn run has learned or is learning, and again for one that didn't
 * finish; a swipe change turns it back on. When where learning stands can't be read, Done can be
 * pressed, and the server decides.
 */
export const doneState = ({
  isSending,
  learn,
  hasSwipes,
}: {
  readonly isSending: boolean;
  /** None when its last read failed. */
  readonly learn: GitHubLearnState | undefined;
  readonly hasSwipes: boolean;
}): DoneState => {
  if (isSending) return { label: 'Sending…', canFinish: false, hasHeart: true };
  if (learn === undefined) return { label: 'Done', canFinish: hasSwipes, hasHeart: true };
  const { label, canAsk } = DONE_BY_LEARN[learn._tag];
  return { label, canFinish: canAsk && hasSwipes, hasHeart: canAsk };
};

/**
 * What the deck's last card says of a learn under way, done or stuck: none when no Done asked for
 * these swipes, which the card words itself.
 */
export const learnLine = (learn: GitHubLearnState): string | null => {
  if (learn._tag === 'NotLearned') return null;
  if (learn._tag === 'Learning') {
    return 'Learning these swipes in GitHub Actions. The proposal will land on the pull request.';
  }
  if (learn._tag === 'Learned') {
    return learn.deliveryUrl !== undefined
      ? 'CodeTinder learned these swipes.'
      : 'CodeTinder learned these swipes. Swipe again to change them.';
  }
  return UNFINISHED_LINES[learn.reason];
};

/** What the page says once Done has sent the swipes, as the learn run goes on. */
export const sentLine = ({
  learn,
  swipedCount,
  isPrHeadMoved = false,
}: {
  readonly learn: GitHubLearnState | undefined;
  readonly swipedCount: number;
  readonly isPrHeadMoved?: boolean;
}): string => {
  const swipes = `${swipedCount} ${swipedCount === 1 ? 'swipe' : 'swipes'}`;
  if (learn?._tag === 'Learned') {
    if (learn.deliveryUrl === undefined) {
      return `CodeTinder learned from your ${swipes}. Its reply is on the pull request.`;
    }
    const pr = pullRequestNumber(learn.deliveryUrl);
    return pr !== undefined
      ? `CodeTinder learned from your ${swipes} and opened proposal PR #${pr}.`
      : `CodeTinder learned from your ${swipes} and committed the update to the pull request.`;
  }
  if (learn?._tag === 'NotLearned') {
    return 'Swipes changed after you pressed Done. Your earlier run is still in GitHub Actions, or press Learn again for the latest swipes.';
  }
  if (learn?._tag === 'Unfinished') {
    return UNFINISHED_LINES[learn.reason];
  }
  return isPrHeadMoved
    ? `Learning from your ${swipes} in GitHub Actions. It will update .codetinder/principles.md without rewriting newer commits.`
    : `Learning from your ${swipes} in GitHub Actions. It will update .codetinder/principles.md and post the proposal on the pull request.`;
};
