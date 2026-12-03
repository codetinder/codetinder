import { pillVariants } from '@codetinder/ui';
import heartMatch from '@codetinder/ui/plates/heart-match.webp';
import { FlyingHearts, type FlyingHeartsHandle } from '@codetinder/ui/react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { type ReactNode, useEffect, useRef } from 'react';
import { CommandStrip } from '../components/ui/CommandStrip';

/** How long the candy heart takes to spring in before the hearts burst out of it. */
const BURST_DELAY_MS = 240;

const Step = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <li className="grid gap-2 [counter-increment:step] before:row-span-full before:grid before:size-7 before:place-items-center before:rounded-full before:bg-lipstick before:font-display before:text-[1rem] before:font-bold before:text-white before:content-[counter(step)] grid-cols-[auto_minmax(0,1fr)] gap-x-3 [&>*]:col-start-2">
    <h3 className="text-[1.05rem] leading-7 font-bold text-ink">{title}</h3>
    {children}
  </li>
);

const stepTextClass = 'text-[0.95rem] leading-normal text-pretty text-ink-soft';

/** A repo just added: the "it's a match!" candy springs in, hearts burst out, then the two steps left. */
export const MatchMoment = ({
  repoName,
  setupPrUrl,
  onDone,
}: {
  readonly repoName: string;
  readonly setupPrUrl: string;
  readonly onDone: () => void;
}) => {
  const plateRef = useRef<HTMLImageElement>(null);
  const heartsRef = useRef<FlyingHeartsHandle>(null);
  const reviewRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    // The button that had focus just left; the way on takes it, without scrolling past the candy.
    reviewRef.current?.focus({ preventScroll: true });
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const plate = plateRef.current;
      if (plate) void heartsRef.current?.fly(plate.getBoundingClientRect(), [], controller.signal);
    }, BURST_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, []);

  return (
    <div className="relative flex min-h-0 flex-col text-center">
      <FlyingHearts ref={heartsRef} />
      {/* The steps scroll on a short screen; the ways on stay under them. */}
      <div className="-mt-8 grid min-h-0 justify-items-center gap-4 overflow-auto overscroll-contain px-[clamp(1.25rem,4vw,2.5rem)] pb-4">
        <h2>
          <img
            ref={plateRef}
            className="h-auto w-[min(11rem,45vw)] animate-spring-in motion-reduce:animate-none"
            src={heartMatch}
            width={560}
            height={420}
            alt="It's a match!"
          />
        </h2>
        <p className="max-w-[36ch] text-[1.1rem] text-pretty text-ink-soft">
          {repoName} and CodeTinder are official. Two quick steps to start getting rounds:
        </p>
        <ol className="grid w-full gap-5 rounded-[16px] bg-card-sunk p-5 text-left [counter-reset:step] max-sm:p-4">
          <Step title="Merge the setup PR">
            <p className={stepTextClass}>
              Check the guessed install and test commands, then merge “Add CodeTinder 💘”.
            </p>
          </Step>
          <Step title="Add an agent secret">
            <p className={stepTextClass}>
              Run this locally to push your coding agent token straight to GitHub Secrets (it never
              touches codetinder.dev):
            </p>
            <CommandStrip command="npx codetinder auth" />
            <p className="text-[0.9rem] leading-normal text-pretty text-ink-faint">
              Works with Claude, Codex, Grok, or Antigravity (subscriptions or API keys) — or add
              secrets in Repo Settings.
            </p>
          </Step>
        </ol>
      </div>
      <div className="grid flex-none justify-items-center gap-1 border-t border-rule px-5 pt-4 pb-4">
        <a
          className={pillVariants({ size: 'md' })}
          href={setupPrUrl}
          target="_blank"
          rel="noreferrer"
          ref={reviewRef}
        >
          Review setup PR
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
        <button
          type="button"
          className="cursor-pointer rounded-pill px-4 py-[0.6rem] font-semibold text-wine hover:underline hover:underline-offset-[0.2em]"
          onClick={onDone}
        >
          Back to your matches
        </button>
      </div>
    </div>
  );
};
