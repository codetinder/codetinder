// A Done's ask to learn a round's swipes, as `rounds.learn_ask_json` keeps it, and what it says now.
import { AskIdSchema, CommitShaSchema } from '@codetinder/api';
import { type GitHubLearnState, GitHubUserIdSchema } from '@codetinder/api/github';
import { VerdictsSchema } from '@codetinder/core';
import * as Duration from 'effect/Duration';
import * as Schema from 'effect/Schema';

/** How long an ask GitHub may have dropped waits for its run before Done offers to ask again. */
export const UNCONFIRMED_START_TIMEOUT = Duration.minutes(5);

/**
 * How long a run GitHub did start gets to reach us, and then to finish. The workflow's job is cut at
 * 45 minutes, and a run may first queue behind another one's whole job.
 */
export const LEARN_RUN_TIMEOUT = Duration.minutes(50);

export const DeveloperSwipesSchema = Schema.Struct({
  userId: GitHubUserIdSchema,
  username: Schema.String,
  verdicts: VerdictsSchema,
  /** Epoch milliseconds. */
  updatedAt: Schema.Int,
});
export type DeveloperSwipes = typeof DeveloperSwipesSchema.Type;

/** Every time in it is epoch milliseconds. */
export const LearnAskSchema = Schema.Struct({
  id: AskIdSchema,
  /** The swipes as they were when Done was pressed: what its run learns, whoever swipes after. */
  swipes: Schema.Array(DeveloperSwipesSchema),
  /** The commit to work from: the PR's head when Done was pressed, then when its run started. */
  headSha: CommitShaSchema,
  askedAt: Schema.Int,
  workflowRunId: Schema.optionalKey(Schema.String),
  workflowRunUrl: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Int),
  ended: Schema.optionalKey(
    Schema.TaggedUnion({
      Finished: { deliveryUrl: Schema.optionalKey(Schema.String) },
      Failed: { message: Schema.optionalKey(Schema.String) },
    }),
  ),
});
export type LearnAsk = typeof LearnAskSchema.Type;

/**
 * Swipes in one order, developers and cards each sorted, so equal swipes compare equal however they
 * came in. A developer who took every swipe back is left out, as one who never swiped.
 */
const canonical = (swipes: readonly DeveloperSwipes[]): string =>
  JSON.stringify(
    swipes
      .filter(({ verdicts }) => Object.keys(verdicts).length > 0)
      .toSorted((left, right) => (left.userId < right.userId ? -1 : 1))
      .map(({ userId, verdicts }) => [userId, Object.entries(verdicts).toSorted()]),
  );

/** Where learning the round's swipes, as they are now, stands. */
export const learnState = ({
  ask,
  swipes,
  nowMs,
}: {
  readonly ask: LearnAsk | undefined;
  readonly swipes: readonly DeveloperSwipes[];
  readonly nowMs: number;
}): GitHubLearnState => {
  if (ask === undefined || canonical(ask.swipes) !== canonical(swipes)) {
    return { _tag: 'NotLearned' };
  }
  const { id: askId, askedAt, startedAt, ended, workflowRunUrl } = ask;
  const run = workflowRunUrl === undefined ? {} : { workflowRunUrl };
  if (ended?._tag === 'Finished') {
    return {
      _tag: 'Learned',
      ...(ended.deliveryUrl === undefined ? {} : { deliveryUrl: ended.deliveryUrl }),
    };
  }
  if (ended !== undefined) {
    return {
      _tag: 'Unfinished',
      askId,
      reason: 'Failed',
      ...(ended.message === undefined ? {} : { message: ended.message }),
      ...run,
    };
  }
  const startTimeout = workflowRunUrl === undefined ? UNCONFIRMED_START_TIMEOUT : LEARN_RUN_TIMEOUT;
  if (startedAt === undefined && nowMs - askedAt >= Duration.toMillis(startTimeout)) {
    return { _tag: 'Unfinished', askId, reason: 'NotStarted', ...run };
  }
  if (startedAt !== undefined && nowMs - startedAt >= Duration.toMillis(LEARN_RUN_TIMEOUT)) {
    return { _tag: 'Unfinished', askId, reason: 'Stalled', ...run };
  }
  return { _tag: 'Learning', askId, ...run };
};
