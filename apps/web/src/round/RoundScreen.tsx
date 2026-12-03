import type { BrowserRoundDetail } from '@codetinder/api/github';
import type { Card, Verdicts } from '@codetinder/core';
import { RoundProgress, SwipeButtons, SwipeDeck, type SwipeDeckHandle } from '@codetinder/ui/react';
import { useAtom, useAtomMount, useAtomValue } from '@effect/atom-react';
import { ArrowUUpLeftIcon } from '@phosphor-icons/react';
import { useLocation } from '@tanstack/react-router';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { useRef, useState } from 'react';
import { doneAtom, followLearnAtom, learnAtom, saveVerdictsAtom } from '../state/rounds';
import { startSignIn } from '../state/session';
import { ChangeCard } from './ChangeCard';
import { DoneButton } from './DoneButton';
import { doneState } from './doneState';
import { DoneAlert, RoundAlert } from './RoundAlert';
import { RoundBar } from './RoundBar';
import { RoundEnd } from './RoundEnd';
import { RoundFrame, roundNoticeActionClass, roundNoticeClass } from './RoundFrame';
import { RoundSent } from './RoundSent';
import { useArrowKeys } from './useArrowKeys';

/** The deck: the round's cards still to swipe, then the one that ends the round. */
type DeckCard =
  | { readonly kind: 'change'; readonly id: string; readonly card: Card }
  | { readonly kind: 'end'; readonly id: 'end' };

const END_CARD: DeckCard = { kind: 'end', id: 'end' };

/** Follows a learn run for as long as it is on the page. */
const FollowLearn = ({ id }: Pick<BrowserRoundDetail, 'id'>) => {
  useAtomMount(followLearnAtom(id));
  return null;
};

/** The error the API declared for a call that failed; none when it died without one. */
const errorOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
  Option.getOrUndefined(AsyncResult.error(result));

/**
 * Swiping a round: the cards the developer hasn't judged yet, one at a time, by drag, buttons or
 * ← / →. Each verdict is saved as it is given; Done starts the learn workflow, and the page follows
 * its run.
 */
