import {
  AgentAuthCiphertextSchema,
  AgentAuthEpochSchema,
  AgentAuthGenerationSchema,
  AgentAuthModeSchema,
  AgentAuthPollTokenSchema,
  AgentAuthRequestIdSchema,
  AgentAuthRequestStatusSchema,
  AgentAuthUserCodeSchema,
  AgentNameSchema,
  EnvironmentFailureSchema,
  MAX_AGENT_TEST_COMMAND_LENGTH,
  PrincipleEvidenceSchema,
  PrinciplesSchema,
  QuestionSchema,
  RoundSchema,
  SectionSchema,
  SkippedOperationSchema,
  StrengthSchema,
  VerdictsSchema,
  WrittenRuleEditSchema,
} from '@codetinder/core';
import { coded, ErrorMessageSchema, UnauthorizedError } from '@internal/effect-api';
import * as Context from 'effect/Context';
import * as HttpApi from 'effect/http-api/HttpApi';
import * as HttpApiEndpoint from 'effect/http-api/HttpApiEndpoint';
import * as HttpApiGroup from 'effect/http-api/HttpApiGroup';
import * as HttpApiMiddleware from 'effect/http-api/HttpApiMiddleware';
import * as HttpApiSchema from 'effect/http-api/HttpApiSchema';
import * as HttpApiSecurity from 'effect/http-api/HttpApiSecurity';
import type * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import { CommitShaSchema, RunIdSchema } from './claims';
import { AskIdSchema } from './learn';
import { RoundIdSchema } from './round-id';

export { UnauthorizedError } from '@internal/effect-api';

export const SESSION_COOKIE_NAME = 'codetinder_session';

export const GitHubProjectIdSchema = Schema.String.check(Schema.isPattern(/^gh:\d+$/u));
export type GitHubProjectId = typeof GitHubProjectIdSchema.Type;

export const GitHubUserIdSchema = Schema.String.check(Schema.isPattern(/^gh:\d+$/u));
export type GitHubUserId = typeof GitHubUserIdSchema.Type;

export const RepoSegmentSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(100),
  Schema.isPattern(/^(?!\.{1,2}$)[A-Za-z0-9._-]+$/u),
);

export const GitHubRepoFullNameSchema = Schema.String.check(
  Schema.isPattern(/^(?!\.{1,2}\/)[A-Za-z0-9._-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/u),
);
export type GitHubRepoFullName = typeof GitHubRepoFullNameSchema.Type;

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()(
  'ForbiddenError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 403 },
) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 404 },
) {}

export const ConflictReasonSchema = Schema.Literals([
  'AppNotInstalled',
  'PullRequestClosed',
  'PullRequestMerged',
  'WorkflowMissing',
  'ActionsUnavailable',
  'EpochMismatch',
  'GenerationMismatch',
  'RequestExpired',
  'RequestSettled',
]);
export type ConflictReason = typeof ConflictReasonSchema.Type;

export class ConflictError extends Schema.TaggedError<ConflictError>()(
  'ConflictError',
  {
    message: ErrorMessageSchema,
    reason: Schema.optionalKey(ConflictReasonSchema),
  },
  { httpApiStatus: 409 },
) {}

export class BadRequestError extends Schema.TaggedError<BadRequestError>()(
  'BadRequestError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 400 },
) {}

export class PayloadTooLargeError extends Schema.TaggedError<PayloadTooLargeError>()(
  'PayloadTooLargeError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 413 },
) {}

export class RateLimitedError extends Schema.TaggedError<RateLimitedError>()(
  'RateLimitedError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 429 },
) {}

export class UpstreamError extends Schema.TaggedError<UpstreamError>()(
  'UpstreamError',
  { message: ErrorMessageSchema },
  { httpApiStatus: 502 },
) {}

export type SessionUser = {
  readonly sessionId: string;
  readonly userId: GitHubUserId;
  readonly username: string;
  readonly accessToken: Redacted.Redacted<string>;
};

export class CurrentSessionUser extends Context.Service<CurrentSessionUser, SessionUser>()(
  '@codetinder/api/github/CurrentSessionUser',
) {}

