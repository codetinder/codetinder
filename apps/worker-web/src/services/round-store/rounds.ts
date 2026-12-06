import {
  CommitShaSchema,
  EVIDENCE_ROUNDS,
  makeRoundId,
  type RoundId,
  RoundIdSchema,
} from '@codetinder/api';
import {
  ConflictError,
  type GitHubProjectId,
  GitHubProjectIdSchema,
  PayloadTooLargeError,
  RateLimitedError,
} from '@codetinder/api/github';
import {
  type PrincipleEvidence,
  principleEvidence,
  type Question,
  questionsOf,
  type Round,
  RoundSchema,
  testedPrinciples,
} from '@codetinder/core';
import type * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { LearnAskSchema } from '../learn-ask';
import { type ClaimsMethods, type CommitKey, startOfUtcDay } from './claims';
import { LostRaceError, untilRaceWon } from './lost-race';
import type { SwipesMethods } from './swipes';

export const ROUND_MAX_BYTES = 900 * 1024;

const RoundJsonSchema = Schema.fromJsonString(RoundSchema);

const StoredRoundSchema = Schema.Struct({
  id: RoundIdSchema,
  projectId: GitHubProjectIdSchema,
  repoFullName: Schema.String,
  prNumber: Schema.Int,
  headSha: CommitShaSchema,
  round: RoundJsonSchema,
  /** The latest Done's ask; null before any. */
  learnAsk: Schema.NullOr(Schema.fromJsonString(LearnAskSchema)),
  createdAt: Schema.Int,
});
export type StoredRound = typeof StoredRoundSchema.Type;

const RoundSummarySchema = Schema.Struct({
  id: RoundIdSchema,
  prNumber: Schema.Int,
  symbol: Schema.String,
  file: Schema.String,
  cardCount: Schema.Int,
  createdAt: Schema.Int,
});
export type RoundSummary = typeof RoundSummarySchema.Type;

const PastRoundSchema = Schema.Struct({ id: RoundIdSchema, round: RoundJsonSchema });

export type RoundsMethods = {
  /**
   * Stores the round of the commit the run claimed and links it there, both or neither. The run
   * asking again gets the round it stored.
   */
  readonly createRound: (
    round: CommitKey & {
      readonly runId: string;
      readonly repoFullName: string;
      readonly round: Round;
    },
  ) => Effect.Effect<RoundId, ConflictError | PayloadTooLargeError | RateLimitedError>;
  readonly getRound: (id: RoundId) => Effect.Effect<Option.Option<StoredRound>>;
  /** A repository's newest rounds, newest first. */
  readonly listRounds: (
    projectId: GitHubProjectId,
    limit: number,
  ) => Effect.Effect<readonly RoundSummary[]>;
  /** Whether the pull request had a round before this one. */
  readonly hasEarlierRound: (
    round: Pick<StoredRound, 'id' | 'projectId' | 'prNumber'>,
  ) => Effect.Effect<boolean>;
  /** Whether a newer round was created on the same pull request after this one. */
  readonly hasNewerRound: (
    round: Pick<StoredRound, 'id' | 'projectId' | 'prNumber'>,
  ) => Effect.Effect<boolean>;
  /** What the repository's latest rounds asked, and how it was answered. */
  readonly getQuestions: (projectId: GitHubProjectId) => Effect.Effect<readonly Question[]>;
  /** What the rounds before `round` say about the principles it tests. */
  readonly getEvidence: (round: StoredRound) => Effect.Effect<readonly PrincipleEvidence[]>;
};

