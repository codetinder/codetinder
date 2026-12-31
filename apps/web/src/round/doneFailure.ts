import type { RepoSummary } from '@codetinder/api/github';
import { CODETINDER_WORKFLOW_PATH } from '@codetinder/core';
import type { ApiError } from '../state/client';

/** Why Done didn't start a learn run, and the one place to fix it, when there is one. */
export type DoneFailure = {
  readonly text: string;
  readonly link?: { readonly label: string; readonly href: string };
};

/** Reads a refused Done against its reason and where the repo stands now. */
export const doneFailure = ({
  error,
  repoFullName,
  repoHtmlUrl,
  repo,
  isAppGone,
  appInstallUrl,
}: {
  /** None when nothing the API declares came back: no answer, or not one it could read. */
  readonly error: ApiError | undefined;
  readonly repoFullName: string;
  readonly repoHtmlUrl: string;
  /** None when it couldn't be read. */
  readonly repo: RepoSummary | undefined;
  /** The GitHub App no longer reaches the repo, though the visitor does. */
  readonly isAppGone: boolean;
  readonly appInstallUrl: string | undefined;
}): DoneFailure => {
  if (error?._tag === 'ForbiddenError') {
    return {
      text: `You need push access to ${repoFullName} to run learn. Your swipes weren't sent.`,
    };
  }
  const conflictReason = error?._tag === 'ConflictError' ? error.reason : undefined;
  if (conflictReason === 'PullRequestClosed') {
    return {
      text: "This pull request was closed without merging, so learn can't run on it.",
    };
  }
  if (conflictReason === 'AppNotInstalled' || isAppGone) {
    return {
      text: `The CodeTinder GitHub App needs permission to run workflows on ${repoFullName}. Update its access on GitHub, then press Done again.`,
      ...(appInstallUrl !== undefined && {
        link: { label: 'Update GitHub App access', href: appInstallUrl },
      }),
    };
  }
  if (
    repo?.setupState === 'SetupOpen' &&
    (conflictReason === 'WorkflowMissing' || error?._tag === 'UpstreamError')
  ) {
    return {
      text: `Merge the setup PR first. The learn workflow isn't on ${repo.defaultBranch} yet. Your swipes are saved.`,
      ...(repo.setupPrUrl !== undefined && {
        link: { label: 'Review setup PR', href: repo.setupPrUrl },
      }),
    };
  }
  if (conflictReason === 'ActionsUnavailable') {
    return {
      text: `GitHub Actions is disabled or CodeTinder lacks permission to run workflows on ${repoFullName}.`,
      link: { label: 'Open Actions settings', href: `${repoHtmlUrl}/settings/actions` },
    };
  }
  if (conflictReason === 'WorkflowMissing') {
    return {
      text: `The learn workflow wasn't found on ${repoFullName}'s default branch. Make sure ${CODETINDER_WORKFLOW_PATH} is merged and enabled, then press Done again.`,
    };
  }
  if (error === undefined || error._tag === 'UpstreamError') {
    return {
      text: "Couldn't start the learn workflow on GitHub. Your swipes are saved. Press Done to try again.",
    };
  }
  return { text: error.message };
};
