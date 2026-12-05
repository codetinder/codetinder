// A round as a signed-in person swipes it, and their Done.
import type { RoundId } from '@codetinder/api';
import {
  BadRequestError,
  type BrowserRoundDetail,
  ConflictError,
  type ForbiddenError,
  type GitHubLearnState,
  NotFoundError,
  type SessionUser,
  type TriggerDoneSuccess,
  type UnauthorizedError,
  UpstreamError,
} from '@codetinder/api/github';
import { CODETINDER_WORKFLOW_PATH, type Verdicts } from '@codetinder/core';
import { GitHubClient } from '@codetinder/github';
import * as Cause from 'effect/Cause';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { learnState } from './learn-ask';
import { proposalTarget } from './proposal-target';
import { Repositories, requireWrite } from './repositories';
import { RoundStore } from './round-store';
import { asAppCall } from './upstream';

type RoundRequest = { readonly user: SessionUser; readonly roundId: RoundId };
type ReadError = NotFoundError | UnauthorizedError | UpstreamError;
type SwipeError = ReadError | ForbiddenError | BadRequestError;

export class BrowserRounds extends Context.Service<
  BrowserRounds,
  {
    /** For anyone who can read the repository; only those who can push to it may swipe. */
    readonly get: (request: RoundRequest) => Effect.Effect<BrowserRoundDetail, ReadError>;
    readonly getLearn: (request: RoundRequest) => Effect.Effect<GitHubLearnState, ReadError>;
    readonly saveSwipes: (
      request: RoundRequest & { readonly verdicts: Verdicts },
    ) => Effect.Effect<void, SwipeError>;
    /** Freezes the round's swipes and starts the run that learns them. */
    readonly done: (
      request: RoundRequest & {
        /** The user's last swipes, saved first, when the page sends them along. */
        readonly verdicts: Verdicts | undefined;
      },
    ) => Effect.Effect<TriggerDoneSuccess, SwipeError | ConflictError>;
  }
