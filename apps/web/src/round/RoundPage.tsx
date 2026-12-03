import { type BrowserRoundDetail, BrowserRoundDetailSchema } from '@codetinder/api/github';
import { useAtomValue } from '@effect/atom-react';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Schema from 'effect/Schema';
import { Failure } from '../Failure';
import { PageNotice } from '../PageNotice';
import { SignInNotice } from '../SignInNotice';
import { roundAtom } from '../state/rounds';
import { ReadOnlyRoundScreen } from './ReadOnlyRoundScreen';
import { RoundScreen } from './RoundScreen';

const isRoundId = Schema.is(BrowserRoundDetailSchema.fields.id);

const NoRound = () => (
  <PageNotice title="No round here">
    Nothing matches this link. Check it against codetinder[bot]'s comment on the pull request.
  </PageNotice>
);

const RoundRead = ({ id }: Pick<BrowserRoundDetail, 'id'>) =>
  AsyncResult.builder(useAtomValue(roundAtom(id)))
    .onInitial(() => <PageNotice title="Fetching your round…" isWaiting />)
    .onErrorTag('UnauthorizedError', () => (
      <SignInNotice title="Sign in to swipe">
        Sign in with GitHub so CodeTinder can check your access to this round's repo. You'll land
        right back here.
      </SignInNotice>
    ))
    .onErrorTag('ForbiddenError', () => (
      <PageNotice title="Not your round to swipe">
        It belongs to a repo your GitHub account can't read. Ask a repo admin for access, then come
        back.
      </PageNotice>
    ))
    .onErrorTag('NotFoundError', () => <NoRound />)
    .onSuccess(details =>
      details.canSwipe ? (
        <RoundScreen details={details} />
      ) : (
        <ReadOnlyRoundScreen details={details} />
      ),
    )
    .onFailure(cause => (
      <Failure cause={cause}>
        <PageNotice
          title="Couldn't load the round"
          action={{ label: 'Try again', onClick: () => window.location.reload() }}
        >
          CodeTinder or GitHub didn't answer this time. Your swipes so far are safe.
        </PageNotice>
      </Failure>
    ))
    .render();

/** A round: for whoever can push to its repo, to swipe; for whoever can only read it, to browse. */
export const RoundPage = ({ id }: { readonly id: string }) =>
  isRoundId(id) ? <RoundRead id={id} /> : <NoRound />;
