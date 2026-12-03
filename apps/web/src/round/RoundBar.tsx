import type { BrowserRoundDetail } from '@codetinder/api/github';
import { cn } from '@codetinder/ui';
import { CodeHeart } from '@codetinder/ui/react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { siteUrl } from '../config';

/**
 * The round's bar: home, the pull request and function it is about (a link to the pull request's
 * files), how far through the cards it is, and `action`: Done, or that the round is read-only.
 */
export const RoundBar = ({
  details: { repoFullName, prNumber, prUrl, round },
  cardNumber,
  progress,
  action,
}: {
  readonly details: BrowserRoundDetail;
  readonly cardNumber: number;
  readonly progress?: ReactNode;
  readonly action: ReactNode;
}) => {
  const { symbol } = round.target;
  return (
    <header
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-[clamp(1rem,2.5vw,2rem)] gap-y-3 bg-white/55 px-[clamp(1rem,3vw,2.5rem)] py-[0.85rem] shadow-[0_1px_0_rgb(164_9_44/0.08)]',
        // Phones: home, the pull request and the action on one row; the progress takes the next one,
        // full width.
        'max-sm:grid-cols-[auto_minmax(0,1fr)_auto] max-sm:pt-[0.6rem] max-sm:pb-[0.75rem]',
      )}
    >
      <a
        href={siteUrl('/')}
        className="grid rounded-[0.6rem] text-lipstick"
        aria-label="CodeTinder home"
      >
        <CodeHeart className="size-10 max-sm:size-8" />
      </a>
      {/* The page's heading: which pull request and function this round is on. */}
      <h1 className="min-w-0">
        <a
          className="flex min-w-0 items-center gap-[0.4em] whitespace-nowrap text-[1.05rem] font-semibold text-wine hover:underline max-sm:text-[0.95rem]"
          href={`${prUrl}/files`}
          target="_blank"
          rel="noreferrer"
          title={`${symbol} in the pull request's files`}
        >
          <span className="overflow-hidden text-ellipsis max-sm:hidden">
            {repoFullName.split('/').at(-1)}
          </span>
          <span className="flex-none">#{prNumber}</span>
          <span aria-hidden="true" className="flex-none">
            ·
          </span>
          <code className="overflow-hidden text-ellipsis text-[0.95em] text-ink">{symbol}</code>
          <ArrowSquareOutIcon className="size-[1em] flex-none" aria-hidden="true" />
        </a>
      </h1>
      <div className="flex items-center gap-3 max-sm:col-span-full max-sm:row-start-2">
        <span className="whitespace-nowrap font-semibold text-wine tabular-nums">
          {cardNumber} of {round.cards.length}
        </span>
        {progress}
      </div>
      {action}
    </header>
  );
};
