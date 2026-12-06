import { Button } from '@base-ui/react/button';
import { cn } from '@codetinder/ui';
import { CodeHeart } from '@codetinder/ui/react';
import { useAtom } from '@effect/atom-react';
import { ArrowsClockwiseIcon, HeartBreakIcon } from '@phosphor-icons/react';
import { type ReactNode, useId } from 'react';
import { siteUrl } from '../config';
import { logoutAtom } from '../state/session';

export const titleClass =
  'font-display text-[clamp(2.25rem,1.5rem_+_2.5vw,3.75rem)] leading-[1.05] font-bold text-balance text-candy-red text-shadow-emboss';
export const sectionTitleClass =
  'font-display text-[clamp(1.75rem,1.3rem_+_1.2vw,2.5rem)] leading-[1.1] font-bold text-balance text-candy-red text-shadow-emboss';
export const leadClass =
  'mt-2 mb-[clamp(1.5rem,4vw,2.25rem)] max-w-[44ch] text-[1.15rem] font-semibold text-balance text-wine';
export const quietLinkClass =
  'inline-flex items-center gap-[0.35rem] font-semibold text-wine hover:text-lipstick hover:underline hover:underline-offset-[0.2em] [&_svg]:flex-none';

export type SyncProps = {
  readonly isRefreshing?: boolean;
  readonly hasRefreshError?: boolean;
  readonly onRefresh?: () => void;
};

/** Revalidates dashboard data on demand and shows when a background refresh is in flight. */
export const RefreshControl = ({
  isRefreshing = false,
  onRefresh,
  className,
}: {
  readonly isRefreshing?: boolean;
  readonly onRefresh?: () => void;
  readonly className?: string;
}) => {
  const labelId = useId();
  if (onRefresh === undefined && !isRefreshing) return null;
  return (
    <span className={cn('inline-flex items-center', className)}>
      <Button
        type="button"
        className="inline-flex min-h-11 cursor-pointer items-center gap-[0.4rem] rounded-pill bg-white/55 px-4 text-[0.95rem] font-semibold whitespace-nowrap text-wine transition-[background-color,color,scale] duration-[160ms] ease-out hover:not-data-[disabled]:bg-card hover:not-data-[disabled]:text-lipstick active:not-data-[disabled]:scale-[0.96] data-[disabled]:cursor-default data-[disabled]:opacity-75 motion-reduce:transition-none [&_svg]:size-[1.05em] [&_svg]:flex-none"
        disabled={isRefreshing || onRefresh === undefined}
        focusableWhenDisabled
        aria-labelledby={labelId}
        {...(onRefresh !== undefined && { onClick: onRefresh })}
      >
        <ArrowsClockwiseIcon
          weight="bold"
          className={cn(isRefreshing && 'motion-safe:animate-spin')}
          aria-hidden="true"
        />
        <span id={labelId}>{isRefreshing ? 'Refreshing…' : 'Refresh'}</span>
      </Button>
      <span role="status" className="sr-only">
        {isRefreshing ? 'Refreshing from GitHub.' : ''}
      </span>
    </span>
  );
};

/** Subtle inline warning kept above cached dashboard data when background revalidation fails. */
export const RefreshErrorNotice = ({ className }: { readonly className?: string }) => (
  <p
    role="status"
    className={cn(
      'flex items-start gap-2 rounded-[12px] border border-petal bg-petal-wash px-4 py-2.5 text-[0.95rem] font-semibold text-pretty text-wine',
      className,
    )}
  >
    <HeartBreakIcon
      className="h-[1lh] w-4 flex-none text-lipstick"
      weight="fill"
      aria-hidden="true"
    />
    <span>GitHub didn't answer this time — showing your saved snapshot.</span>
  </p>
);

const SignOut = () => {
  const [result, logout] = useAtom(logoutAtom);
  return (
    <button
      type="button"
      className="min-h-11 cursor-pointer px-1 text-[0.95rem] font-semibold text-wine not-disabled:hover:underline not-disabled:hover:underline-offset-[0.2em] disabled:cursor-default disabled:opacity-50"
      disabled={result.waiting}
      onClick={() => logout()}
    >
      Sign out
    </button>
  );
};

/** The projects pages' frame: the slim bar, its one action at right, and the page's column. */
export const ProjectsLayout = ({
  action,
  children,
}: {
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) => (
  <div className="min-h-[100dvh] bg-page">
    <header className="flex items-center gap-[clamp(0.75rem,2vw,1.5rem)] bg-white/55 px-[clamp(1rem,3vw,2.5rem)] py-[0.85rem] shadow-[0_1px_0_rgb(164_9_44/0.08)]">
      <a
        href={siteUrl('/')}
        className="mr-auto grid rounded-[0.6rem] text-lipstick"
        aria-label="CodeTinder home"
      >
        <CodeHeart className="size-10 max-sm:size-8" />
      </a>
      <SignOut />
      {action}
    </header>
    <main className="mx-auto w-[min(44rem,100%_-_2rem)] pt-[clamp(2rem,6vw,4rem)] pb-[calc(clamp(2rem,6vw,4rem)_+_env(safe-area-inset-bottom))]">
      {children}
    </main>
  </div>
);