export type OidcRun = {
  readonly projectId: GitHubProjectId;
  readonly repositoryId: number;
  readonly owner: string;
  readonly repo: string;
  readonly fullName: string;
  readonly workflowRunId: string;
  readonly workflowRunAttempt: string;
  readonly eventName: string;
  readonly workflowRef: string;
  readonly sha: string;
};

export class CurrentOidcRun extends Context.Service<CurrentOidcRun, OidcRun>()(
  '@codetinder/api/github/CurrentOidcRun',
) {}

export class GitHubSessionAuth extends HttpApiMiddleware.Service<
  GitHubSessionAuth,
  { provides: CurrentSessionUser; requires: never }
>()('@codetinder/api/github/GitHubSessionAuth', {
  requiredForClient: false,
  security: {
    sessionCookie: HttpApiSecurity.apiKey({ in: 'cookie', key: SESSION_COOKIE_NAME }),
  },
  error: coded(UnauthorizedError),
}) {}

export class GitHubOidcAuth extends HttpApiMiddleware.Service<
  GitHubOidcAuth,
  { provides: CurrentOidcRun; requires: never }
>()('@codetinder/api/github/GitHubOidcAuth', {
  requiredForClient: true,
  security: {
    bearer: HttpApiSecurity.bearer,
  },
  error: [coded(UnauthorizedError), coded(ForbiddenError)],
}) {}

export class GitHubRequestValidation extends HttpApiMiddleware.Service<GitHubRequestValidation>()(
  '@codetinder/api/github/RequestValidation',
  { error: coded(BadRequestError) },
) {}

// --- Auth ---

export const AuthMeSchema = Schema.Struct({
  userId: GitHubUserIdSchema,
  username: Schema.String,
  appInstallUrl: Schema.String,
});
export type AuthMe = typeof AuthMeSchema.Type;

export class GitHubAuthGroup extends HttpApiGroup.make('auth')
  .add(
    HttpApiEndpoint.get('me', '/me', {
      success: AuthMeSchema,
      error: [coded(UnauthorizedError)],
    }).middleware(GitHubSessionAuth),
    HttpApiEndpoint.post('logout', '/logout', {
      success: HttpApiSchema.NoContent,
      error: [coded(UnauthorizedError)],
    }),
  )
  .prefix('/auth') {}

// --- Repos & Setup ---

export const RepoSetupStateSchema = Schema.Literals(['NotAdded', 'SetupOpen', 'Ready', 'Removing']);
export type RepoSetupState = typeof RepoSetupStateSchema.Type;

export const RepoSummarySchema = Schema.Struct({
  id: GitHubProjectIdSchema,
  owner: Schema.String,
  name: Schema.String,
  fullName: Schema.String,
  htmlUrl: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  canManage: Schema.Boolean,
  setupState: RepoSetupStateSchema,
  setupPrUrl: Schema.optionalKey(Schema.String),
  removalPrUrl: Schema.optionalKey(Schema.String),
});
export type RepoSummary = typeof RepoSummarySchema.Type;

export const ListReposSuccessSchema = Schema.Struct({
  appInstallUrl: Schema.String,
  repos: Schema.Array(RepoSummarySchema),
});
export type ListReposSuccess = typeof ListReposSuccessSchema.Type;

export const RepoPrinciplesViewSchema = Schema.TaggedUnion({
  Parsed: {
    principles: PrinciplesSchema,
    docUrl: Schema.String,
  },
  Empty: {
    docUrl: Schema.String,
  },
  Missing: {},
  Unparseable: {
    message: Schema.String,
    docUrl: Schema.String,
  },
});
export type RepoPrinciplesView = typeof RepoPrinciplesViewSchema.Type;

export const RecentRoundSummarySchema = Schema.Struct({
  id: RoundIdSchema,
  prNumber: Schema.Int,
  symbol: Schema.String,
  file: Schema.String,
  cardCount: Schema.Int,
  createdAt: Schema.String,
});
export type RecentRoundSummary = typeof RecentRoundSummarySchema.Type;

