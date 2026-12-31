// Owns `agent_auth` and `agent_auth_requests` (migrations 0003 to 0005). The credentials pass through
// as ciphertext: only CODETINDER_REPO_PRIVATE_KEY, in the repository's GitHub Actions secrets, opens
// them, and it never comes here.
import { timingSafeEqual } from 'node:crypto';
import {
  BadRequestError,
  type CiAgentAuthSuccess,
  type CiRotateAgentAuthPayload,
  type CiRotateAgentAuthSuccess,
  type CliAuthCreateRequestPayload,
  type CliAuthCreateRequestSuccess,
  type CliAuthRequestDecisionSuccess,
  type CliAuthRequestDetail,
  type CliAuthRequestStatusSuccess,
  ConflictError,
  type ForbiddenError,
  type GitHubProjectId,
  GitHubProjectIdSchema,
  GitHubRepoFullNameSchema,
  NotFoundError,
  RateLimitedError,
  type RepoAgentAuthSummary,
  type SessionUser,
  type UnauthorizedError,
  type UpstreamError,
} from '@codetinder/api/github';
import {
  AGENT_AUTH_POLL_TOKEN_BYTES,
  AGENT_AUTH_REQUEST_ID_BYTES,
  AGENT_AUTH_REQUEST_TTL_MS,
  AGENT_AUTH_USER_CODE_BYTES,
  AGENT_PROVIDERS,
  AgentAuthEpochSchema,
  AgentAuthGenerationSchema,
  AgentAuthModeSchema,
  AgentAuthPollTokenSchema,
  type AgentAuthRequestId,
  AgentAuthRequestIdSchema,
  AgentAuthRequestStatusSchema,
  AgentAuthUserCodeSchema,
  AgentNameSchema,
  formatAgentAuthUserCode,
  WIZARD_COMMAND,
} from '@codetinder/core';
import * as D1Client from '@effect/sql-d1/D1Client';
import * as Clock from 'effect/Clock';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as SqlSchema from 'effect/sql/SqlSchema';
import { AppInstallUrlConfig, OriginConfig } from '../platform/config';
import { Repositories, requireWrite, toProjectId } from './repositories';

/** Anyone may ask for an upload, so what can wait for approval at once is bounded. */
export const MAX_PENDING_PER_REPO = 5;
export const MAX_PENDING_GLOBAL = 500;
/** Keep decided rows (whose ciphertext is already cleared) briefly past expiry for late CLI polls. */
export const SETTLED_REQUEST_GRACE_MS = 5 * 60 * 1000;

const RequestRowSchema = Schema.Struct({
  id: AgentAuthRequestIdSchema,
  repoFullName: GitHubRepoFullNameSchema,
  agent: AgentNameSchema,
  mode: AgentAuthModeSchema,
  userCode: AgentAuthUserCodeSchema,
  pollTokenHash: Schema.String,
  status: AgentAuthRequestStatusSchema,
  expiresAt: Schema.Int,
});

const StoredAuthSchema = Schema.Struct({
  projectId: GitHubProjectIdSchema,
  agent: AgentNameSchema,
  epoch: AgentAuthEpochSchema,
  generation: AgentAuthGenerationSchema,
  // Any string: a failed check would put the ciphertext in the error that gets logged.
  ciphertext: Schema.String,
  updatedAt: Schema.Int,
});

const SummaryRowSchema = Schema.Struct({ agent: AgentNameSchema, updatedAt: Schema.Int });
const SummaryWithProjectRowSchema = Schema.Struct({
  projectId: GitHubProjectIdSchema,
  ...SummaryRowSchema.fields,
});
const GenerationRowSchema = Schema.Struct({ generation: AgentAuthGenerationSchema });

const toIso = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

const byteLengthOf = (text: string) => new TextEncoder().encode(text).length;

const randomBase64Url = (byteCount: number) =>
  crypto
    .getRandomValues(new Uint8Array(byteCount))
    .toBase64({ alphabet: 'base64url', omitPadding: true });

const sha256Hex = (text: string) =>
  Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).pipe(
    Effect.map(digest => new Uint8Array(digest).toHex()),
  );

const isSameHash = (left: string, right: string) => {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
};

const statusAt = (
  { status, expiresAt }: Pick<typeof RequestRowSchema.Type, 'status' | 'expiresAt'>,
  nowMs: number,
) => (status === 'pending' && expiresAt <= nowMs ? 'expired' : status);

