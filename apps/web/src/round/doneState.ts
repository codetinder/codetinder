import type { GitHubLearnState } from '@codetinder/api/github';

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

/** The Done button: what it reads, whether it can be pressed, and whether it wears its heart. */
export type DoneState = {
  readonly label: string;
  readonly canFinish: boolean;
  readonly hasHeart: boolean;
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
    return 'CodeTinder is learning these swipes in GitHub Actions. Its reply lands on the pull request.';
  }
  if (learn._tag === 'Learned') {
    return 'CodeTinder has learned these swipes. Change one to teach it more.';
  }
  if (learn.reason === 'Failed') {
    return 'The learn workflow failed. Check the Actions log or PR comment for why, then press Learn again.';
  }
  if (learn.reason === 'NotStarted') return NOT_STARTED_LINE;
  return 'The learn workflow timed out before finishing. Press Learn again to give it another go.';
};

const NOT_STARTED_LINE =
  "The learn workflow didn't start on GitHub. Press Learn again to give it another go.";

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
    return `CodeTinder learned from your ${swipes}. Its reply is on the pull request.`;
  }
  if (learn?._tag === 'NotLearned') {
    return 'A teammate updated the swipes after you pressed Done. Your learn run is still running in GitHub Actions, or press Learn again to learn the latest swipes.';
  }
  if (learn?._tag !== 'Unfinished') {
    return isPrHeadMoved
      ? `CodeTinder is learning from your ${swipes} in GitHub Actions. It'll update .codetinder/principles.md without rewriting the newer commits. Don't keep it waiting.`
      : `CodeTinder is learning from your ${swipes} in GitHub Actions. It'll update .codetinder/principles.md and reply on the pull request with the rewrite. Don't keep it waiting.`;
  }
  if (learn.reason === 'Failed') {
    return 'The learn workflow failed. Check the Actions log or PR comment for why, then try again.';
  }
  if (learn.reason === 'NotStarted') return NOT_STARTED_LINE;
  return 'The learn workflow went quiet before it finished. Press Learn again to give it another go.';
};
