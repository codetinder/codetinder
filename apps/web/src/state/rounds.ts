import type { RoundId } from '@codetinder/api';
import type { Verdicts } from '@codetinder/core';
import { faultsAsDefects } from '@internal/effect-api';
import * as Effect from 'effect/Effect';
import * as Atom from 'effect/reactivity/Atom';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Schedule from 'effect/Schedule';
import { ApiClient } from './client';
import { REPOS } from './repos';

/** How often the round's page reads where learning stands while a run learns. */
const LEARN_POLL_INTERVAL = '4 seconds';

/** Reactivity key of where learning a round's swipes stands. */
const learnKey = (id: RoundId) => `learn:${id}`;

/** A round, with the verdicts the visitor has already given it. */
export const roundAtom = Atom.family((id: RoundId) =>
  ApiClient.query('rounds', 'getById', { params: { id } }),
);

/** Where learning the round's swipes, as they are now, stands. */
export const learnAtom = Atom.family((id: RoundId) =>
  ApiClient.query('rounds', 'getLearn', { params: { id }, reactivityKeys: [learnKey(id)] }),
);

/**
 * Reads where learning stands again and again, each time once the last read has answered: mounted
 * only while a run learns, or a read has failed.
 */
export const followLearnAtom = Atom.family((id: RoundId) =>
  Atom.make(
    Atom.refresh(learnAtom(id)).pipe(
      Effect.andThen(Atom.getResult(learnAtom(id), { suspendOnWaiting: true })),
      // A read that fails shows on the page, which keeps following.
      Effect.ignoreCause,
      Effect.schedule(Schedule.spaced(LEARN_POLL_INTERVAL)),
    ),
  ),
);

/**
 * Saves the visitor's verdicts on a round, all of them each time, replacing what was saved. A new
 * save interrupts one still running, so the last verdicts win.
 *
 * ponytail: an interrupted save the server already received can still land after the next one,
 * dropping the latest verdict until the next swipe, or Done, saves them all again. Rare and
 * self-healing, so saves are not queued.
 */
export const saveVerdictsAtom = Atom.family((id: RoundId) =>
  ApiClient.runtime.fn(
    (verdicts: Verdicts) =>
      ApiClient.use(client =>
        client.rounds.putSwipes({ params: { id }, payload: { verdicts } }),
      ).pipe(faultsAsDefects),
    { reactivityKeys: [learnKey(id)] },
  ),
);

/**
 * Done: sends the verdicts and starts the learn workflow. Whatever it answers, where learning stands
 * is read again before it ends, so the page never offers Done for swipes already being learned.
 */
export const doneAtom = Atom.family((id: RoundId) =>
  ApiClient.runtime.fn((verdicts: Verdicts, get) =>
    ApiClient.use(client => client.rounds.done({ params: { id }, payload: { verdicts } })).pipe(
      faultsAsDefects,
      // What stands in its way is read off the repo, which may have changed since the last refusal.
      Effect.tapErrorTag(['ConflictError', 'UpstreamError'], () => Reactivity.invalidate([REPOS])),
      Effect.ensuring(
        Reactivity.invalidate([learnKey(id)]).pipe(
          Effect.andThen(get.result(learnAtom(id), { suspendOnWaiting: true })),
          Effect.ignoreCause,
        ),
      ),
    ),
  ),
);