export const RepoAgentAuthSummarySchema = Schema.Struct({
  agent: AgentNameSchema,
  updatedAt: Schema.String,
});
export type RepoAgentAuthSummary = typeof RepoAgentAuthSummarySchema.Type;

export const RepoDetailSuccessSchema = Schema.Struct({
  repo: RepoSummarySchema,
  principles: RepoPrinciplesViewSchema,
  recentRounds: Schema.Array(RecentRoundSummarySchema),
  agentAuth: Schema.optionalKey(RepoAgentAuthSummarySchema),
});
export type RepoDetailSuccess = typeof RepoDetailSuccessSchema.Type;

export const SetupFileViewSchema = Schema.Union([
  Schema.Struct({
    path: Schema.String,
    action: Schema.Literal('create'),
    content: Schema.String,
  }),
  Schema.Struct({
    path: Schema.String,
    action: Schema.Literal('update'),
    content: Schema.String,
    added: Schema.String,
    summary: Schema.String,
  }),
]);
export type SetupFileView = typeof SetupFileViewSchema.Type;

export const UntouchedFileViewSchema = Schema.Struct({
  path: Schema.String,
  reason: Schema.String,
  advice: Schema.String,
});

export const SetupPlanSuccessSchema = Schema.Struct({
  baseSha: CommitShaSchema,
  files: Schema.Array(SetupFileViewSchema),
  untouched: Schema.Array(UntouchedFileViewSchema),
  notices: Schema.Array(Schema.String),
});
export type SetupPlanSuccess = typeof SetupPlanSuccessSchema.Type;

export const ClosedSetupPrSchema = Schema.Struct({
  pullRequestNumber: Schema.Int,
  pullRequestUrl: Schema.String,
});
export type ClosedSetupPr = typeof ClosedSetupPrSchema.Type;

const repoParams = { owner: RepoSegmentSchema, repo: RepoSegmentSchema };

