import { CommitShaSchema, type RoundId, RoundIdSchema } from '@codetinder/api';
import { GitHubProjectIdSchema } from '@codetinder/api/github';
import { runTimeout } from '@codetinder/core';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { LostRaceError, untilRaceWon } from './lost-race';

/**
 * How long a claim with no round and no ending holds before another run may take the commit: a
 * generate run whose agent corrects its answer, from the first step to the last (81 minutes).
 */
export const CLAIM_TIMEOUT = runTimeout({ commands: 3, agents: 2, testSteps: 2 });

const DAY_MS = Duration.toMillis(Duration.days(1));
export const startOfUtcDay = (nowMs: number) => nowMs - (nowMs % DAY_MS);

/** One commit of a pull request: CodeTinder makes one round for it at a time. */
const CommitKeySchema = Schema.Struct({
  projectId: GitHubProjectIdSchema,
  prNumber: Schema.Int,
  headSha: CommitShaSchema,
});
export type CommitKey = typeof CommitKeySchema.Type;

export type ClaimRequest = CommitKey & {
  /** One process of a run, so a retried request is known for its owner's. */
  readonly runId: string;
  readonly workflowRunId: string;
  /** The `/codetinder round` comment that asked, when one did. */
  readonly askCommentId: number | undefined;
};

const ClaimSchema = Schema.Struct({
  runId: Schema.String,
  workflowRunId: Schema.NullOr(Schema.String),
  claimedAt: Schema.Int,
  askCommentId: Schema.NullOr(Schema.Int),
  endedAt: Schema.NullOr(Schema.Int),
  roundId: Schema.NullOr(RoundIdSchema),
  version: Schema.Int,
});
export type Claim = typeof ClaimSchema.Type;

export type ClaimOutcome =
  | { readonly _tag: 'Claimed'; readonly replacedRoundId: RoundId | undefined }
  /** Another run is making the commit's round. */
  | { readonly _tag: 'Busy' }
  /** An earlier run gave up on the commit. */
  | { readonly _tag: 'Tried' }
  | { readonly _tag: 'HasRound'; readonly roundId: RoundId }
  | { readonly _tag: 'QuotaExceeded' };

/**
 * What a run asking for a claimed commit gets. The holder asking again is answered as at first. A
 * comment newer than the one the claim answers (GitHub's comment ids only grow) makes a new round on
 * a settled commit. Re-running a workflow run retries what that run left without a round: GitHub
 * only offers it once every job of the run has ended. An abandoned claim goes to whoever asks next.
 */
export const claimDecision = (
  claim: Claim,
  { runId, workflowRunId, askCommentId }: ClaimRequest,
  nowMs: number,
): ClaimOutcome | { readonly _tag: 'Retake'; readonly replacedRoundId: RoundId | undefined } => {
  if (claim.runId === runId) return { _tag: 'Claimed', replacedRoundId: undefined };
  const isSettled = claim.roundId !== null || claim.endedAt !== null;
  const isNewAsk =
    askCommentId !== undefined &&
    (claim.askCommentId === null || askCommentId > claim.askCommentId);
  if (isSettled && isNewAsk) {
    return { _tag: 'Retake', replacedRoundId: claim.roundId ?? undefined };
  }
  if (claim.roundId !== null) return { _tag: 'HasRound', roundId: claim.roundId };
  if (claim.workflowRunId === workflowRunId) return { _tag: 'Retake', replacedRoundId: undefined };
  if (claim.endedAt !== null) return { _tag: 'Tried' };
  return nowMs - claim.claimedAt >= Duration.toMillis(CLAIM_TIMEOUT)
    ? { _tag: 'Retake', replacedRoundId: undefined }
    : { _tag: 'Busy' };
};

export type ClaimsMethods = {
  /** Gives the commit to the run, if it is free to take and the repository is within its day. */
  readonly claimCommit: (request: ClaimRequest) => Effect.Effect<ClaimOutcome>;
  readonly findClaim: (commit: CommitKey) => Effect.Effect<Option.Option<Claim>>;
  /** Records that the run gave up without a round. Anyone's but the holder's changes nothing. */
  readonly endClaim: (end: CommitKey & { readonly runId: string }) => Effect.Effect<void>;
};

const VersionRowSchema = Schema.Struct({ version: Schema.Int });

const ClaimWriteSchema = Schema.Struct({
  ...CommitKeySchema.fields,
  runId: Schema.String,
  workflowRunId: Schema.String,
  askCommentId: Schema.NullOr(Schema.Int),
  nowMs: Schema.Int,
});

