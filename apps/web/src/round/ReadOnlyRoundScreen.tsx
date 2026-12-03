import type { BrowserRoundDetail } from '@codetinder/api/github';
import { SwipeDeck, type SwipeDeckHandle } from '@codetinder/ui/react';
import { ArrowLeftIcon, ArrowRightIcon } from '@phosphor-icons/react';
import { type ReactNode, useRef, useState } from 'react';
import { ChangeCard } from './ChangeCard';
import { RoundBar } from './RoundBar';
import { RoundFrame, roundNoticeClass } from './RoundFrame';
import { useArrowKeys } from './useArrowKeys';

const StepButton = ({
  isDisabled,
  onClick,
  children,
}: {
  readonly isDisabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) => (
  <button
    type="button"
    className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-pill border-2 border-petal bg-card px-6 py-2 text-[1.05rem] font-bold text-wine [transition:border-color_160ms_var(--ease-out),color_160ms_var(--ease-out)] not-disabled:hover:border-lipstick not-disabled:hover:text-lipstick disabled:cursor-default disabled:opacity-50"
    disabled={isDisabled}
    onClick={onClick}
  >
    {children}
  </button>
);

/**
 * A round for someone who can read its repo but not push to it: the cards to step through, by
 * button or ← / →, none to swipe, and why.
 */
export const ReadOnlyRoundScreen = ({ details }: { readonly details: BrowserRoundDetail }) => {
  const { cards } = details.round;
  const [index, setIndex] = useState(0);
  const deckRef = useRef<SwipeDeckHandle>(null);
  const isFirst = index === 0;
  const isLast = index === cards.length - 1;

  const showPrevious = () => {
    // It comes back from the left, the way a page turns back.
    if (isFirst || !deckRef.current?.bringBack('dislike')) return;
    setIndex(index - 1);
  };
  const showNext = () => {
    if (!isLast) setIndex(index + 1);
  };
  useArrowKeys(direction => (direction === 'left' ? showPrevious() : showNext()));

  return (
    <RoundFrame
      bar={
        <RoundBar
          details={details}
          cardNumber={index + 1}
          action={
            <span className="rounded-pill border border-petal bg-petal-wash px-4 py-[0.35rem] text-[0.95rem] font-semibold text-wine">
              Read-only
            </span>
          }
        />
      }
      deck={
        <SwipeDeck
          ref={deckRef}
          cards={cards.slice(index)}
          canSwipe={() => false}
          onSwipe={() => undefined}
          renderCard={(card, isTop) => <ChangeCard details={details} card={card} isTop={isTop} />}
        />
      }
    >
      <div className="flex justify-center gap-4">
        <StepButton isDisabled={isFirst} onClick={showPrevious}>
          <ArrowLeftIcon weight="bold" aria-hidden="true" />
          Previous
        </StepButton>
        <StepButton isDisabled={isLast} onClick={showNext}>
          Next
          <ArrowRightIcon weight="bold" aria-hidden="true" />
        </StepButton>
      </div>
      <p className="sr-only" aria-live="polite">
        Card {index + 1} of {cards.length}.
      </p>
      <p className={roundNoticeClass}>
        Read-only — you need push access to {details.repoFullName} to swipe and trigger learn.
        {details.isPrHeadMoved === true && ' New commits were pushed after this round.'}
      </p>
    </RoundFrame>
  );
};