export class GitHubReposGroup extends HttpApiGroup.make('repos')
  .add(
    HttpApiEndpoint.get('list', '/', {
      success: ListReposSuccessSchema,
      error: [coded(UnauthorizedError), coded(UpstreamError)],
    }),
    HttpApiEndpoint.get('get', '/:owner/:repo', {
      params: repoParams,
      success: RepoDetailSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.get('setupPlan', '/:owner/:repo/setup-plan', {
      params: repoParams,
      success: SetupPlanSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('closeSetupPr', '/:owner/:repo/setup/close', {
      params: repoParams,
      success: ClosedSetupPrSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(ConflictError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.delete('clearAgentAuth', '/:owner/:repo/agent-auth', {
      params: repoParams,
      success: HttpApiSchema.NoContent,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }),
  )
  .middleware(GitHubSessionAuth)
  .prefix('/repos') {}

// --- Browser Rounds ---

export const GitHubLearnStateSchema = Schema.TaggedUnion({
  NotLearned: {},
  Learning: {
    askId: AskIdSchema,
    workflowRunUrl: Schema.optionalKey(Schema.String),
  },
  Learned: {
    deliveryUrl: Schema.optionalKey(Schema.String),
  },
  Unfinished: {
    askId: AskIdSchema,
    reason: Schema.Literals(['NotStarted', 'Stalled', 'Failed']),
    message: Schema.optionalKey(Schema.String),
    workflowRunUrl: Schema.optionalKey(Schema.String),
  },
});
export type GitHubLearnState = typeof GitHubLearnStateSchema.Type;

export const BrowserRoundDetailSchema = Schema.Struct({
  id: RoundIdSchema,
  projectId: GitHubProjectIdSchema,
  repoFullName: Schema.String,
  repoHtmlUrl: Schema.String,
  prNumber: Schema.Int,
  prUrl: Schema.String,
  headSha: CommitShaSchema,
  isPrHeadMoved: Schema.optionalKey(Schema.Boolean),
  round: RoundSchema,
  myVerdicts: VerdictsSchema,
  canSwipe: Schema.Boolean,
  learn: GitHubLearnStateSchema,
  createdAt: Schema.String,
});
export type BrowserRoundDetail = typeof BrowserRoundDetailSchema.Type;

export const SaveBrowserSwipesPayloadSchema = Schema.Struct({
  verdicts: VerdictsSchema,
});

export const TriggerDonePayloadSchema = Schema.Struct({
  verdicts: Schema.optionalKey(VerdictsSchema),
});

export const TriggerDoneSuccessSchema = Schema.Struct({
  askId: AskIdSchema,
  workflowRunUrl: Schema.optionalKey(Schema.String),
});
export type TriggerDoneSuccess = typeof TriggerDoneSuccessSchema.Type;

const roundParams = { id: RoundIdSchema };

export class GitHubBrowserRoundsGroup extends HttpApiGroup.make('rounds')
  .add(
    HttpApiEndpoint.get('getById', '/:id', {
      params: roundParams,
      success: BrowserRoundDetailSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.put('putSwipes', '/:id/swipes', {
      params: roundParams,
      payload: SaveBrowserSwipesPayloadSchema,
      success: HttpApiSchema.NoContent,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(BadRequestError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.get('getLearn', '/:id/learn', {
      params: roundParams,
      success: GitHubLearnStateSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('done', '/:id/done', {
      params: roundParams,
      payload: TriggerDonePayloadSchema,
      success: TriggerDoneSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(BadRequestError),
        coded(ConflictError),
        coded(UpstreamError),
      ],
    }),
  )
  .middleware(GitHubSessionAuth)
  .prefix('/rounds') {}

// --- CI (OIDC-authenticated) ---

export const CiEventSchema = Schema.Literals([
  'pull_request',
  'issue_comment',
  'workflow_dispatch',
]);
export type CiEvent = typeof CiEventSchema.Type;

export const CiClaimPayloadSchema = Schema.Struct({
  prNumber: Schema.optionalKey(Schema.Int),
  headSha: Schema.optionalKey(CommitShaSchema),
  runId: RunIdSchema,
  event: CiEventSchema,
  commentId: Schema.optionalKey(Schema.Int),
});
export type CiClaimPayload = typeof CiClaimPayloadSchema.Type;

export const CiClaimSuccessSchema = Schema.TaggedUnion({
  Claimed: {
    prNumber: Schema.Int,
    headSha: CommitShaSchema,
    baseBranch: Schema.String,
    headBranch: Schema.String,
    isFresh: Schema.Boolean,
    replacedRoundId: Schema.optionalKey(RoundIdSchema),
  },
  Skip: {
    reason: Schema.String,
  },
  Busy: {},
  Tried: {},
  HasRound: {
    roundId: RoundIdSchema,
  },
  QuotaExceeded: {
    message: Schema.String,
  },
});
export type CiClaimSuccess = typeof CiClaimSuccessSchema.Type;

export const CiEndClaimPayloadSchema = Schema.Struct({
  prNumber: Schema.Int,
  headSha: CommitShaSchema,
  runId: RunIdSchema,
});

export const CiQuestionsSuccessSchema = Schema.Struct({
  questions: Schema.Array(QuestionSchema),
});

export const CiCreateRoundPayloadSchema = Schema.Struct({
  prNumber: Schema.Int,
  headSha: CommitShaSchema,
  runId: RunIdSchema,
  round: RoundSchema,
  tone: Schema.Literals(['mischievous', 'plain']),
  eligibleCards: Schema.optionalKey(Schema.Int),
  testCommand: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_AGENT_TEST_COMMAND_LENGTH)),
  ),
});
export type CiCreateRoundPayload = typeof CiCreateRoundPayloadSchema.Type;

export const CiCreateRoundSuccessSchema = Schema.Struct({
  id: RoundIdSchema,
  url: Schema.String,
  commentUrl: Schema.optionalKey(Schema.String),
});
export type CiCreateRoundSuccess = typeof CiCreateRoundSuccessSchema.Type;

export const CiSkipRoundPayloadSchema = Schema.Struct({
  prNumber: Schema.Int,
  headSha: CommitShaSchema,
  runId: RunIdSchema,
  tone: Schema.Literals(['mischievous', 'plain']),
  reason: Schema.String,
  environment: Schema.optionalKey(EnvironmentFailureSchema),
});

export const CiDeveloperSwipesSchema = Schema.Struct({
  userId: GitHubUserIdSchema,
  username: Schema.String,
  verdicts: VerdictsSchema,
  updatedAt: Schema.String,
});
export type CiDeveloperSwipes = typeof CiDeveloperSwipesSchema.Type;

export const CiLearnStartPayloadSchema = Schema.Struct({
  roundId: RoundIdSchema,
  askId: AskIdSchema,
});

/** Of a merged pull request, the head is the commit it became on `baseBranch`. */
export const CiLearnStartSuccessSchema = Schema.Struct({
  round: RoundSchema,
  prNumber: Schema.Int,
  baseBranch: Schema.String,
  /** The branch `headSha` is on. */
  headBranch: Schema.String,
  headSha: CommitShaSchema,
  /** `headSha`, unless the pull request got new commits after the round. */
  roundHeadSha: CommitShaSchema,
  /** Once merged, what to compare `headSha` with: `baseBranch` has the change itself. */
  baseSha: Schema.optionalKey(CommitShaSchema),
  changedFiles: Schema.Array(Schema.String),
  swipes: Schema.Array(CiDeveloperSwipesSchema),
  evidence: Schema.Array(PrincipleEvidenceSchema),
});
export type CiLearnStartSuccess = typeof CiLearnStartSuccessSchema.Type;

const RuleViewSchema = Schema.Struct({
  id: Schema.String,
  section: SectionSchema,
  strength: StrengthSchema,
  statement: Schema.String,
  parentId: Schema.optionalKey(Schema.String),
});

export const PrincipleChangeSchema = Schema.TaggedUnion({
  Added: { principle: RuleViewSchema },
  Narrowed: { principle: RuleViewSchema, exception: RuleViewSchema },
  Strengthened: { principle: RuleViewSchema },
  Weakened: { principle: RuleViewSchema },
  Moved: { principle: RuleViewSchema },
  Reworded: { principle: RuleViewSchema },
  Dropped: { principle: RuleViewSchema },
});

export const PrinciplesUpdateSchema = Schema.TaggedUnion({
  Learned: { changes: Schema.Array(PrincipleChangeSchema) },
  Reformatted: { changes: Schema.Array(PrincipleChangeSchema) },
  Converted: { principles: PrinciplesSchema },
});

export const WrittenRuleUpdateSchema = Schema.TaggedUnion({
  Updated: { edit: WrittenRuleEditSchema },
  Skipped: { edit: WrittenRuleEditSchema, reason: Schema.String },
});

export const RewriteOutcomeSchema = Schema.TaggedUnion({
  Applied: {
    summary: Schema.String,
    files: Schema.Array(Schema.String),
    testCommand: Schema.optionalKey(Schema.String),
  },
  Unchanged: {},
  Dropped: {
    reason: Schema.String,
    environment: Schema.optionalKey(EnvironmentFailureSchema),
  },
});

export const FilePatchSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  content: Schema.String,
});

export const CiLearnProposePayloadSchema = Schema.Struct({
  roundId: RoundIdSchema,
  askId: AskIdSchema,
  headSha: CommitShaSchema,
  tone: Schema.Literals(['mischievous', 'plain']),
  proposalMode: Schema.Literals(['pull-request', 'merge-request', 'push']),
  principlesDoc: Schema.String,
  principles: PrinciplesUpdateSchema,
  skipped: Schema.Array(SkippedOperationSchema),
  writtenRuleUpdates: Schema.Array(WrittenRuleUpdateSchema),
  writtenRuleFiles: Schema.Array(FilePatchSchema),
  rewrite: RewriteOutcomeSchema,
  rewrittenFiles: Schema.Array(FilePatchSchema),
});
export type CiLearnProposePayload = typeof CiLearnProposePayloadSchema.Type;

export const GitHubDeliverySchema = Schema.TaggedUnion({
  PullRequest: { number: Schema.Int, url: Schema.String },
  Pushed: { sha: CommitShaSchema },
});
export type GitHubDelivery = typeof GitHubDeliverySchema.Type;

export const CiLearnProposeSuccessSchema = Schema.Struct({
  delivery: GitHubDeliverySchema,
  commentUrl: Schema.optionalKey(Schema.String),
});
export type CiLearnProposeSuccess = typeof CiLearnProposeSuccessSchema.Type;

export const CiLearnReportPayloadSchema = Schema.Struct({
  roundId: RoundIdSchema,
  askId: AskIdSchema,
  outcome: Schema.Literals(['Finished', 'Failed']),
  message: Schema.optionalKey(Schema.String),
});

export const CiAgentAuthSuccessSchema = Schema.Struct({
  projectId: GitHubProjectIdSchema,
  agent: AgentNameSchema,
  epoch: AgentAuthEpochSchema,
  generation: AgentAuthGenerationSchema,
  ciphertext: AgentAuthCiphertextSchema,
  updatedAt: Schema.String,
});
export type CiAgentAuthSuccess = typeof CiAgentAuthSuccessSchema.Type;

export const CiRotateAgentAuthPayloadSchema = Schema.Struct({
  agent: AgentNameSchema,
  epoch: AgentAuthEpochSchema,
  expectedGeneration: AgentAuthGenerationSchema,
  ciphertext: AgentAuthCiphertextSchema,
});
export type CiRotateAgentAuthPayload = typeof CiRotateAgentAuthPayloadSchema.Type;

export const CiRotateAgentAuthSuccessSchema = Schema.Struct({
  generation: AgentAuthGenerationSchema,
});
export type CiRotateAgentAuthSuccess = typeof CiRotateAgentAuthSuccessSchema.Type;

export const CliAuthCreateRequestPayloadSchema = Schema.Struct({
  repoFullName: GitHubRepoFullNameSchema,
  agent: AgentNameSchema,
  mode: AgentAuthModeSchema,
  epoch: AgentAuthEpochSchema,
  ciphertext: AgentAuthCiphertextSchema,
});
export type CliAuthCreateRequestPayload = typeof CliAuthCreateRequestPayloadSchema.Type;

export const CliAuthCreateRequestSuccessSchema = Schema.Struct({
  id: AgentAuthRequestIdSchema,
  approveUrl: Schema.String,
  userCode: AgentAuthUserCodeSchema,
  pollToken: AgentAuthPollTokenSchema,
  expiresAt: Schema.String,
});
export type CliAuthCreateRequestSuccess = typeof CliAuthCreateRequestSuccessSchema.Type;

export const CliAuthRequestStatusSuccessSchema = Schema.Struct({
  status: AgentAuthRequestStatusSchema,
});
export type CliAuthRequestStatusSuccess = typeof CliAuthRequestStatusSuccessSchema.Type;

export const CliAuthRequestDetailSchema = Schema.Struct({
  id: AgentAuthRequestIdSchema,
  repoFullName: Schema.String,
  repoHtmlUrl: Schema.String,
  agent: AgentNameSchema,
  mode: AgentAuthModeSchema,
  userCode: AgentAuthUserCodeSchema,
  status: AgentAuthRequestStatusSchema,
  expiresAt: Schema.String,
  existingAgent: Schema.optionalKey(AgentNameSchema),
  isAppInstalled: Schema.Boolean,
  appInstallUrl: Schema.String,
});
export type CliAuthRequestDetail = typeof CliAuthRequestDetailSchema.Type;

export const CliAuthRequestDecisionSuccessSchema = Schema.Struct({
  status: Schema.Literals(['approved', 'rejected']),
});
export type CliAuthRequestDecisionSuccess = typeof CliAuthRequestDecisionSuccessSchema.Type;

const cliAuthRequestParams = { id: AgentAuthRequestIdSchema };

export class GitHubCliAuthGroup extends HttpApiGroup.make('cliAuth')
  .add(
    HttpApiEndpoint.post('createRequest', '/requests', {
      payload: CliAuthCreateRequestPayloadSchema,
      success: CliAuthCreateRequestSuccessSchema,
      error: [coded(BadRequestError), coded(PayloadTooLargeError), coded(RateLimitedError)],
    }),
    HttpApiEndpoint.get('getRequestStatus', '/requests/:id/status', {
      params: cliAuthRequestParams,
      headers: { authorization: Schema.optionalKey(Schema.String) },
      success: CliAuthRequestStatusSuccessSchema,
      error: [coded(NotFoundError)],
    }),
    HttpApiEndpoint.get('getRequest', '/requests/:id', {
      params: cliAuthRequestParams,
      success: CliAuthRequestDetailSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(UpstreamError),
      ],
    }).middleware(GitHubSessionAuth),
    HttpApiEndpoint.post('approveRequest', '/requests/:id/approve', {
      params: cliAuthRequestParams,
      success: CliAuthRequestDecisionSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(ConflictError),
        coded(UpstreamError),
      ],
    }).middleware(GitHubSessionAuth),
    HttpApiEndpoint.post('rejectRequest', '/requests/:id/reject', {
      params: cliAuthRequestParams,
      success: CliAuthRequestDecisionSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(ConflictError),
        coded(UpstreamError),
      ],
    }).middleware(GitHubSessionAuth),
  )
  .prefix('/cli/agent-auth') {}

export class GitHubCiGroup extends HttpApiGroup.make('ci')
  .add(
    HttpApiEndpoint.post('claim', '/claims', {
      payload: CiClaimPayloadSchema,
      success: CiClaimSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(RateLimitedError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('endClaim', '/claims/end', {
      payload: CiEndClaimPayloadSchema,
      success: HttpApiSchema.NoContent,
      error: [coded(UnauthorizedError), coded(ForbiddenError)],
    }),
    HttpApiEndpoint.get('questions', '/questions', {
      success: CiQuestionsSuccessSchema,
      error: [coded(UnauthorizedError), coded(ForbiddenError)],
    }),
    HttpApiEndpoint.post('createRound', '/rounds', {
      payload: CiCreateRoundPayloadSchema,
      success: CiCreateRoundSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(ConflictError),
        coded(PayloadTooLargeError),
        coded(RateLimitedError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('skipRound', '/rounds/skip', {
      payload: CiSkipRoundPayloadSchema,
      success: HttpApiSchema.NoContent,
      error: [coded(UnauthorizedError), coded(ForbiddenError), coded(UpstreamError)],
    }),
    HttpApiEndpoint.post('startLearn', '/learn/start', {
      payload: CiLearnStartPayloadSchema,
      success: CiLearnStartSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(ConflictError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('proposeLearn', '/learn/propose', {
      payload: CiLearnProposePayloadSchema,
      success: CiLearnProposeSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(BadRequestError),
        coded(ConflictError),
        coded(PayloadTooLargeError),
        coded(UpstreamError),
      ],
    }),
    HttpApiEndpoint.post('reportLearn', '/learn/report', {
      payload: CiLearnReportPayloadSchema,
      success: HttpApiSchema.NoContent,
      error: [coded(UnauthorizedError), coded(ForbiddenError), coded(NotFoundError)],
    }),
    HttpApiEndpoint.get('getAgentAuth', '/agent-auth', {
      success: CiAgentAuthSuccessSchema,
      error: [coded(UnauthorizedError), coded(ForbiddenError), coded(NotFoundError)],
    }),
    HttpApiEndpoint.put('rotateAgentAuth', '/agent-auth', {
      payload: CiRotateAgentAuthPayloadSchema,
      success: CiRotateAgentAuthSuccessSchema,
      error: [
        coded(UnauthorizedError),
        coded(ForbiddenError),
        coded(NotFoundError),
        coded(BadRequestError),
        coded(ConflictError),
        coded(PayloadTooLargeError),
      ],
    }),
  )
  .middleware(GitHubOidcAuth)
  .prefix('/ci') {}

export class GitHubApi extends HttpApi.make('codetinder-github')
  .add(GitHubAuthGroup)
  .add(GitHubReposGroup)
  .add(GitHubBrowserRoundsGroup)
  .add(GitHubCliAuthGroup)
  .add(GitHubCiGroup)
  .middleware(GitHubRequestValidation)
  .prefix('/api') {}
