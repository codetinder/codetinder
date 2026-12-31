// Making a round, as a run of CodeTinder's workflow asks for it. The run is trusted for what its OIDC
// token says and nothing else: the pull request and the comment are read from GitHub.
import type { RoundId } from '@codetinder/api';
import type {
  CiClaimPayload,
  CiClaimSuccess,
  CiCreateRoundPayload,
  CiCreateRoundSuccess,
  CiSkipRoundPayloadSchema,
  ConflictError,
  ForbiddenError,
  OidcRun,
  PayloadTooLargeError,
  RateLimitedError,
  UpstreamError,
} from '@codetinder/api/github';
import {
  CODETINDER_BRANCH_PREFIX,
  CODETINDER_COMMENT_MARKER_PREFIX,
  githubRoundNote,
  githubSkippedNote,
  PR_COMMENT_MARKER,
  parseGitHubCommentCommand,
} from '@codetinder/core';
import { GitHubClient, type PullRequest, type RepoAccess } from '@codetinder/github';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { OriginConfig, roundUrl } from '../platform/config';
import { Repositories } from './repositories';
import { RoundStore } from './round-store';
import { asAppCall } from './upstream';

type SkipDecision = {
  readonly reason: string;
  readonly shouldComment: boolean;
  readonly canRetry: boolean;
};

const skip = (reason: string, { shouldComment = false, canRetry = true } = {}): SkipDecision => ({
  reason,
  shouldComment,
  canRetry,
});

/** Why a run makes no round for the pull request, or undefined when it may. */
const pullRequestSkip = (
  { isOpen, isFromFork, isDraft, headBranch }: PullRequest,
  { eventName }: OidcRun,
): SkipDecision | undefined => {
  if (!isOpen) return skip('the pull request is closed');
  if (headBranch.startsWith(CODETINDER_BRANCH_PREFIX)) {
    return skip("the pull request is CodeTinder's own");
  }
  if (isFromFork) {
    return skip("CodeTinder doesn't run on pull requests from forks", {
      shouldComment: eventName === 'issue_comment',
      canRetry: false,
    });
  }
  // Asking by comment runs on a draft too.
  if (isDraft && eventName === 'pull_request') return skip('the pull request is a draft');
  return undefined;
};

export class CiRounds extends Context.Service<
  CiRounds,
  {
    /** Decides whether the run makes a round, and of which commit. */
    readonly claim: (
      run: OidcRun,
      payload: CiClaimPayload,
    ) => Effect.Effect<CiClaimSuccess, ForbiddenError | UpstreamError>;
    /** Stores the round and tells the pull request. Sent again, it finds both done. */
    readonly create: (
      run: OidcRun,
      payload: CiCreateRoundPayload,
    ) => Effect.Effect<
      CiCreateRoundSuccess,
      ConflictError | ForbiddenError | PayloadTooLargeError | RateLimitedError | UpstreamError
    >;
    /** Tells the pull request why it gets no round, and gives the commit up. */
    readonly skip: (
      run: OidcRun,
      payload: typeof CiSkipRoundPayloadSchema.Type,
    ) => Effect.Effect<void, ForbiddenError | UpstreamError>;
  }
