import { type RepoDetailSuccess, RepoSegmentSchema } from '@codetinder/api/github';
import { useAtomRefresh, useAtomValue } from '@effect/atom-react';
import { Navigate, useNavigate } from '@tanstack/react-router';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Schema from 'effect/Schema';
import { Failure } from '../Failure';
import { PageNotice } from '../PageNotice';
import { SignInNotice } from '../SignInNotice';
import { cachedRepoAtom, type RepoName } from '../state/repos';
import { ProjectScreen } from './ProjectScreen';
import type { SyncProps } from './ProjectsLayout';

const isRepoSegment = Schema.is(RepoSegmentSchema);

/** A repo the visitor can't read, or CodeTinder can't see. */
const NoMatch = ({ owner, repo }: RepoName) => {
  const navigate = useNavigate();
  return (
    <PageNotice
      title="Not your match to open"
      action={{ label: 'Back to your matches', onClick: () => navigate({ to: '/projects' }) }}
    >
      Your GitHub account can't read {owner}/{repo}, or CodeTinder isn't set up on it yet.
    </PageNotice>
  );
};

/** A match; one CodeTinder isn't in (its setup PR just closed by Remove, say) is back on the list. */
const LoadedProject = ({ detail, ...sync }: { readonly detail: RepoDetailSuccess } & SyncProps) => {
  if (detail.repo.setupState === 'NotAdded') return <Navigate to="/projects" replace />;
  return <ProjectScreen detail={detail} {...sync} />;
};

const ProjectRead = ({ owner, repo }: RepoName) => {
  const atom = cachedRepoAtom({ owner, repo });
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  // Read again and unanswered, the last answer stays up, with whatever dialog is open over it.
  const latest = Option.getOrUndefined(AsyncResult.value(result));
  return AsyncResult.builder(result)
    .onInitial(() => <PageNotice title="Fetching your match…" isWaiting />)
    .onErrorTag('UnauthorizedError', () => (
      <SignInNotice title="Sign in to see your match">
        Sign in with GitHub so CodeTinder can check your access to this repo. You'll land right back
        here.
      </SignInNotice>
    ))
    .onErrorTag(['ForbiddenError', 'NotFoundError'], () => <NoMatch owner={owner} repo={repo} />)
    .onSuccess(detail => (
      <LoadedProject detail={detail} isRefreshing={result.waiting} onRefresh={refresh} />
    ))
    .onFailure(cause =>
      latest === undefined ? (
        <Failure cause={cause}>
          <PageNotice
            title="Couldn't load this repo"
            action={{ label: 'Try again', onClick: () => window.location.reload() }}
          >
            GitHub didn't answer this time. Nothing changed in the repo.
          </PageNotice>
        </Failure>
      ) : (
        <LoadedProject
          detail={latest}
          isRefreshing={result.waiting}
          hasRefreshError={!result.waiting}
          onRefresh={refresh}
        />
      ),
    )
    .render();
};

/** One of the visitor's matches. */
export const ProjectPage = ({ owner, repo }: RepoName) => {
  // A path GitHub couldn't have given a repo: there is nothing to ask about.
  if (!isRepoSegment(owner) || !isRepoSegment(repo)) return <NoMatch owner={owner} repo={repo} />;
  return <ProjectRead owner={owner} repo={repo} />;
};
