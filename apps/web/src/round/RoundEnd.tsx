import type { GitHubLearnState } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import { CodeHeart } from '@codetinder/ui/react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { DoneButton } from './DoneButton';
import { type DoneState, deliveryLink, learnLine } from './doneState';

/** What the swipes came to, and where learning them stands. */
const summaryLine = ({
  likedCount,
  learn,
}: {
  readonly likedCount: number;
  readonly learn: GitHubLearnState | undefined;
}) => {
  const asked = learn === undefined ? null : learnLine(learn);
  if (asked !== null) return asked;
  if (likedCount === 0) {
    return 'Picky. Press Done and CodeTinder learns what you swipe left on, too.';
  }
  return 'Press Done and CodeTinder learns your type.';
};

const actionClass = 'mt-2 px-[2.5em] py-[0.9em] text-[1.05em]';

/** The card under the round's last: what the swipes came to, and Done. */
export const RoundEnd = ({
  likedCount,
  total,
  learn,
  done,
  isSending,
  onDone,
  onSwipeAgain,
}: {
  readonly likedCount: number;
  readonly total: number;
  /** Where learning the swipes stands; none when it can't be read. */
  readonly learn: GitHubLearnState | undefined;
  readonly done: DoneState;
  readonly isSending: boolean;
  readonly onDone: () => void;
  readonly onSwipeAgain: () => void;
}) => {
  const delivery = deliveryLink(learn);
  return (
    <section
      className="grid flex-1 cursor-default content-center justify-items-center gap-4 p-4 text-center text-ink"
      aria-live="polite"
    >
      <CodeHeart className="size-[4.5em] text-lipstick" />
      <h2 className="font-display text-[2.2em] font-bold leading-[1.05] text-candy-red text-shadow-emboss">
        That's all {total}.
      </h2>
      <p className="max-w-[30ch] text-[1.05em] text-balance text-ink-soft">
        You liked {likedCount} of {total}. {summaryLine({ likedCount, learn })}
      </p>
      {delivery !== undefined ? (
        <a
          className={cn(pillVariants(), actionClass)}
          href={delivery.href}
          target="_blank"
          rel="noreferrer"
        >
          {delivery.label}
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
      ) : (
        <DoneButton done={done} className={actionClass} onClick={onDone} />
      )}
      <button
        type="button"
        className="cursor-pointer bg-transparent px-2 py-1 text-[0.95em] font-semibold text-ink-faint underline underline-offset-[0.2em] not-disabled:hover:text-ink disabled:cursor-default disabled:opacity-60"
        disabled={isSending}
        onClick={onSwipeAgain}
      >
        Swipe again
      </button>
    </section>
  );
};