export const claims = ({
  sql,
  dailyRounds,
}: {
  readonly sql: D1Client.D1Client;
  readonly dailyRounds: number;
}): ClaimsMethods => {
  const isCommit = ({ projectId, prNumber, headSha }: CommitKey) =>
    sql`project_id = ${projectId} AND pr_number = ${prNumber} AND head_sha = ${headSha}`;

  const isWithinDay = (projectId: string, nowMs: number) =>
    sql`(SELECT COUNT(*) FROM claims
         WHERE project_id = ${projectId} AND claimed_at >= ${startOfUtcDay(nowMs)}) < ${dailyRounds}`;

  const findClaimRow = SqlSchema.findOneOption({
    Request: CommitKeySchema,
    Result: ClaimSchema,
    execute: commit =>
      sql`SELECT run_id, workflow_run_id, claimed_at, ask_comment_id, ended_at, round_id, version
          FROM claims WHERE ${isCommit(commit)}`,
  });
  const findClaim = Effect.fn('RoundStore.findClaim')((commit: CommitKey) =>
    findClaimRow(commit).pipe(Effect.orDie),
  );

  const insertClaim = SqlSchema.findOneOption({
    Request: ClaimWriteSchema,
    Result: VersionRowSchema,
    execute: ({ projectId, prNumber, headSha, runId, workflowRunId, askCommentId, nowMs }) =>
      sql`INSERT INTO claims
            (project_id, pr_number, head_sha, run_id, workflow_run_id, claimed_at, ask_comment_id)
          SELECT ${projectId}, ${prNumber}, ${headSha}, ${runId}, ${workflowRunId}, ${nowMs},
            ${askCommentId}
          WHERE ${isWithinDay(projectId, nowMs)}
          ON CONFLICT DO NOTHING
          RETURNING version`,
  });

  const retakeClaim = SqlSchema.findOneOption({
    Request: Schema.Struct({ ...ClaimWriteSchema.fields, version: Schema.Int }),
    Result: VersionRowSchema,
    execute: ({ runId, workflowRunId, askCommentId, nowMs, version, ...commit }) =>
      sql`UPDATE claims
          SET run_id = ${runId}, workflow_run_id = ${workflowRunId}, claimed_at = ${nowMs},
            ask_comment_id = COALESCE(${askCommentId}, ask_comment_id),
            ended_at = NULL, round_id = NULL, version = version + 1
          WHERE ${isCommit(commit)} AND version = ${version}
            AND ${isWithinDay(commit.projectId, nowMs)}
          RETURNING version`,
  });

  const claimOnce = Effect.fnUntraced(function* (request: ClaimRequest) {
    const nowMs = yield* Clock.currentTimeMillis;
    const write = { ...request, askCommentId: request.askCommentId ?? null, nowMs };
    const held = yield* findClaim(request);
    if (Option.isNone(held)) {
      const inserted = yield* insertClaim(write).pipe(Effect.orDie);
      if (Option.isSome(inserted)) return { _tag: 'Claimed', replacedRoundId: undefined } as const;
      const winner = yield* findClaim(request);
      if (Option.isSome(winner)) return yield* new LostRaceError();
      return { _tag: 'QuotaExceeded' } as const;
    }

    const decision = claimDecision(held.value, request, nowMs);
    if (decision._tag !== 'Retake') return decision;
    const { version } = held.value;
    const retaken = yield* retakeClaim({ ...write, version }).pipe(Effect.orDie);
    if (Option.isSome(retaken)) {
      return { _tag: 'Claimed', replacedRoundId: decision.replacedRoundId } as const;
    }
    const current = yield* findClaim(request);
    const isUnchanged = Option.exists(current, claim => claim.version === version);
    if (!isUnchanged) return yield* new LostRaceError();
    return { _tag: 'QuotaExceeded' } as const;
  });

  return {
    claimCommit: Effect.fn('RoundStore.claimCommit')(request => untilRaceWon(claimOnce(request))),
    findClaim,
    endClaim: Effect.fn('RoundStore.endClaim')(function* ({ runId, ...commit }) {
      const nowMs = yield* Clock.currentTimeMillis;
      yield* sql`UPDATE claims SET ended_at = ${nowMs}, version = version + 1
          WHERE ${isCommit(commit)} AND run_id = ${runId}
            AND ended_at IS NULL AND round_id IS NULL`.pipe(Effect.orDie);
    }),
  };
};
