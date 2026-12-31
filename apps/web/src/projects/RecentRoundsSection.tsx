import type { RecentRoundSummary } from '@codetinder/api/github';
import { cn } from '@codetinder/ui';
import { CaretRightIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { formatLocalTime } from '../localTime';
import { sectionTitleClass } from './ProjectsLayout';

const MAX_RECENT_ROUNDS = 5;

/** Up to five recent rounds for a repo, each linking straight to its swipe deck. */
export const RecentRoundsSection = ({
  recentRounds,
}: {
  readonly recentRounds: readonly RecentRoundSummary[];
}) => {
  if (recentRounds.length === 0) return null;
  const visibleRounds = recentRounds.slice(0, MAX_RECENT_ROUNDS);
  return (
    <section className="mt-[clamp(2.5rem,7vw,4rem)]" aria-labelledby="recent-rounds-title">
      <h2 id="recent-rounds-title" className={cn(sectionTitleClass, 'mb-[clamp(1rem,3vw,1.5rem)]')}>
        Recent rounds
      </h2>
      <ul className="overflow-hidden rounded-[16px] bg-card shadow-card">
        {visibleRounds.map(({ id, prNumber, symbol, file, createdAt }) => (
          <li key={id} className="not-first:border-t not-first:border-rule">
            <Link
              className="group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-6 py-4 text-ink transition-colors duration-[160ms] ease-out hover:bg-petal-wash focus-visible:outline-offset-[-3px] motion-reduce:transition-none max-sm:px-5"
              to="/rounds/$id"
              params={{ id }}
            >
              <span className="grid min-w-0 gap-[0.15rem]">
                <span className="flex min-w-0 items-baseline gap-[0.35rem] text-[1.05rem] font-bold text-ink group-hover:text-lipstick">
                  <span className="flex-none tabular-nums">#{prNumber}</span>
                  <span className="flex-none text-ink-faint" aria-hidden="true">
                    ·
                  </span>
                  <code className="truncate font-mono text-[0.95em] font-semibold">{symbol}</code>
                </span>
                <span className="truncate text-[0.9rem] text-ink-faint">{file}</span>
              </span>
              <span className="flex flex-none items-center gap-2 text-[0.9rem] text-ink-faint">
                <span className="whitespace-nowrap tabular-nums">
                  {formatLocalTime(createdAt, { dateStyle: 'medium' })}
                </span>
                <CaretRightIcon
                  className="size-4 flex-none text-petal [transition:translate_200ms_var(--ease-spring),color_160ms_var(--ease-out)] group-hover:translate-x-[0.15rem] group-hover:text-lipstick motion-reduce:transition-none"
                  aria-hidden="true"
                />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
};
