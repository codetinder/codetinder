// A repository's CodeTinder setup: how far it is, what adding it would change, closing a setup pull
// request, and clearing what is stored for its key. The pull requests that add or remove its workflow
// are opened by their people.
import {
  type ClosedSetupPr,
  ConflictError,
  type ForbiddenError,
  type ListReposSuccess,
  NotFoundError,
  type RepoAgentAuthSummary,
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
  SETUP_PR_BRANCH,
  setupGitHubPlan,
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
  agentAuth?: RepoAgentAuthSummary,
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
  ...(agentAuth !== undefined && { agentAuth }),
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
    readonly closeSetupPr: (
      request: RepoRequest,
    ) => Effect.Effect<ClosedSetupPr, ManageError | ConflictError>;
    /** Needs no app install: someone who has removed the app may still wipe what is stored. */
    readonly clearAgentAuth: (request: RepoRequest) => Effect.Effect<void, ManageError>;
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

      const notInstalledError = (fullName: string) =>
        new NotFoundError({
          message: `CodeTinder's GitHub App isn't installed on ${fullName}. Install it at ${appInstallUrl}.`,
        });

      const requireInstalled = Effect.fnUntraced(function* (repo: UserRepo) {
        const token = yield* repositories.appToken(repo);
        if (Option.isNone(token)) return yield* notInstalledError(repo.fullName);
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

      return Setup.of({
        listRepos: Effect.fn('Setup.listRepos')(function* ({ accessToken: token }) {
          const all = yield* asUserCall(github.listUserInstallationsAndRepos(token));
          const repos = all.filter(({ canRead }) => canRead);
          const [progress, authSummaries] = yield* Effect.all(
            [
              asUserCall(github.getSetupProgress({ token, repos })),
              agentAuth.listSummaries(repos.map(({ id }) => toProjectId(id))),
            ],
            { concurrency: 'unbounded' },
          );
          return {
            appInstallUrl,
            repos: repos.map(repo =>
              toSummary(repo, progress.get(repo.id), authSummaries.get(toProjectId(repo.id))),
            ),
          };
        }),

        getRepo: Effect.fn('Setup.getRepo')(function* (request) {
          const repo = yield* repositories.findForUser(request);
          const { accessToken: token } = request.user;
          const projectId = toProjectId(repo.id);
          const [, reads] = yield* Effect.all(
            [
              repositories.isInstalled(repo).pipe(
                Effect.filterOrFail(
                  isAppInstalled => isAppInstalled,
                  () => notInstalledError(repo.fullName),
                ),
              ),
              // Keep the app-installation 404 authoritative if a user-token read fails on an uninstalled repo.
              Effect.result(
                Effect.all(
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
                    store.listRounds(projectId, RECENT_ROUNDS),
                    agentAuth.getSummary(projectId),
                  ],
                  { concurrency: 'unbounded' },
                ),
              ),
            ],
            { concurrency: 'unbounded' },
          );
          if (Result.isFailure(reads)) return yield* reads.failure;
          const [progress, principles, recentRounds, storedAuth] = reads.success;
          return {
            repo: toSummary(repo, progress.get(repo.id), Option.getOrUndefined(storedAuth)),
            principles: principlesView(
              principles,
              `${repo.htmlUrl}/blob/${repo.defaultBranch}/${PRINCIPLES_PATH}`,
            ),
            recentRounds: recentRounds.map(({ createdAt, ...round }) => ({
              ...round,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(createdAt)),
            })),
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

        closeSetupPr: Effect.fn('Setup.closeSetupPr')(function* (request) {
          const { repo, access } = yield* manage(request);
          const open = yield* asAppCall(
            github.findOpenPrByBranch({ ...access, headBranch: SETUP_PR_BRANCH }),
          );
          if (Option.isNone(open)) {
            return yield* new ConflictError({
              message: `No open setup pull request was found on ${repo.fullName}. It may already be closed or merged.`,
            });
          }
          const { number, url } = open.value;
          yield* asAppCall(github.closePullRequest({ ...access, prNumber: number }));
          return { pullRequestNumber: number, pullRequestUrl: url };
        }),

        clearAgentAuth: Effect.fn('Setup.clearAgentAuth')(function* (request) {
          const repo = yield* repositories.findForUser(request);
          yield* requireWrite(repo);
          yield* agentAuth.clearEncryptedRepoData({
            projectId: toProjectId(repo.id),
            repoFullName: repo.fullName,
          });
        }),
      });
    }),
  );
}
