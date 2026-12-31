import { useAtomRefresh, useAtomValue } from '@effect/atom-react';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import { Failure } from '../Failure';
import { PageNotice } from '../PageNotice';
import { SignInNotice } from '../SignInNotice';
import { cachedReposAtom } from '../state/repos';
import { meAtom } from '../state/session';
import { ProjectsScreen } from './ProjectsScreen';

/** Your repos; signed out, a sign-in first, started at once when the visitor asked for it. */
export const ProjectsPage = ({ signIn }: { readonly signIn: boolean }) => {
  const meResult = useAtomValue(meAtom);
  const result = useAtomValue(cachedReposAtom);
  const refresh = useAtomRefresh(cachedReposAtom);
  if (signIn && !AsyncResult.isSuccess(meResult) && result.waiting) {
    return <PageNotice title="Loading repos…" isWaiting />;
  }
  // Read again and unanswered, the last answer stays up, with whatever dialog is open over it.
  const latest = Option.getOrUndefined(AsyncResult.value(result));
  return AsyncResult.builder(result)
    .onInitial(() => <PageNotice title="Loading repos…" isWaiting />)
    .onErrorTag('UnauthorizedError', () => (
      <SignInNotice title="Sign in to CodeTinder" isStarting={signIn}>
        View your connected repos or add a new one. You'll return right here.
      </SignInNotice>
    ))
    .onSuccess(repos => (
      <ProjectsScreen {...repos} isRefreshing={result.waiting} onRefresh={refresh} />
    ))
    .onFailure(cause =>
      latest === undefined ? (
        <Failure cause={cause}>
          <PageNotice
            title="Couldn't load your repos"
            action={{ label: 'Try again', onClick: () => window.location.reload() }}
          >
            GitHub didn't respond.
          </PageNotice>
        </Failure>
      ) : (
        <ProjectsScreen
          {...latest}
          isRefreshing={result.waiting}
          hasRefreshError={!result.waiting}
          onRefresh={refresh}
        />
      ),
    )
    .render();
};