const isPastGrace = (
  { status, expiresAt }: Pick<typeof RequestRowSchema.Type, 'status' | 'expiresAt'>,
  nowMs: number,
) => status !== 'pending' && expiresAt + SETTLED_REQUEST_GRACE_MS <= nowMs;

/** One answer for a request that isn't there and one the caller may not know of. */
const requestNotFound = () =>
  new NotFoundError({
    message: `There is no such request for you here. Run \`${WIZARD_COMMAND}\` to start a new one.`,
  });

const authNotFound = () =>
  new NotFoundError({
    message: `This repository has no agent credential yet. Run \`${WIZARD_COMMAND}\` to add one.`,
  });

type BrowserRequest = { readonly user: SessionUser; readonly id: AgentAuthRequestId };
type BrowserError = ForbiddenError | NotFoundError | UnauthorizedError | UpstreamError;

export class AgentAuth extends Context.Service<
  AgentAuth,
  {
    /** Holds an encrypted credential until someone who may write to the repository decides on it. */
    readonly createRequest: (
      payload: CliAuthCreateRequestPayload,
    ) => Effect.Effect<CliAuthCreateRequestSuccess, RateLimitedError>;
    /** For the CLI that made the request, which alone has its poll token. */
    readonly getRequestStatus: (request: {
      readonly id: AgentAuthRequestId;
      readonly pollToken: string | undefined;
    }) => Effect.Effect<CliAuthRequestStatusSuccess, NotFoundError>;
    readonly getRequestForBrowser: (
      request: BrowserRequest,
    ) => Effect.Effect<CliAuthRequestDetail, BrowserError>;
    /** Makes the request's credential the repository's, in place of any it has. */
    readonly approveRequest: (
      request: BrowserRequest,
    ) => Effect.Effect<CliAuthRequestDecisionSuccess, BrowserError | ConflictError>;
    readonly rejectRequest: (
      request: BrowserRequest,
    ) => Effect.Effect<CliAuthRequestDecisionSuccess, BrowserError | ConflictError>;
    readonly getForRun: (
      projectId: GitHubProjectId,
    ) => Effect.Effect<CiAgentAuthSuccess, NotFoundError>;
    /**
     * Replaces the credential a run's agent refreshed, unless another run or a new approval got there
     * first. A retry of a rotation that landed gets its first answer.
     */
    readonly rotateForRun: (
      rotation: CiRotateAgentAuthPayload & { readonly projectId: GitHubProjectId },
    ) => Effect.Effect<CiRotateAgentAuthSuccess, BadRequestError | ConflictError | NotFoundError>;
    readonly getSummary: (
      projectId: GitHubProjectId,
    ) => Effect.Effect<Option.Option<RepoAgentAuthSummary>>;
    readonly listSummaries: (
      projectIds: readonly GitHubProjectId[],
    ) => Effect.Effect<ReadonlyMap<GitHubProjectId, RepoAgentAuthSummary>>;
    /**
     * Wipes everything held that was encrypted for the repository's key, so none of it outlives a
     * deleted or replaced `CODETINDER_REPO_PRIVATE_KEY`. A new table of such ciphertext is cleared
     * here too.
     */
    readonly clearEncryptedRepoData: (repository: {
      readonly projectId: GitHubProjectId;
      readonly repoFullName: string;
    }) => Effect.Effect<void>;
    readonly pruneExpiredRequests: () => Effect.Effect<void>;
  }
