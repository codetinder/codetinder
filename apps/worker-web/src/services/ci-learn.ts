// Learning a round's swipes, as the run a Done started asks for it: the run works out the change, and
// this decides what of it may land, and puts it on GitHub as `codetinder[bot]`.
import type { AskId, RoundId } from '@codetinder/api';
import {
  BadRequestError,
  type CiLearnProposePayload,
  type CiLearnProposeSuccess,
  type CiLearnReportPayloadSchema,
  type CiLearnStartSuccess,
  ConflictError,
  ForbiddenError,
  type GitHubDelivery,
  NotFoundError,
  type OidcRun,
  type UpstreamError,
} from '@codetinder/api/github';
import {
  CODETINDER_BRANCH_PREFIX,
  CODETINDER_COMMENT_MARKER_PREFIX,
  githubCompletedRoundNote,
  githubProposalDescription,
  githubProposalTitle,
  isRewritable,
  PR_COMMENT_MARKER,
  PRINCIPLES_PATH,
  parsePrinciplesDoc,
  roundNoteTone,
  WRITTEN_RULES_FILES,
} from '@codetinder/core';
import { GitHubClient, type RepoAccess } from '@codetinder/github';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import { OriginConfig, roundUrl } from '../platform/config';
import { proposalTarget } from './proposal-target';
import { Repositories } from './repositories';
import { RoundStore } from './round-store';
import { asAppCall } from './upstream';

const MAX_REPORT_MESSAGE = 500;

const WRITTEN_RULES: ReadonlySet<string> = new Set(WRITTEN_RULES_FILES);

/**
 * The files the proposal commits, whole, or what is wrong with it. The run's own checks don't count
 * here: an agent worked in it, so each path is judged again, against the files GitHub says the pull
 * request changes.
 */
const proposedFiles = (
  { principlesDoc, writtenRuleFiles, rewrite, rewrittenFiles }: CiLearnProposePayload,
  changedFiles: ReadonlySet<string>,
): Result.Result<readonly { readonly path: string; readonly content: string }[], string> => {
  if (Result.isFailure(parsePrinciplesDoc(principlesDoc))) {
    return Result.fail("principlesDoc isn't a principles doc CodeTinder can read back");
  }
  const strayRule = writtenRuleFiles.find(({ path }) => !WRITTEN_RULES.has(path));
  if (strayRule !== undefined) {
    return Result.fail(`${strayRule.path} isn't one of the written-rules files`);
  }
  const strayRewrite = rewrittenFiles.find(({ path }) => !isRewritable(path, changedFiles));
  if (strayRewrite !== undefined) {
    return Result.fail(
      `${strayRewrite.path} may not be rewritten: it isn't code this pull request changes`,
    );
  }
  // The last of one path wins: a rule the swipes changed over a rewrite of the same file.
  return Result.succeed(
    new Map(
      [
        ...(rewrite._tag === 'Applied' ? rewrittenFiles : []),
        ...writtenRuleFiles,
        { path: PRINCIPLES_PATH, content: principlesDoc },
      ].map(({ path, content }) => [path, content]),
    )
      .entries()
      .map(([path, content]) => ({ path, content }))
      .toArray(),
  );
};

const deliveryUrl = (delivery: GitHubDelivery, { fullName }: OidcRun) =>
  delivery._tag === 'PullRequest'
    ? delivery.url
    : `https://github.com/${fullName}/commit/${delivery.sha}`;

export class CiLearn extends Context.Service<
  CiLearn,
  {
    /**
     * What the run learns from: the swipes the ask froze, and the pull request as it is now. A run
     * GitHub runs again, after it failed or went quiet, starts the same ask again.
     */
    readonly start: (
      run: OidcRun,
      ask: { readonly roundId: RoundId; readonly askId: AskId },
    ) => Effect.Effect<
      CiLearnStartSuccess,
      ConflictError | ForbiddenError | NotFoundError | UpstreamError
    >;
    /**
     * Puts the change on the pull request's branch, or in a pull request into it, and says so. Sent
     * again, it answers with what it did, or finishes it.
     */
    readonly propose: (
      run: OidcRun,
      payload: CiLearnProposePayload,
    ) => Effect.Effect<
      CiLearnProposeSuccess,
      BadRequestError | ConflictError | ForbiddenError | NotFoundError | UpstreamError
    >;
    /** Records how the run ended. A run of an ask since replaced, or already ended, changes nothing. */
    readonly report: (
      run: OidcRun,
      payload: typeof CiLearnReportPayloadSchema.Type,
    ) => Effect.Effect<void, ForbiddenError | NotFoundError>;
  }
