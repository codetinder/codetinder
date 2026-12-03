import type { ReactNode } from 'react';

/**
 * The round page's frame: its bar, then the deck, which owns the room: up to ~90 columns of code, as
 * tall as the screen leaves it. Past its cap the deck and its controls stay together, centred, the
 * spare room above and below. A card's first code line ends short of its corner info button, so the
 * button never covers code.
 */
export const RoundFrame = ({
  bar,
  aboveDeck,
  deck,
  children,
}: {
  readonly bar: ReactNode;
  /** Its row is always there, so the deck doesn't jump as what is in it comes and goes. */
  readonly aboveDeck?: ReactNode;
  readonly deck: ReactNode;
  /** The deck's controls, and what the page has to say under them. */
  readonly children: ReactNode;
}) => (
  <div className="grid min-h-dvh grid-rows-[auto_1fr] bg-page">
    {bar}
    <main className="flex flex-col items-center justify-center gap-[clamp(1.25rem,3dvh,2rem)] px-[clamp(1rem,3vw,2.5rem)] pt-[clamp(0.75rem,2dvh,1.5rem)] pb-[calc(clamp(1.25rem,3dvh,2.5rem)_+_env(safe-area-inset-bottom))]">
      <div className="grid min-h-[20.5rem] max-h-[42.5rem] w-[min(58rem,100%)] flex-1 grid-rows-[auto_minmax(0,1fr)] gap-2 text-[clamp(1rem,0.75rem_+_0.75vw,1.1rem)] [&_code>:first-child]:pr-12">
        <div className="flex h-8 items-center">{aboveDeck}</div>
        {deck}
      </div>
      {children}
    </main>
  </div>
);

/** What the page has to say under the deck: a white strip of Wine text, with what to do about it. */
export const roundNoticeClass =
  'flex max-w-[46rem] flex-wrap items-center justify-center gap-x-3 gap-y-2 rounded-[12px] bg-card px-[1.1rem] py-[0.6rem] text-center font-semibold text-wine shadow-card';

/** A notice's action, on its button or link. */
export const roundNoticeActionClass =
  'inline-flex cursor-pointer items-center gap-[0.3em] bg-transparent p-0 font-bold text-lipstick underline underline-offset-[0.2em] [&_svg]:flex-none';
