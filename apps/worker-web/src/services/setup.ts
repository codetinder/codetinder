// Adding CodeTinder to a repository and removing it, each a pull request the repository's people merge.
import {
  ConflictError,
  type ForbiddenError,
  type ListReposSuccess,
  NotFoundError,
  type PullRequestResult,
  type RemovalResult,
  type RepoDetailSuccess,
  type RepoPrinciplesView,
  type RepoSetupState,
  type RepoSummary,
  type SessionUser,
  type SetupPlanSuccess,
  type UnauthorizedError,
  type UpstreamError,
} from '@codetinder/api/github';
import {
  AGENT_INSTRUCTION_FILES,
  CODETINDER_WORKFLOW_PATH,
  guessToolchain,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  parsePrinciplesDoc,
  REMOVAL_PR_BRANCH,
  REMOVAL_PR_TITLE,
  removalGitHubPlan,
  removalPullRequestDescription,
  SETUP_PR_BRANCH,
  SETUP_PR_TITLE,
  setupGitHubPlan,
  setupPullRequestDescription,
} from '@codetinder/core';
import {
  GitHubClient,
  type RepoAccess,
  type RepoFileRead,
  type SetupProgress,
  type UserRepo,
} from '@codetinder/github';
import * as Context from 'effect/Context';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import { AppInstallUrlConfig } from '../platform/config';
import { AgentAuth } from './agent-auth';
import { Repositories, requireWrite, toProjectId } from './repositories';
import { RoundStore } from './round-store';
import { asAppCall, asUserCall } from './upstream';

const RECENT_ROUNDS = 20;

const setupStateOf = ({ hasWorkflow, setupPrUrl, removalPrUrl }: SetupProgress): RepoSetupState => {
  if (hasWorkflow) return removalPrUrl === undefined ? 'Ready' : 'Removing';
  return setupPrUrl === undefined ? 'NotAdded' : 'SetupOpen';
};

const NOTHING_SET_UP: SetupProgress = {
  hasWorkflow: false,
  setupPrUrl: undefined,
  removalPrUrl: undefined,
};

const toSummary = (
  { id, owner, name, fullName, htmlUrl, defaultBranch, isPrivate, canWrite }: UserRepo,
  progress: SetupProgress = NOTHING_SET_UP,
): RepoSummary => ({
  id: toProjectId(id),
  owner,
  name,
  fullName,
  htmlUrl,
  defaultBranch,
  isPrivate,
  canManage: canWrite,
  setupState: setupStateOf(progress),
  ...(progress.setupPrUrl === undefined ? {} : { setupPrUrl: progress.setupPrUrl }),
  ...(progress.removalPrUrl === undefined ? {} : { removalPrUrl: progress.removalPrUrl }),
});

const principlesView = (file: RepoFileRead, docUrl: string): RepoPrinciplesView => {
  if (file._tag === 'Missing') return { _tag: 'Missing' };
  if (file._tag !== 'Text') {
    const message =
      file._tag === 'Symlink' ? 'The file is a symlink.' : "The file isn't UTF-8 text.";
    return { _tag: 'Unparseable', message, docUrl };
  }
  const parsed = parsePrinciplesDoc(file.content);
  if (Result.isFailure(parsed)) {
    const { line, message } = parsed.failure;
    return { _tag: 'Unparseable', message: `Line ${line}: ${message}`, docUrl };
  }
  return parsed.success.length === 0
    ? { _tag: 'Empty', docUrl }
    : { _tag: 'Parsed', principles: parsed.success, docUrl };
};

type RepoRequest = {
  readonly user: SessionUser;
  readonly owner: string;
  readonly repo: string;
};

type ReadError = NotFoundError | UnauthorizedError | UpstreamError;
type ManageError = ReadError | ForbiddenError;

export class Setup extends Context.Service<
  Setup,
  {
    readonly listRepos: (
      user: SessionUser,
    ) => Effect.Effect<ListReposSuccess, UnauthorizedError | UpstreamError>;
    readonly getRepo: (request: RepoRequest) => Effect.Effect<RepoDetailSuccess, ReadError>;
    readonly plan: (request: RepoRequest) => Effect.Effect<SetupPlanSuccess, ManageError>;
    /** Opens the setup PR, or answers with the open one, which its people may have edited. */
    readonly openSetupPr: (
      request: RepoRequest & {
        /** The commit the plan the user saw was made from. */
        readonly baseSha: string | undefined;
      },
    ) => Effect.Effect<PullRequestResult, ManageError | ConflictError>;
    readonly openRemovalPr: (
      request: RepoRequest,
    ) => Effect.Effect<RemovalResult, ManageError | ConflictError>;
  }