>()('@codetinder/worker-web/services/AgentAuth') {
  static readonly layer = Layer.effect(
    AgentAuth,
    Effect.gen(function* () {
      const sql = yield* D1Client.D1Client;
      const repositories = yield* Repositories;
      const origin = yield* OriginConfig;
      const appInstallUrl = yield* AppInstallUrlConfig;

      const findRequest = SqlSchema.findOneOption({
        Request: AgentAuthRequestIdSchema,
        Result: RequestRowSchema,
        execute: id =>
          sql`SELECT id, repo_full_name, agent, mode, user_code, poll_token_hash, status, expires_at
              FROM agent_auth_requests WHERE id = ${id}`,
      });

      const findAuth = SqlSchema.findOneOption({
        Request: GitHubProjectIdSchema,
        Result: StoredAuthSchema,
        execute: projectId =>
          sql`SELECT project_id, agent, epoch, generation, ciphertext, updated_at
              FROM agent_auth WHERE project_id = ${projectId}`,
      });

      const findSummary = SqlSchema.findOneOption({
        Request: GitHubProjectIdSchema,
        Result: SummaryRowSchema,
        execute: projectId =>
          sql`SELECT agent, updated_at FROM agent_auth WHERE project_id = ${projectId}`,
      });

      const findSummaries = SqlSchema.findAll({
        Request: Schema.fromJsonString(Schema.Array(GitHubProjectIdSchema)),
        Result: SummaryWithProjectRowSchema,
        execute: projectIdsJson =>
          sql`SELECT project_id, agent, updated_at FROM agent_auth
              WHERE project_id IN (SELECT value FROM json_each(${projectIdsJson}))`,
      });

      const replaceCiphertext = SqlSchema.findOneOption({
        Request: Schema.Struct({
          projectId: GitHubProjectIdSchema,
          agent: AgentNameSchema,
          epoch: AgentAuthEpochSchema,
          expectedGeneration: AgentAuthGenerationSchema,
          ciphertext: Schema.String,
          nowMs: Schema.Int,
        }),
        Result: GenerationRowSchema,
        execute: ({ projectId, agent, epoch, expectedGeneration, ciphertext, nowMs }) =>
          sql`UPDATE agent_auth
              SET generation = generation + 1, ciphertext = ${ciphertext},
                byte_size = ${byteLengthOf(ciphertext)}, updated_at = ${nowMs}
              WHERE project_id = ${projectId} AND agent = ${agent} AND epoch = ${epoch}
                AND generation = ${expectedGeneration}
              RETURNING generation`,
      });

      const isUndecided = (id: AgentAuthRequestId, nowMs: number) =>
        sql`id = ${id} AND status = 'pending' AND expires_at > ${nowMs}`;

      const decide = (
        decision: CliAuthRequestDecisionSuccess['status'],
        id: AgentAuthRequestId,
        nowMs: number,
      ) =>
        sql`UPDATE agent_auth_requests SET status = ${decision}, ciphertext = '', byte_size = 0
            WHERE ${isUndecided(id, nowMs)}
            RETURNING id`;

      /** The request and the repository its name leads to, for a user who may decide on it. */
      const findDecidable = Effect.fnUntraced(function* ({ user, id }: BrowserRequest) {
        const request = yield* findRequest(id).pipe(Effect.orDie);
        const nowMs = yield* Clock.currentTimeMillis;
        if (Option.isNone(request) || isPastGrace(request.value, nowMs)) {
          return yield* requestNotFound();
        }
        const [owner, name] = request.value.repoFullName.split('/');
        if (owner === undefined || name === undefined) {
          throw new Error(`Request ${id} names no owner/repo`);
        }
        const repo = yield* repositories
          .findForUser({ user, owner, repo: name })
          .pipe(Effect.catchTag('NotFoundError', () => Effect.fail(requestNotFound())));
        yield* requireWrite(repo);
        return { request: request.value, repo, projectId: toProjectId(repo.id) };
      });

      /** Why a decision changed nothing. */
      const refuseDecision = Effect.fnUntraced(function* (id: AgentAuthRequestId, nowMs: number) {
        const request = yield* findRequest(id).pipe(Effect.orDie);
        if (Option.isNone(request)) return yield* requestNotFound();
        if (statusAt(request.value, nowMs) === 'expired') {
          return yield* new ConflictError({
            reason: 'RequestExpired',
            message: `This request has expired. Run \`${WIZARD_COMMAND}\` again.`,
          });
        }
        return yield* new ConflictError({
          reason: 'RequestSettled',
          message: 'This request was already approved or rejected.',
        });
      });

      const getSummary = Effect.fn('AgentAuth.getSummary')(function* (projectId: GitHubProjectId) {
        const summary = yield* findSummary(projectId).pipe(Effect.orDie);
        return Option.map(summary, ({ agent, updatedAt }) => ({
          agent,
          updatedAt: toIso(updatedAt),
        }));
      });

      const listSummaries = Effect.fn('AgentAuth.listSummaries')(function* (
        projectIds: readonly GitHubProjectId[],
      ) {
        if (projectIds.length === 0) return new Map<GitHubProjectId, RepoAgentAuthSummary>();
        const rows = yield* findSummaries(projectIds).pipe(Effect.orDie);
        return new Map(
          rows.map(({ projectId, agent, updatedAt }) => [
            projectId,
            { agent, updatedAt: toIso(updatedAt) },
          ]),
        );
      });

      const pruneExpiredRequests = Effect.fn('AgentAuth.pruneExpiredRequests')(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const settledCutoffMs = nowMs - SETTLED_REQUEST_GRACE_MS;
        yield* sql`DELETE FROM agent_auth_requests
            WHERE (status = 'pending' AND expires_at <= ${nowMs})
               OR (status <> 'pending' AND expires_at <= ${settledCutoffMs})`.pipe(Effect.orDie);
      });

      return AgentAuth.of({
        createRequest: Effect.fn('AgentAuth.createRequest')(function* ({
          repoFullName,
          agent,
          mode,
          epoch,
          ciphertext,
        }) {
          yield* pruneExpiredRequests();
          const nowMs = yield* Clock.currentTimeMillis;
          const expiresAt = nowMs + AGENT_AUTH_REQUEST_TTL_MS;
          const id = randomBase64Url(AGENT_AUTH_REQUEST_ID_BYTES);
          const pollToken = randomBase64Url(AGENT_AUTH_POLL_TOKEN_BYTES);
          const pollTokenHash = yield* sha256Hex(pollToken);
          const userCode = formatAgentAuthUserCode(
            crypto.getRandomValues(new Uint8Array(AGENT_AUTH_USER_CODE_BYTES)),
          );
          // GitHub names are case-insensitive, so every casing of one shares its allowance.
          const repoKey = repoFullName.toLowerCase();
          const isWaiting = sql`status = 'pending' AND expires_at > ${nowMs}`;
          const inserted = yield* sql`
            INSERT INTO agent_auth_requests
              (id, repo_key, repo_full_name, agent, mode, epoch, ciphertext, byte_size, user_code,
                poll_token_hash, created_at, expires_at)
            SELECT ${id}, ${repoKey}, ${repoFullName}, ${agent}, ${mode}, ${epoch}, ${ciphertext},
              ${byteLengthOf(ciphertext)}, ${userCode}, ${pollTokenHash}, ${nowMs}, ${expiresAt}
            WHERE (SELECT COUNT(*) FROM agent_auth_requests
                   WHERE repo_key = ${repoKey} AND ${isWaiting}) < ${MAX_PENDING_PER_REPO}
              AND (SELECT COUNT(*) FROM agent_auth_requests
                   WHERE ${isWaiting}) < ${MAX_PENDING_GLOBAL}
            RETURNING id`.pipe(Effect.orDie);
          if (inserted.length === 0) {
            return yield* new RateLimitedError({
              message:
                'Too many agent credentials are waiting for approval. Approve or reject yours, or try again in 10 minutes.',
            });
          }
          return {
            id,
            approveUrl: `${origin}/cli/auth/${id}`,
            userCode,
            pollToken,
            expiresAt: toIso(expiresAt),
          };
        }),

        getRequestStatus: Effect.fn('AgentAuth.getRequestStatus')(function* ({ id, pollToken }) {
          if (!Schema.is(AgentAuthPollTokenSchema)(pollToken)) return yield* requestNotFound();
          const request = yield* findRequest(id).pipe(Effect.orDie);
          const pollTokenHash = yield* sha256Hex(pollToken);
          const nowMs = yield* Clock.currentTimeMillis;
          if (
            Option.isNone(request) ||
            !isSameHash(request.value.pollTokenHash, pollTokenHash) ||
            isPastGrace(request.value, nowMs)
          ) {
            return yield* requestNotFound();
          }
          return { status: statusAt(request.value, nowMs) };
        }),

        getRequestForBrowser: Effect.fn('AgentAuth.getRequestForBrowser')(function* (browser) {
          const { request, repo, projectId } = yield* findDecidable(browser);
          const [appToken, existing] = yield* Effect.all(
            [repositories.appToken(repo), getSummary(projectId)],
            { concurrency: 'unbounded' },
          );
          return {
            id: request.id,
            repoFullName: repo.fullName,
            repoHtmlUrl: repo.htmlUrl,
            agent: request.agent,
            mode: request.mode,
            userCode: request.userCode,
            status: statusAt(request, yield* Clock.currentTimeMillis),
            expiresAt: toIso(request.expiresAt),
            ...(Option.isSome(existing) ? { existingAgent: existing.value.agent } : {}),
            isAppInstalled: Option.isSome(appToken),
            appInstallUrl,
          };
        }),

        approveRequest: Effect.fn('AgentAuth.approveRequest')(function* (browser) {
          const { id } = browser;
          const { repo, projectId } = yield* findDecidable(browser);
          const appToken = yield* repositories.appToken(repo);
          if (Option.isNone(appToken)) {
            return yield* new ConflictError({
              reason: 'AppNotInstalled',
              message: `Install CodeTinder's GitHub App on ${repo.fullName} first, then approve.`,
            });
          }
          const nowMs = yield* Clock.currentTimeMillis;
          const [, approved] = yield* sql
            .batch([
              sql`INSERT INTO agent_auth
                    (project_id, agent, epoch, generation, ciphertext, byte_size, updated_at)
                  SELECT ${projectId}, agent, epoch, 1, ciphertext, byte_size, ${nowMs}
                  FROM agent_auth_requests WHERE ${isUndecided(id, nowMs)}
                  ON CONFLICT (project_id) DO UPDATE SET
                    agent = excluded.agent, epoch = excluded.epoch, generation = 1,
                    ciphertext = excluded.ciphertext, byte_size = excluded.byte_size,
                    updated_at = excluded.updated_at
                  RETURNING project_id`,
              decide('approved', id, nowMs),
            ])
            .pipe(Effect.orDie);
          if (approved.length === 0) return yield* refuseDecision(id, nowMs);
          return { status: 'approved' } as const;
        }),

        rejectRequest: Effect.fn('AgentAuth.rejectRequest')(function* (browser) {
          const { id } = browser;
          yield* findDecidable(browser);
          const nowMs = yield* Clock.currentTimeMillis;
          const rejected = yield* decide('rejected', id, nowMs).pipe(Effect.orDie);
          if (rejected.length === 0) return yield* refuseDecision(id, nowMs);
          return { status: 'rejected' } as const;
        }),

        getForRun: Effect.fn('AgentAuth.getForRun')(function* (projectId) {
          const stored = yield* findAuth(projectId).pipe(Effect.orDie);
          if (Option.isNone(stored)) return yield* authNotFound();
          return { ...stored.value, updatedAt: toIso(stored.value.updatedAt) };
        }),

        rotateForRun: Effect.fn('AgentAuth.rotateForRun')(function* (rotation) {
          const { projectId, agent, epoch, expectedGeneration, ciphertext } = rotation;
          const { isRotating, shortName } = AGENT_PROVIDERS[agent];
          if (!isRotating) {
            return yield* new BadRequestError({
              message: `${shortName}'s credential doesn't rotate.`,
            });
          }
          const nowMs = yield* Clock.currentTimeMillis;
          const rotated = yield* replaceCiphertext({ ...rotation, nowMs }).pipe(Effect.orDie);
          if (Option.isSome(rotated)) return rotated.value;

          const current = yield* findAuth(projectId).pipe(Effect.orDie);
          if (Option.isNone(current)) return yield* authNotFound();
          if (current.value.agent !== agent || current.value.epoch !== epoch) {
            return yield* new ConflictError({
              reason: 'EpochMismatch',
              message: "This repository's agent credential was replaced since this run read it.",
            });
          }
          const { generation } = current.value;
          const isOwnRotation =
            generation === expectedGeneration + 1 && current.value.ciphertext === ciphertext;
          if (isOwnRotation) return { generation };
          return yield* new ConflictError({
            reason: 'GenerationMismatch',
            message: `The agent credential is at generation ${generation}, not ${expectedGeneration}: another run rotated it.`,
          });
        }),

        clearEncryptedRepoData: Effect.fn('AgentAuth.clearEncryptedRepoData')(function* ({
          projectId,
          repoFullName,
        }) {
          // ponytail: an upload still waiting under a name from before a rename expires on its own.
          yield* sql
            .batch([
              sql`DELETE FROM agent_auth WHERE project_id = ${projectId}`,
              sql`DELETE FROM agent_auth_requests
                  WHERE repo_key = ${repoFullName.toLowerCase()} AND status = 'pending'`,
            ])
            .pipe(Effect.orDie);
        }),

        getSummary,
        listSummaries,
        pruneExpiredRequests,
      });
    }),
  );
}