>()('@codetinder/worker-web/services/BrowserRounds') {
  static readonly layer = Layer.effect(
    BrowserRounds,
    Effect.gen(function* () {
      const github = yield* GitHubClient;
      const repositories = yield* Repositories;
      const store = yield* RoundStore;

      /** The round and its repository. Someone who can't read it can't tell that it exists. */
      const findReadable = Effect.fnUntraced(function* ({ user, roundId }: RoundRequest) {
        const notFound = new NotFoundError({
          message: `There is no round ${roundId} that you can see.`,
        });
        const stored = yield* store.getRound(roundId);
        if (Option.isNone(stored)) return yield* notFound;
        const { projectId } = stored.value;
        const repo = yield* repositories.findByIdForUser({ user, projectId });
        if (Option.isNone(repo)) return yield* notFound;
        return { stored: stored.value, repo: repo.value };
      });

      const findSwipeable = Effect.fnUntraced(function* (request: RoundRequest) {
        const found = yield* findReadable(request);
        yield* requireWrite(found.repo);
        return found;
      });

      const listRoundSwipes = (roundId: RoundId) =>
        store.listSwipes([roundId]).pipe(Effect.map(swipes => swipes.get(roundId) ?? []));

      const save = Effect.fnUntraced(function* ({
        user: { userId, username },
        roundId,
        verdicts,
        cards,
      }: RoundRequest & {
        readonly verdicts: Verdicts;
        readonly cards: readonly { readonly id: string }[];
      }) {
        const cardIds = new Set(cards.map(({ id }) => id));
        const unknown = Object.keys(verdicts).find(cardId => !cardIds.has(cardId));
        if (unknown !== undefined) {
          return yield* new BadRequestError({ message: `The round has no card "${unknown}".` });
        }
        yield* store.putSwipes({ roundId, userId, username, verdicts });
      });

      return BrowserRounds.of({
        get: Effect.fn('BrowserRounds.get')(function* (request) {
          const { stored, repo } = yield* findReadable(request);
          const [swipes, currentPr] = yield* Effect.all(
            [
              listRoundSwipes(stored.id),
              github
                .getPullRequest({
                  token: request.user.accessToken,
                  owner: repo.owner,
                  repo: repo.name,
                  prNumber: stored.prNumber,
                })
                .pipe(Effect.option, Effect.map(Option.flatten)),
            ],
            { concurrency: 'unbounded' },
          );
          const isPrHeadMoved = Option.exists(currentPr, pr => pr.headSha !== stored.headSha);
          const nowMs = yield* Clock.currentTimeMillis;
          return {
            id: stored.id,
            projectId: stored.projectId,
            repoFullName: repo.fullName,
            repoHtmlUrl: repo.htmlUrl,
            prNumber: stored.prNumber,
            prUrl: `${repo.htmlUrl}/pull/${stored.prNumber}`,
            headSha: stored.headSha,
            ...(isPrHeadMoved ? { isPrHeadMoved: true } : {}),
            round: stored.round,
            myVerdicts: swipes.find(({ userId }) => userId === request.user.userId)?.verdicts ?? {},
            canSwipe: repo.canWrite,
            learn: learnState({ ask: stored.learnAsk ?? undefined, swipes, nowMs }),
            createdAt: DateTime.formatIso(DateTime.makeUnsafe(stored.createdAt)),
          };
        }),

        getLearn: Effect.fn('BrowserRounds.getLearn')(function* (request) {
          const { stored } = yield* findReadable(request);
          return learnState({
            ask: stored.learnAsk ?? undefined,
            swipes: yield* listRoundSwipes(stored.id),
            nowMs: yield* Clock.currentTimeMillis,
          });
        }),

        saveSwipes: Effect.fn('BrowserRounds.saveSwipes')(function* (request) {
          const { stored } = yield* findSwipeable(request);
          yield* save({ ...request, cards: stored.round.cards });
        }),

        done: Effect.fn('BrowserRounds.done')(function* ({ verdicts, ...request }) {
          const { stored, repo } = yield* findSwipeable(request);
          const { roundId } = request;
          if (verdicts !== undefined) {
            yield* save({ ...request, verdicts, cards: stored.round.cards });
          }

          const token = yield* repositories.appToken(repo);
          if (Option.isNone(token)) {
            return yield* new ConflictError({
              reason: 'AppNotInstalled',
              message: `CodeTinder's GitHub App is no longer installed on ${repo.fullName}.`,
            });
          }
          const access = { token: token.value, owner: repo.owner, repo: repo.name };
          const pullRequest = yield* asAppCall(
            github.getPullRequest({ ...access, prNumber: stored.prNumber }),
          );
          const target = Option.flatMap(pullRequest, proposalTarget);
          if (Option.isNone(target)) {
            return yield* new ConflictError({
              reason: 'PullRequestClosed',
              message: `Pull request #${stored.prNumber} was closed without merging, so there is nothing to rewrite.`,
            });
          }

          const { id: askId } = yield* store.recordDone({
            roundId,
            headSha: target.value.sha,
          });
          const started = yield* github
            .dispatchLearnWorkflow({ ...access, defaultBranch: repo.defaultBranch, roundId, askId })
            .pipe(
              Effect.catchTags({
                // No run will come, so the ask ends here and Done is offered again at once.
                DispatchRejectedError: Effect.fnUntraced(function* (error) {
                  yield* Effect.logWarning('learn dispatch rejected', Cause.fail(error));
                  const message = `GitHub wouldn't start the learn run (${error.status}). Check that ${CODETINDER_WORKFLOW_PATH} is on ${repo.defaultBranch} and enabled.`;
                  yield* store.updateLearnAsk({
                    roundId,
                    askId,
                    change: ask => ({ ...ask, ended: { _tag: 'Failed', message } }),
                  });
                  if (error.status === 403) {
                    return yield* new ConflictError({ reason: 'ActionsUnavailable', message });
                  }
                  if (error.status === 404 || error.status === 422) {
                    return yield* new ConflictError({ reason: 'WorkflowMissing', message });
                  }
                  return yield* new UpstreamError({ message });
                }),
                // A run may come: the ask waits for it, and times out if none does.
                DispatchUncertainError: error =>
                  Effect.logWarning('learn dispatch uncertain', Cause.fail(error)).pipe(
                    Effect.as(Option.none()),
                  ),
              }),
            );
          if (Option.isNone(started)) return { askId };
          const { workflowRunId, url: workflowRunUrl } = started.value;
          yield* store.updateLearnAsk({
            roundId,
            askId,
            change: ask => ({
              ...ask,
              workflowRunId: String(workflowRunId),
              workflowRunUrl,
            }),
          });
          return { askId, workflowRunUrl };
        }),
      });
    }),
  );
}