>()('@codetinder/worker-web/services/Setup') {
  static readonly layer = Layer.effect(
    Setup,
    Effect.gen(function* () {
      const github = yield* GitHubClient;
      const repositories = yield* Repositories;
      const store = yield* RoundStore;
      const agentAuth = yield* AgentAuth;
      const appInstallUrl = yield* AppInstallUrlConfig;

      const requireInstalled = Effect.fnUntraced(function* (repo: UserRepo) {
        const token = yield* repositories.appToken(repo);
        if (Option.isNone(token)) {
          return yield* new NotFoundError({
            message: `CodeTinder's GitHub App isn't installed on ${repo.fullName}. Install it at ${appInstallUrl}.`,
          });
        }
        return token.value;
      });

      /** The repository, and the app's access to it, for a user who may manage it. */
      const manage = Effect.fnUntraced(function* (request: RepoRequest) {
        const repo = yield* repositories.findForUser(request);
        yield* requireWrite(repo);
        const token = yield* requireInstalled(repo);
        const access: RepoAccess = { token, owner: repo.owner, repo: repo.name };
        return { repo, access };
      });

      const readDefaultBranch = Effect.fnUntraced(function* (repo: UserRepo, access: RepoAccess) {
        const meta = yield* asAppCall(github.getRepoMeta(access));
        if (Option.isNone(meta)) {
          return yield* new NotFoundError({
            message: `${repo.fullName} has no commits yet. Push one, then add CodeTinder.`,
          });
        }
        return meta.value;
      });

      const planAt = Effect.fnUntraced(function* (
        access: RepoAccess,
        { baseSha, rootFiles }: { readonly baseSha: string; readonly rootFiles: readonly string[] },
      ) {
        const read = (path: string) =>
          asAppCall(github.readFile({ ...access, path, ref: baseSha }));
        const [existingWorkflow, existingConfig, existingPrinciples, ...instructions] =
          yield* Effect.all(
            [
              read(CODETINDER_WORKFLOW_PATH),
              read(PROJECT_CONFIG_PATH),
              read(PRINCIPLES_PATH),
              ...AGENT_INSTRUCTION_FILES.map(path =>
                read(path).pipe(Effect.map(file => ({ path, file }))),
              ),
            ],
            { concurrency: 5 },
          );
        return setupGitHubPlan({
          toolchain: guessToolchain(rootFiles),
          existingWorkflow,
          existingConfig,
          existingPrinciples,
          agentInstructions: instructions.flatMap(({ path, file }) =>
            file._tag === 'Missing' ? [] : [{ path, file }],
          ),
        });
      });

      const findOpen = (access: RepoAccess, headBranch: string) =>
        asAppCall(github.findOpenPrByBranch({ ...access, headBranch })).pipe(
          Effect.map(
            Option.map(({ number, url }) => ({
              pullRequestNumber: number,
              pullRequestUrl: url,
              isExisting: true,
            })),
          ),
        );

      const openPr = Effect.fnUntraced(
        function* (proposal: Parameters<GitHubClient['Service']['createBranchAndCommitAndPr']>[0]) {
          const { number, url, isExisting } = yield* github.createBranchAndCommitAndPr(proposal);
          return { pullRequestNumber: number, pullRequestUrl: url, isExisting };
        },
        // The plan leaves symlinks alone, so this is a directory where a file would go.
        Effect.catchTag(
          'NotRegularFileError',
          ({ path }) => new ConflictError({ message: `${path} isn't a regular file.` }),
        ),
        asAppCall,
      );

      return Setup.of({
        listRepos: Effect.fn('Setup.listRepos')(function* ({ accessToken: token }) {
          const all = yield* asUserCall(github.listUserInstallationsAndRepos(token));
          const repos = all.filter(({ canRead }) => canRead);
          const progress = yield* asUserCall(github.getSetupProgress({ token, repos }));
          return {
            appInstallUrl,
            repos: repos.map(repo => toSummary(repo, progress.get(repo.id))),
          };
        }),

        getRepo: Effect.fn('Setup.getRepo')(function* (request) {
          const repo = yield* repositories.findForUser(request);
          yield* requireInstalled(repo);
          const { accessToken: token } = request.user;
          const [progress, principles, recentRounds, storedAuth] = yield* Effect.all(
            [
              asUserCall(github.getSetupProgress({ token, repos: [repo] })),
              asUserCall(
                github.readFile({
                  token,
                  owner: repo.owner,
                  repo: repo.name,
                  path: PRINCIPLES_PATH,
                  ref: repo.defaultBranch,
                }),
              ),
              store.listRounds(toProjectId(repo.id), RECENT_ROUNDS),
              agentAuth.getSummary(toProjectId(repo.id)),
            ],
            { concurrency: 'unbounded' },
          );
          return {
            repo: toSummary(repo, progress.get(repo.id)),
            principles: principlesView(
              principles,
              `${repo.htmlUrl}/blob/${repo.defaultBranch}/${PRINCIPLES_PATH}`,
            ),
            recentRounds: recentRounds.map(({ createdAt, ...round }) => ({
              ...round,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(createdAt)),
            })),
            ...(Option.isSome(storedAuth) ? { agentAuth: storedAuth.value } : {}),
          };
        }),

        plan: Effect.fn('Setup.plan')(function* (request) {
          const { repo, access } = yield* manage(request);
          const defaultBranch = yield* readDefaultBranch(repo, access);
          return {
            baseSha: defaultBranch.baseSha,
            ...(yield* planAt(access, defaultBranch)),
          };
        }),

        openSetupPr: Effect.fn('Setup.openSetupPr')(function* ({ baseSha: seenSha, ...request }) {
          const { repo, access } = yield* manage(request);
          const open = yield* findOpen(access, SETUP_PR_BRANCH);
          if (Option.isSome(open)) return open.value;
          const defaultBranch = yield* readDefaultBranch(repo, access);
          if (seenSha !== undefined && seenSha !== defaultBranch.baseSha) {
            return yield* new ConflictError({
              message: `${defaultBranch.defaultBranch} has moved since you saw this plan. Look at it again.`,
            });
          }
          const plan = yield* planAt(access, defaultBranch);
          if (plan.files.length === 0) {
            return yield* new ConflictError({ message: `${repo.fullName} is already set up.` });
          }
          return yield* openPr({
            ...access,
            branch: SETUP_PR_BRANCH,
            base: defaultBranch.defaultBranch,
            parentSha: defaultBranch.baseSha,
            message: SETUP_PR_TITLE,
            title: SETUP_PR_TITLE,
            body: setupPullRequestDescription(plan),
            files: plan.files.map(({ path, content }) => ({ path, content })),
          });
        }),

        openRemovalPr: Effect.fn('Setup.openRemovalPr')(function* (request) {
          const { repo, access } = yield* manage(request);
          const openSetup = yield* findOpen(access, SETUP_PR_BRANCH);
          if (Option.isSome(openSetup)) {
            yield* asAppCall(
              github.closePullRequest({ ...access, prNumber: openSetup.value.pullRequestNumber }),
            );
          }
          const openRemoval = yield* findOpen(access, REMOVAL_PR_BRANCH);
          if (Option.isSome(openRemoval)) {
            return { _tag: 'OpenedRemovalPr', ...openRemoval.value } satisfies RemovalResult;
          }
          const { defaultBranch, baseSha } = yield* readDefaultBranch(repo, access);
          const isThere = (path: string) =>
            asAppCall(github.readFile({ ...access, path, ref: baseSha })).pipe(
              Effect.map(({ _tag }) => _tag !== 'Missing'),
            );
          const plan = removalGitHubPlan({
            hasWorkflow: yield* isThere(CODETINDER_WORKFLOW_PATH),
            hasConfig: yield* isThere(PROJECT_CONFIG_PATH),
          });
          if (plan.filesToDelete.length === 0) {
            if (Option.isSome(openSetup)) {
              return {
                _tag: 'ClosedSetupPr',
                pullRequestNumber: openSetup.value.pullRequestNumber,
                pullRequestUrl: openSetup.value.pullRequestUrl,
              } satisfies RemovalResult;
            }
            return yield* new ConflictError({
              message: `There is nothing of CodeTinder's to remove from ${repo.fullName}.`,
            });
          }
          const opened = yield* openPr({
            ...access,
            branch: REMOVAL_PR_BRANCH,
            base: defaultBranch,
            parentSha: baseSha,
            message: REMOVAL_PR_TITLE,
            title: REMOVAL_PR_TITLE,
            body: removalPullRequestDescription(plan),
            files: [],
            deletions: plan.filesToDelete,
          });
          return { _tag: 'OpenedRemovalPr', ...opened } satisfies RemovalResult;
        }),
      });
    }),
  );
}