export const RoundScreen = ({ details }: { readonly details: BrowserRoundDetail }) => {
  const { id, round } = details;
  const [verdicts, setVerdicts] = useState(details.myVerdicts);
  // What a screen reader hears after a swipe: the card moved, and which one is up now.
  const [announcement, setAnnouncement] = useState('');
  const [saveResult, save] = useAtom(saveVerdictsAtom(id));
  const [doneResult, finish] = useAtom(doneAtom(id));
  const learnResult = useAtomValue(learnAtom(id));
  const deckRef = useRef<SwipeDeckHandle>(null);
  const pathname = useLocation({ select: location => location.pathname });

  // A read that failed shows no state, not the last one read: that may be a Learning… long over.
  const isLearnUnreadable = AsyncResult.isFailure(learnResult);
  const learn = isLearnUnreadable
    ? undefined
    : AsyncResult.getOrElse(learnResult, () => details.learn);

  const remaining = round.cards.filter(card => verdicts[card.id] === undefined);
  const swipedCount = round.cards.length - remaining.length;
  const likedCount = Object.values(verdicts).filter(verdict => verdict === 'like').length;
  const deck: DeckCard[] = [
    ...remaining.map(card => ({ kind: 'change' as const, id: card.id, card })),
    END_CARD,
  ];

  const record = (next: Verdicts) => {
    setVerdicts(next);
    save(next);
  };

  // Swipes take the cards in the round's order, so the last swiped is the last with a verdict.
  const lastSwiped = round.cards.findLast(card => verdicts[card.id] !== undefined);
  const undo = () => {
    if (lastSwiped === undefined) return;
    const verdict = verdicts[lastSwiped.id];
    if (verdict === undefined) return;
    if (!deckRef.current?.bringBack(verdict)) return;
    record(
      Object.fromEntries(Object.entries(verdicts).filter(([cardId]) => cardId !== lastSwiped.id)),
    );
    setAnnouncement(`Undone. Card ${swipedCount} of ${round.cards.length}.`);
  };

  // Done sends the verdicts it is given, so none may change until it has answered.
  const isSending = doneResult.waiting;
  const done = doneState({ isSending, learn, hasSwipes: swipedCount > 0 });
  const onDone = () => finish(verdicts);

  useArrowKeys(direction => void deckRef.current?.swipe(direction === 'left' ? 'dislike' : 'like'));

  const saveError = errorOf(saveResult);
  const doneError = errorOf(doneResult);
  const isSignedOut = [saveError, doneError, errorOf(learnResult)].some(
    error => error?._tag === 'UnauthorizedError',
  );
  // Signed out, every read is refused, so there is nothing to follow.
  const isFollowing = !isSignedOut && (isLearnUnreadable || learn?._tag === 'Learning');
  const follower = isFollowing && <FollowLearn id={id} />;

  if (AsyncResult.isSuccess(doneResult)) {
    return (
      <>
        {follower}
        <RoundSent
          details={details}
          swipedCount={swipedCount}
          learn={learn}
          startedRunUrl={doneResult.value.workflowRunUrl}
          done={done}
          onDone={onDone}
        />
      </>
    );
  }

  /** What went wrong last, most pressing first; nothing when nothing did. */
  const alert = (() => {
    if (isSignedOut) {
      return (
        <RoundAlert>
          GitHub signed you out, so that didn't save. Sign in and pick up here.
          <button
            type="button"
            className={roundNoticeActionClass}
            onClick={() => startSignIn(pathname)}
          >
            Sign in again
          </button>
        </RoundAlert>
      );
    }
    if (AsyncResult.isFailure(saveResult)) {
      return (
        <RoundAlert>
          That swipe didn't save. Swipe on, or try again.
          <button type="button" className={roundNoticeActionClass} onClick={() => save(verdicts)}>
            Try again
          </button>
        </RoundAlert>
      );
    }
    // Not a failure when Done was refused for swipes already learned, or being learned: it says so.
    const isAlreadyAsked = learn?._tag === 'Learning' || learn?._tag === 'Learned';
    if (AsyncResult.isFailure(doneResult) && !isAlreadyAsked) {
      return (
        <DoneAlert
          error={doneError}
          repoFullName={details.repoFullName}
          repoHtmlUrl={details.repoHtmlUrl}
        />
      );
    }
    if (isLearnUnreadable) {
      return (
        <RoundAlert>
          Couldn't check on the learn workflow; trying again. Done still works.
        </RoundAlert>
      );
    }
    return null;
  })();

  return (
    <RoundFrame
      bar={
        <RoundBar
          details={details}
          cardNumber={Math.min(swipedCount + 1, round.cards.length)}
          progress={
            <RoundProgress
              className="w-[clamp(8rem,18vw,16rem)] max-sm:w-auto max-sm:flex-1"
              swipedCount={swipedCount}
              total={round.cards.length}
            />
          }
          action={
            <DoneButton
              done={done}
              className="px-6 py-[0.7rem] text-[1.05rem] max-sm:px-[1.1rem] max-sm:py-[0.55rem] max-sm:text-[0.95rem]"
              onClick={onDone}
            />
          }
        />
      }
      aboveDeck={
        lastSwiped !== undefined && (
          <button
            type="button"
            className="-ml-2.5 inline-flex h-8 cursor-pointer items-center gap-[0.35rem] rounded-full px-2.5 text-[0.95rem] font-semibold text-wine/70 hover:bg-white/60 hover:text-wine disabled:cursor-default disabled:opacity-50"
            onClick={undo}
            disabled={isSending}
          >
            <ArrowUUpLeftIcon className="size-5" weight="bold" aria-hidden="true" />
            Undo last swipe
          </button>
        )
      }
      deck={
        <SwipeDeck
          ref={deckRef}
          cards={deck}
          canSwipe={item => item.kind === 'change' && !isSending}
          onSwipe={(item, verdict) => {
            if (item.kind !== 'change') return;
            record({ ...verdicts, [item.card.id]: verdict });
            const swiped = verdict === 'like' ? 'Liked.' : 'Noped.';
            // The last swipe's end card announces itself.
            setAnnouncement(
              remaining.length > 1
                ? `${swiped} Card ${swipedCount + 2} of ${round.cards.length}.`
                : swiped,
            );
          }}
          renderCard={(item, isTop) =>
            item.kind === 'end' ? (
              <RoundEnd
                likedCount={likedCount}
                total={round.cards.length}
                learn={learn}
                done={done}
                isSending={isSending}
                onDone={onDone}
                onSwipeAgain={() => record({})}
              />
            ) : (
              <ChangeCard details={details} card={item.card} isTop={isTop} />
            )
          }
        />
      }
    >
      <div className="text-[clamp(0.95rem,0.85rem_+_0.3vw,1.1rem)]">
        <SwipeButtons
          onSwipe={verdict => void deckRef.current?.swipe(verdict)}
          disabled={remaining.length === 0 || isSending}
          withKeys
        />
      </div>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      {alert ??
        (details.isPrHeadMoved === true && (
          <p className={roundNoticeClass}>
            New commits were pushed after this round. You can still swipe — learn updates your
            principles without rewriting the newer code.
          </p>
        ))}
      {follower}
    </RoundFrame>
  );
};