>()('@codetinder/worker-web/services/CiRounds') {
  static readonly layer = Layer.effect(
    CiRounds,
    Effect.gen(function* () {
      const github = yield* GitHubClient;
      const repositories = yield* Repositories;
      const store = yield* RoundStore;
      const origin = yield* OriginConfig;

      /** Why a comment doesn't start a round, or undefined when it does. */
      const commentSkip = Effect.fnUntraced(function* (
        access: RepoAccess,
        { prNumber, commentId }: { readonly prNumber: number; readonly commentId: number },
      ) {
        const comment = yield* asAppCall(github.getIssueComment({ ...access, commentId }));
        if (Option.isNone(comment)) return skip('the comment is gone');
        const { issueNumber, body, username } = comment.value;
        if (issueNumber !== prNumber) return skip('the comment is on another pull request');
        if (parseGitHubCommentCommand(body) === undefined) {
          return skip("the comment doesn't ask for a round");
        }
        const isAllowed =
          username !== undefined &&
          (yield* asAppCall(github.hasWritePermission({ ...access, username })));
        return isAllowed ? undefined : skip("the commenter can't push to this repository");
      });

      return CiRounds.of({
        claim: Effect.fn('CiRounds.claim')(function* (run, { prNumber, runId, commentId }) {
          if (prNumber === undefined) {
            return { _tag: 'Skip', reason: 'the run is for no pull request' };
          }
          const isComment = run.eventName === 'issue_comment';
          if (isComment && commentId === undefined) {
            return { _tag: 'Skip', reason: 'the run names no comment' };
          }

          const access = yield* repositories.accessForRun(run);
          const found = yield* asAppCall(github.getPullRequest({ ...access, prNumber }));
          if (Option.isNone(found)) {
            return { _tag: 'Skip', reason: `there is no pull request #${prNumber}` };
          }
          const pullRequest = found.value;
          // The commenter's right to ask first: nobody else's comment is answered.
          const skipped =
            (isComment && commentId !== undefined
              ? yield* commentSkip(access, { prNumber, commentId })
              : undefined) ?? pullRequestSkip(pullRequest, run);
          if (skipped !== undefined) {
            if (skipped.shouldComment) {
              yield* asAppCall(
                github.upsertMarkedComment({
                  ...access,
                  prNumber,
                  marker: PR_COMMENT_MARKER,
                  fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
                  body: githubSkippedNote({
                    tone: 'plain',
                    reason: skipped.reason,
                    canRetry: skipped.canRetry,
                  }),
                }),
              );
            }
            return { _tag: 'Skip', reason: skipped.reason };
          }

          const { headSha, headBranch, baseBranch } = pullRequest;
          const outcome = yield* store.claimCommit({
            projectId: run.projectId,
            prNumber,
            headSha,
            runId,
            workflowRunId: run.workflowRunId,
            askCommentId: isComment ? commentId : undefined,
          });
          if (outcome._tag === 'QuotaExceeded') {
            return {
              _tag: 'QuotaExceeded',
              message: `${run.fullName} has had all the rounds one repository gets in a day. They start again at midnight UTC.`,
            };
          }
          if (outcome._tag !== 'Claimed') return outcome;
          const { replacedRoundId } = outcome;
          const reaction =
            isComment && commentId !== undefined
              ? github.addIssueCommentReaction({ ...access, commentId, content: 'eyes' })
              : github.addIssueReaction({ ...access, prNumber, content: 'eyes' });
          yield* reaction.pipe(
            Effect.timeout('3 seconds'),
            Effect.ignoreCause({ log: 'Warn', message: 'failed to add eyes reaction' }),
          );
          return {
            _tag: 'Claimed',
            prNumber,
            headSha,
            baseBranch,
            headBranch,
            isFresh: replacedRoundId !== undefined,
            ...(replacedRoundId === undefined ? {} : { replacedRoundId }),
          };
        }),

        create: Effect.fn('CiRounds.create')(function* (
          run,
          { prNumber, headSha, runId, round, tone, eligibleCards, testCommand },
        ) {
          const { projectId, fullName: repoFullName } = run;
          const id: RoundId = yield* store.createRound({
            projectId,
            prNumber,
            headSha,
            runId,
            repoFullName,
            round,
          });
          const url = roundUrl(origin, id);
          const access = yield* repositories.accessForRun(run);
          // A retried or slower create must not replace a newer round's sticky comment.
          if (yield* store.hasNewerRound({ id, projectId, prNumber })) {
            const existing = yield* asAppCall(
              github.findMarkedComment({
                ...access,
                prNumber,
                marker: PR_COMMENT_MARKER,
                fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
              }),
            );
            if (Option.isSome(existing)) return { id, url, commentUrl: existing.value.url };
          }
          const comment = yield* asAppCall(
            github.upsertMarkedComment({
              ...access,
              prNumber,
              marker: PR_COMMENT_MARKER,
              fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
              body: githubRoundNote({
                tone,
                round,
                url,
                isFresh: yield* store.hasEarlierRound({ id, projectId, prNumber }),
                ...(eligibleCards !== undefined && { eligibleCards }),
                ...(testCommand !== undefined && { testCommand }),
              }),
            }),
          );
          return { id, url, commentUrl: comment.url };
        }),

        skip: Effect.fn('CiRounds.skip')(function* (
          run,
          { prNumber, headSha, runId, tone, reason, environment },
        ) {
          const commit = { projectId: run.projectId, prNumber, headSha };
          const claim = yield* store.findClaim(commit);
          // Only the run currently holding an open claim for this commit may post a skip comment.
          if (Option.isNone(claim) || claim.value.runId !== runId || claim.value.roundId !== null) {
            return;
          }
          const access = yield* repositories.accessForRun(run);
          yield* asAppCall(
            github.upsertMarkedComment({
              ...access,
              prNumber,
              marker: PR_COMMENT_MARKER,
              fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
              body: githubSkippedNote({
                tone,
                reason,
                ...(environment !== undefined && { environment }),
              }),
            }),
          );
          yield* store.endClaim({ ...commit, runId });
        }),
      });
    }),
  );
}
