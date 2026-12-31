import type { BrowserRoundDetail, GitHubLearnState } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import { CodeHeart } from '@codetinder/ui/react';
import { ArrowLeftIcon, ArrowSquareOutIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { DoneButton } from './DoneButton';
import { type DoneState, deliveryLink, sentLine } from './doneState';

const quietLinkClass =
  'inline-flex items-center gap-[0.3em] px-2 py-1 text-[0.95em] font-semibold text-ink-faint underline underline-offset-[0.2em] hover:text-ink';

const primaryClass = 'mt-3 px-8 py-[0.95rem] text-[1.1rem]';

/**
 * After Done: the learn workflow has the swipes, and the way back. It follows the run: learned, or,
 * when the run didn't finish, Learn again.
 */
export const RoundSent = ({
  details: { repoFullName, prNumber, prUrl, isPrHeadMoved },
  swipedCount,
  learn,
  startedRunUrl,
  done,
  onDone,
}: {
  readonly details: BrowserRoundDetail;
  readonly swipedCount: number;
  /** Where learning the swipes stands; none when it can't be read. */
  readonly learn: GitHubLearnState | undefined;
  /** The workflow run Done started, when GitHub said which. */
  readonly startedRunUrl: string | undefined;
  readonly done: DoneState;
  readonly onDone: () => void;
}) => {
  const [owner = '', repo = ''] = repoFullName.split('/');
  const isUnfinished = learn?._tag === 'Unfinished';
  const isSuperseded = learn?._tag === 'NotLearned';
  const canRetry = isUnfinished || isSuperseded;
  const retryDone =
    isSuperseded && done.label === 'Done' ? { ...done, label: 'Learn again' } : done;
  const knownRunUrl = learn?._tag === 'Learning' || isUnfinished ? learn.workflowRunUrl : undefined;
  const runUrl = knownRunUrl ?? startedRunUrl;
  const delivery = deliveryLink(learn);
  const heading = (() => {
    if (learn?._tag === 'Learned') return `Learned on #${prNumber}`;
    if (isUnfinished) return "Learn didn't finish";
    return `Sent to #${prNumber}`;
  })();
  const primaryAction = (() => {
    if (canRetry) {
      return <DoneButton done={retryDone} className={primaryClass} onClick={onDone} />;
    }
    if (delivery !== undefined) {
      return (
        <a
          className={cn(pillVariants(), primaryClass)}
          href={delivery.href}
          target="_blank"
          rel="noreferrer"
        >
          {delivery.label}
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
      );
    }
    return (
      <a className={cn(pillVariants(), primaryClass)} href={prUrl}>
        <ArrowLeftIcon aria-hidden="true" />
        Back to the pull request
      </a>
    );
  })();
  return (
    <main className="grid min-h-dvh place-items-center bg-page px-4 pt-8 pb-[calc(2rem_+_env(safe-area-inset-bottom))]">
      <section
        className="grid w-[min(34rem,100%)] justify-items-center gap-4 rounded-[2rem] bg-card px-[clamp(1.5rem,4vw,2.75rem)] py-[clamp(2rem,5vw,3.25rem)] text-center text-ink shadow-lift animate-arrive motion-reduce:animate-none"
        aria-live="polite"
      >
        <CodeHeart className="size-20 text-lipstick animate-beat-once motion-reduce:animate-none" />
        <h1 className="font-display text-[clamp(2rem,1.5rem_+_1.5vw,2.75rem)] font-bold leading-[1.05] text-candy-red text-shadow-emboss">
          {heading}
        </h1>
        <p className="max-w-[38ch] text-[1.1rem] text-pretty text-ink-soft [overflow-wrap:anywhere]">
          {sentLine({ learn, swipedCount, isPrHeadMoved: isPrHeadMoved === true })}
        </p>
        {primaryAction}
        <div className="flex flex-wrap justify-center gap-x-4 gap-y-1">
          {(canRetry || delivery !== undefined) && (
            <a className={quietLinkClass} href={prUrl}>
              Back to the pull request
            </a>
          )}
          {runUrl !== undefined && (
            <a className={quietLinkClass} href={runUrl} target="_blank" rel="noreferrer">
              View workflow run
              <ArrowSquareOutIcon aria-hidden="true" />
            </a>
          )}
          <Link className={quietLinkClass} to="/projects/$owner/$repo" params={{ owner, repo }}>
            See {repo}
          </Link>
        </div>
      </section>
    </main>
  );
};