export const rounds = ({
  sql,
  limits,
  findClaim,
  listSwipes,
}: {
  readonly sql: D1Client.D1Client;
  readonly limits: {
    readonly dailyRounds: number;
    readonly dailyRepoBytes: number;
    readonly totalRoundBytes: number;
  };
} & Pick<ClaimsMethods, 'findClaim'> &
  Pick<SwipesMethods, 'listSwipes'>): RoundsMethods => {
  const findRound = SqlSchema.findOneOption({
    Request: RoundIdSchema,
    Result: StoredRoundSchema,
    execute: id =>
      sql`SELECT id, project_id, repo_full_name, pr_number, head_sha, round_json AS round,
            learn_ask_json AS learn_ask, created_at
          FROM rounds WHERE id = ${id}`,
  });

  const listSummaries = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: GitHubProjectIdSchema, limit: Schema.Int }),
    Result: RoundSummarySchema,
    execute: ({ projectId, limit }) =>
      sql`SELECT id, pr_number, round_json ->> '$.target.symbol' AS symbol,
            round_json ->> '$.target.file' AS file,
            json_array_length(round_json, '$.cards') AS card_count, created_at
          FROM rounds WHERE project_id = ${projectId}
          ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
  });

  // ponytail: fifty whole rounds in memory. A round is tens of KB; fifty at the 900 KB cap would
  // press on the Worker's 128 MB, and are worth a narrower SELECT only once one is seen.
  const listPastRounds = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: GitHubProjectIdSchema,
      before: Schema.NullOr(Schema.Struct({ id: RoundIdSchema, createdAt: Schema.Int })),
    }),
    Result: PastRoundSchema,
    execute: ({ projectId, before }) =>
      sql`SELECT id, round_json AS round FROM rounds
          WHERE project_id = ${projectId}
            AND ${
              before === null
                ? sql`1 = 1`
                : sql`(created_at < ${before.createdAt} OR (created_at = ${before.createdAt}
                    AND rowid < (SELECT rowid FROM rounds WHERE id = ${before.id})))`
            }
          ORDER BY created_at DESC, rowid DESC LIMIT ${EVIDENCE_ROUNDS}`,
  });

  const pastRoundsWithSwipes = Effect.fnUntraced(function* (
    query: Parameters<typeof listPastRounds>[0],
  ) {
    const past = yield* listPastRounds(query).pipe(Effect.orDie);
    const swipes = yield* listSwipes(past.map(({ id }) => id));
    return past.map(({ id, round }) => ({ id, round, swipes: swipes.get(id) ?? [] }));
  });

  const createOnce = Effect.fnUntraced(function* ({
    runId,
    repoFullName,
    round,
    ...commit
  }: Parameters<RoundsMethods['createRound']>[0]) {
    const roundJson = yield* Schema.encodeEffect(RoundJsonSchema)(round).pipe(Effect.orDie);
    const byteSize = new TextEncoder().encode(roundJson).length;
    if (byteSize > ROUND_MAX_BYTES) {
      return yield* new PayloadTooLargeError({
        message: `The round is ${byteSize} bytes; at most ${ROUND_MAX_BYTES} are stored.`,
      });
    }

    const claim = Option.getOrUndefined(yield* findClaim(commit));
    if (claim?.runId === runId && claim.roundId !== null) return claim.roundId;
    if (claim?.runId !== runId || claim.endedAt !== null) {
      return yield* new ConflictError({
        message: "This run doesn't hold the claim on this commit any more: another took it.",
      });
    }

    const { projectId, prNumber, headSha } = commit;
    const { version } = claim;
    const nowMs = yield* Clock.currentTimeMillis;
    const dayStartMs = startOfUtcDay(nowMs);
    const id = makeRoundId(crypto.getRandomValues(new Uint8Array(12)));
    const isHeldClaim = sql`project_id = ${projectId} AND pr_number = ${prNumber}
      AND head_sha = ${headSha} AND run_id = ${runId} AND version = ${version}
      AND round_id IS NULL AND ended_at IS NULL`;
    const [, linked] = yield* sql
      .batch([
        sql`INSERT INTO rounds
              (id, project_id, repo_full_name, pr_number, head_sha, round_json, byte_size, created_at)
            SELECT ${id}, ${projectId}, ${repoFullName}, ${prNumber}, ${headSha}, ${roundJson},
              ${byteSize}, ${nowMs}
            WHERE EXISTS (SELECT 1 FROM claims WHERE ${isHeldClaim})
              AND (SELECT COUNT(*) FROM rounds
                   WHERE project_id = ${projectId} AND created_at >= ${dayStartMs})
                < ${limits.dailyRounds}
              AND (SELECT COALESCE(SUM(byte_size), 0) FROM rounds
                   WHERE project_id = ${projectId} AND created_at >= ${dayStartMs})
                + ${byteSize} <= ${limits.dailyRepoBytes}
              AND (SELECT total_bytes FROM storage_stats WHERE id = 1)
                + ${byteSize} <= ${limits.totalRoundBytes}
            ON CONFLICT DO NOTHING
            RETURNING id`,
        sql`UPDATE claims SET round_id = ${id}, version = version + 1
            WHERE ${isHeldClaim} AND EXISTS (SELECT 1 FROM rounds WHERE id = ${id})
            RETURNING round_id`,
      ])
      .pipe(Effect.orDie);
    if (linked.length > 0) return id;

    const current = Option.getOrUndefined(yield* findClaim(commit));
    if (current?.version !== version) return yield* new LostRaceError();
    return yield* new RateLimitedError({
      message:
        'CodeTinder has no room for another round today: this repository, or the beta as a whole, is at its storage limit.',
    });
  });

  return {
    createRound: Effect.fn('RoundStore.createRound')(round => untilRaceWon(createOnce(round))),
    getRound: Effect.fn('RoundStore.getRound')(id => findRound(id).pipe(Effect.orDie)),
    listRounds: Effect.fn('RoundStore.listRounds')((projectId, limit) =>
      listSummaries({ projectId, limit }).pipe(Effect.orDie),
    ),
    hasEarlierRound: Effect.fn('RoundStore.hasEarlierRound')(function* ({
      id,
      projectId,
      prNumber,
    }) {
      const earlier = yield* sql`SELECT id FROM rounds
          WHERE project_id = ${projectId} AND pr_number = ${prNumber} AND id <> ${id}
            AND rowid < (SELECT rowid FROM rounds WHERE id = ${id})
          LIMIT 1`.pipe(Effect.orDie);
      return earlier.length > 0;
    }),
    hasNewerRound: Effect.fn('RoundStore.hasNewerRound')(function* ({ id, projectId, prNumber }) {
      const newer = yield* sql`SELECT id FROM rounds
          WHERE project_id = ${projectId} AND pr_number = ${prNumber} AND id <> ${id}
            AND rowid > (SELECT rowid FROM rounds WHERE id = ${id})
          LIMIT 1`.pipe(Effect.orDie);
      return newer.length > 0;
    }),
    getQuestions: Effect.fn('RoundStore.getQuestions')(function* (projectId) {
      return questionsOf(yield* pastRoundsWithSwipes({ projectId, before: null }));
    }),
    getEvidence: Effect.fn('RoundStore.getEvidence')(function* ({
      id,
      projectId,
      createdAt,
      round,
    }) {
      return principleEvidence({
        principleIds: testedPrinciples(round),
        rounds: yield* pastRoundsWithSwipes({ projectId, before: { id, createdAt } }),
      });
    }),
  };
};