>()('@codetinder/worker-web/services/CiLearn') {
  static readonly layer = Layer.effect(
    CiLearn,
    Effect.gen(function* () {
      const github = yield* GitHubClient;
      const repositories = yield* Repositories;
      const store = yield* RoundStore;
      const origin = yield* OriginConfig;

      const findOwnRound = Effect.fnUntraced(function* (
        { projectId, fullName }: OidcRun,
        roundId: RoundId,
      ) {
        const stored = yield* store.getRound(roundId);
        if (Option.isNone(stored) || stored.value.projectId !== projectId) {
          return yield* new NotFoundError({ message: `${fullName} has no round ${roundId}.` });
        }
        return stored.value;
      });

      const replaced = new ConflictError({
        message: 'A newer Done replaced this ask, so another run learns the round.',
      });

      const findPrAndTarget = Effect.fnUntraced(function* (access: RepoAccess, prNumber: number) {
        const pullRequest = yield* asAppCall(github.getPullRequest({ ...access, prNumber }));
        const target = Option.flatMap(pullRequest, proposalTarget);
        if (Option.isNone(pullRequest) || Option.isNone(target)) {
          return yield* new ConflictError({
            reason: 'PullRequestClosed',
            message: `Pull request #${prNumber} was closed without merging.`,
          });
        }
        if (pullRequest.value.isFromFork) {
          return yield* new ConflictError({ message: `Pull request #${prNumber} is from a fork.` });
        }
        return { pullRequest: pullRequest.value, target: target.value };
      });

      const finishAsk = (
        run: OidcRun,
        { roundId, askId }: { readonly roundId: RoundId; readonly askId: AskId },
        { delivery }: CiLearnProposeSuccess,
      ) =>
        store.updateLearnAsk({
          roundId,
          askId,
          change: ask =>
            ask.ended?._tag === 'Finished'
              ? undefined
              : { ...ask, ended: { _tag: 'Finished', deliveryUrl: deliveryUrl(delivery, run) } },
        });

      const requireLearnDispatch = Effect.fnUntraced(function* (
        run: OidcRun,
        expectedRunId?: string,
      ) {
        if (run.eventName !== 'workflow_dispatch') {
          return yield* new ForbiddenError({
            message: 'Learn endpoints only accept workflow_dispatch runs.',
          });
        }
        if (expectedRunId !== undefined && expectedRunId !== run.workflowRunId) {
          return yield* new ForbiddenError({
            message: `This learn ask belongs to workflow run ${expectedRunId}, not ${run.workflowRunId}.`,
          });
        }
      });

      return CiLearn.of({
        start: Effect.fn('CiLearn.start')(function* (run, { roundId, askId }) {
          yield* requireLearnDispatch(run);
          const stored = yield* findOwnRound(run, roundId);
          if (stored.learnAsk?.id !== askId) return yield* replaced;
          yield* requireLearnDispatch(run, stored.learnAsk.workflowRunId);
          if (stored.learnAsk.ended?._tag === 'Finished') {
            return yield* new ConflictError({ message: 'These swipes are already learned.' });
          }
          const access = yield* repositories.accessForRun(run);
          const { prNumber } = stored;
          const { pullRequest, target } = yield* findPrAndTarget(access, prNumber);
          const changedFiles = yield* asAppCall(
            github.listPullRequestFiles({ ...access, prNumber }),
          );
          const started = yield* store.updateLearnAsk({
            roundId,
            askId,
            change: ({ ended: _ended, ...ask }, nowMs) => ({
              ...ask,
              headSha: target.sha,
              startedAt: nowMs,
              workflowRunId: run.workflowRunId,
              workflowRunUrl: `https://github.com/${run.fullName}/actions/runs/${run.workflowRunId}`,
            }),
          });
          if (Option.isNone(started)) return yield* replaced;
          return {
            round: stored.round,
            prNumber,
            baseBranch: pullRequest.baseBranch,
            headBranch: target.branch,
            headSha: target.sha,
            // A merge gives the round's code a new commit, which is not a change since the round.
            roundHeadSha: pullRequest.headSha === stored.headSha ? target.sha : stored.headSha,
            ...(pullRequest.merged === undefined ? {} : { baseSha: pullRequest.merged.baseSha }),
            changedFiles,
            swipes: started.value.swipes.map(({ updatedAt, ...developer }) => ({
              ...developer,
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(updatedAt)),
            })),
            evidence: yield* store.getEvidence(stored),
          };
        }),

        propose: Effect.fn('CiLearn.propose')(function* (run, payload) {
          yield* requireLearnDispatch(run);
          const { roundId, askId, tone, rewrite } = payload;
          const key = { roundId, askId, kind: 'learn' } as const;
          const { learnAsk, prNumber } = yield* findOwnRound(run, roundId);
          if (learnAsk?.id === askId) {
            yield* requireLearnDispatch(run, learnAsk.workflowRunId);
          }
          const published = yield* store.findPublication(key);
          if (Option.isSome(published)) {
            yield* finishAsk(run, payload, published.value);
            return published.value;
          }
          if (learnAsk?.id !== askId) return yield* replaced;
          if (learnAsk.ended !== undefined) {
            return yield* new ConflictError({ message: 'This ask has already ended.' });
          }
          if (learnAsk.headSha !== payload.headSha) {
            return yield* new ConflictError({
              message: `The run started from ${learnAsk.headSha}, not ${payload.headSha}.`,
            });
          }

          const access = yield* repositories.accessForRun(run);
          const { pullRequest, target } = yield* findPrAndTarget(access, prNumber);
          const isMerged = pullRequest.merged !== undefined;
          // The run's files are whole, so on the merge they could undo what others changed in them.
          if (isMerged && learnAsk.headSha !== target.sha) {
            return yield* new ConflictError({
              reason: 'PullRequestMerged',
              message: `Pull request #${prNumber} was merged during this run.`,
            });
          }
          const changedFiles = yield* asAppCall(
            github.listPullRequestFiles({ ...access, prNumber }),
          );
          const files = proposedFiles(payload, new Set(changedFiles));
          if (Result.isFailure(files)) {
            return yield* new BadRequestError({ message: `${files.failure}.` });
          }
          // Re-check the ask hasn't been replaced while reading PR files from GitHub.
          const latest = yield* findOwnRound(run, roundId);
          if (latest.learnAsk?.id !== askId) return yield* replaced;
          if (latest.learnAsk.ended !== undefined) {
            return yield* new ConflictError({ message: 'This ask has already ended.' });
          }
          const reservation = yield* store.reservePublication(key);
          if (reservation._tag === 'Published') {
            yield* finishAsk(run, payload, reservation.result);
            return reservation.result;
          }
          if (reservation._tag === 'InProgress') {
            return yield* new ConflictError({
              message: 'Another request is already publishing this learn proposal.',
            });
          }
          const { leaseMs } = reservation;

          const title = githubProposalTitle(prNumber);
          const change = {
            ...access,
            parentSha: learnAsk.headSha,
            message: title,
            files: files.success,
          };
          const asPullRequest = github
            .createBranchAndCommitAndPr({
              ...change,
              // One branch a round, so a retry, or a later ask, updates the proposal it left.
              branch: `${CODETINDER_BRANCH_PREFIX}learn-${roundId}`,
              base: target.branch,
              title,
              body: githubProposalDescription({
                prNumber,
                roundUrl: roundUrl(origin, roundId),
                summary:
                  rewrite._tag === 'Applied' ? rewrite.summary : 'Updates the principles doc.',
                targetBranch: target.branch,
              }),
            })
            .pipe(
              Effect.map(
                ({ number, url }): GitHubDelivery => ({ _tag: 'PullRequest', number, url }),
              ),
            );
          const delivered =
            // `push` is leave to commit to the pull request's branch, never to the one it went into.
            payload.proposalMode === 'push' && !isMerged
              ? github.pushCommit({ ...change, branch: target.branch }).pipe(
                  Effect.map(({ sha }): GitHubDelivery => ({ _tag: 'Pushed', sha })),
                  Effect.catchTag('BranchMovedError', () => asPullRequest),
                )
              : asPullRequest;
          const delivery = yield* delivered.pipe(
            asAppCall,
            Effect.catchTag(
              'NotRegularFileError',
              ({ path }) =>
                new BadRequestError({
                  message: `${path} is a symlink or a directory, not a file.`,
                }),
            ),
            Effect.onError(() => store.releasePublication({ ...key, leaseMs })),
          );

          // The proposal is there either way: a comment that fails must not fail the run.
          // Never overwrite a newer round's active sticky comment with an older round's result.
          const isSuperseded = yield* store.hasNewerRound(latest);
          if (isSuperseded) {
            yield* Effect.logInfo('newer round exists; skipped comment update').pipe(
              Effect.annotateLogs({ roundId, prNumber }),
            );
          }
          const comment = isSuperseded
            ? Option.none()
            : yield* github
                .upsertMarkedComment({
                  ...access,
                  prNumber,
                  marker: PR_COMMENT_MARKER,
                  fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
                  body: githubCompletedRoundNote({
                    tone,
                    round: latest.round,
                    url: roundUrl(origin, roundId),
                    swipes: latest.learnAsk.swipes,
                    delivery,
                    targetBranch: target.branch,
                    principles: payload.principles,
                    skipped: payload.skipped,
                    writtenRules: payload.writtenRuleUpdates,
                    rewrite,
                  }),
                })
                .pipe(asAppCall, Effect.option);
          const publication = {
            delivery,
            ...(Option.isSome(comment) && { commentUrl: comment.value.url }),
          };
          yield* store.completePublication({ ...key, leaseMs, result: publication });
          yield* finishAsk(run, payload, publication);
          return publication;
        }),

        report: Effect.fn('CiLearn.report')(function* (run, { roundId, askId, outcome, message }) {
          yield* requireLearnDispatch(run);
          const stored = yield* findOwnRound(run, roundId);
          if (stored.learnAsk?.id === askId) {
            yield* requireLearnDispatch(run, stored.learnAsk.workflowRunId);
          }
          const updated = yield* store.updateLearnAsk({
            roundId,
            askId,
            change: ask => {
              if (ask.ended !== undefined) return undefined;
              if (outcome === 'Finished') return { ...ask, ended: { _tag: 'Finished' } };
              return {
                ...ask,
                ended: {
                  _tag: 'Failed',
                  ...(message === undefined
                    ? {}
                    : { message: message.slice(0, MAX_REPORT_MESSAGE) }),
                },
              };
            },
          });
          if (
            outcome === 'Finished' &&
            stored.learnAsk?.ended === undefined &&
            Option.isSome(updated) &&
            updated.value.ended?._tag === 'Finished' &&
            updated.value.ended.deliveryUrl === undefined
          ) {
            yield* Effect.gen(function* () {
              if (yield* store.hasNewerRound(stored)) {
                yield* Effect.logInfo('newer round exists; skipped comment update').pipe(
                  Effect.annotateLogs({ roundId: stored.id, prNumber: stored.prNumber }),
                );
                return;
              }
              const access = yield* repositories.accessForRun(run);
              const existing = yield* asAppCall(
                github.findMarkedComment({
                  ...access,
                  prNumber: stored.prNumber,
                  marker: PR_COMMENT_MARKER,
                  fallbackPrefix: CODETINDER_COMMENT_MARKER_PREFIX,
                }),
              );
              if (Option.isNone(existing)) {
                yield* Effect.logInfo('original round comment not found; skipped update').pipe(
                  Effect.annotateLogs({ roundId: stored.id, prNumber: stored.prNumber }),
                );
                return;
              }
              yield* asAppCall(
                github.updateIssueComment({
                  ...access,
                  commentId: existing.value.id,
                  body: githubCompletedRoundNote({
                    tone: roundNoteTone(existing.value.body),
                    round: stored.round,
                    url: roundUrl(origin, stored.id),
                    swipes: updated.value.swipes,
                  }),
                }),
              );
            }).pipe(Effect.ignoreCause({ log: true, message: 'failed to update round comment' }));
          }
        }),
      });
    }),
  );
}
