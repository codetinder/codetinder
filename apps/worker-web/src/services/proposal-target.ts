import type { PullRequest } from '@codetinder/github';
import * as Option from 'effect/Option';

/**
 * The commit a learn proposal builds on and the branch it goes into: the pull request's own, or,
 * once that is merged, the branch it went into. None for one closed without merging.
 */
export const proposalTarget = ({
  isOpen,
  merged,
  headSha,
  headBranch,
  baseBranch,
}: PullRequest): Option.Option<{ readonly sha: string; readonly branch: string }> => {
  if (isOpen) return Option.some({ sha: headSha, branch: headBranch });
  if (merged === undefined) return Option.none();
  return Option.some({ sha: merged.commitSha, branch: baseBranch });
};
