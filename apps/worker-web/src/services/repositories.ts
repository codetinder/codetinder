// Who may reach which repository, asked of GitHub on every request: CodeTinder keeps no copy of it.
import {
  ForbiddenError,
  type GitHubProjectId,
  NotFoundError,
  type OidcRun,
  type SessionUser,
  type UnauthorizedError,
  type UpstreamError,
} from '@codetinder/api/github';
import { GitHubApp, GitHubClient, type RepoAccess, type UserRepo } from '@codetinder/github';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import type * as Redacted from 'effect/Redacted';
import { asAppCall, asUserCall } from './upstream';

export const toProjectId = (repositoryId: number): GitHubProjectId => `gh:${repositoryId}`;

const repositoryIdOf = (projectId: GitHubProjectId) => Number(projectId.slice('gh:'.length));

/** Fails for a user who may read the repository and not push to it. */
export const requireWrite = ({ canWrite, fullName }: UserRepo) =>
  canWrite
    ? Effect.void
    : Effect.fail(
        new ForbiddenError({ message: `This needs write access to ${fullName} on GitHub.` }),
      );

type AccessError = NotFoundError | UnauthorizedError | UpstreamError;

export class Repositories extends Context.Service<
  Repositories,
  {
    /** The repository as the user sees it; one they can't see is as good as missing. */
    readonly findForUser: (repository: {
      readonly user: SessionUser;
      readonly owner: string;
      readonly repo: string;
    }) => Effect.Effect<UserRepo, AccessError>;
    /** As `findForUser`, and None in place of the error, for a caller with its own words for it. */
    readonly findByIdForUser: (repository: {
      readonly user: SessionUser;
      readonly projectId: GitHubProjectId;
    }) => Effect.Effect<Option.Option<UserRepo>, UnauthorizedError | UpstreamError>;
    /** Whether `codetinder[bot]` has an active installation on this repository. */
    readonly isInstalled: (
      repository: Pick<UserRepo, 'owner' | 'name'>,
    ) => Effect.Effect<boolean, UpstreamError>;
    /** A token for `codetinder[bot]` on this one repository. None where the app isn't installed. */
    readonly appToken: (
      repository: Pick<UserRepo, 'id' | 'owner' | 'name'>,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, UpstreamError>;
    /** The app's access to a workflow run's own repository. */
    readonly accessForRun: (
      run: OidcRun,
    ) => Effect.Effect<RepoAccess, ForbiddenError | UpstreamError>;
  }
>()('@codetinder/worker-web/services/Repositories') {
  static readonly layer = Layer.effect(
    Repositories,
    Effect.gen(function* () {
      const app = yield* GitHubApp;
      const github = yield* GitHubClient;

      const isInstalled = Effect.fn('Repositories.isInstalled')(function* ({
        owner,
        name,
      }: Pick<UserRepo, 'owner' | 'name'>) {
        const installation = yield* asAppCall(app.getRepoInstallation({ owner, repo: name }));
        return Option.isSome(installation);
      });

      const appToken = Effect.fn('Repositories.appToken')(function* ({
        id,
        owner,
        name,
      }: Pick<UserRepo, 'id' | 'owner' | 'name'>) {
        const installation = yield* asAppCall(app.getRepoInstallation({ owner, repo: name }));
        if (Option.isNone(installation)) return Option.none();
        return Option.some(
          yield* asAppCall(app.mintInstallationToken({ ...installation.value, repositoryId: id })),
        );
      });

      return Repositories.of({
        findForUser: Effect.fn('Repositories.findForUser')(function* ({ user, owner, repo }) {
          const found = yield* asUserCall(
            github.getRepoForUser({ token: user.accessToken, owner, repo }),
          );
          if (Option.isNone(found) || !found.value.canRead) {
            return yield* new NotFoundError({
              message: `There is no ${owner}/${repo} that you can see on GitHub.`,
            });
          }
          return found.value;
        }),
        findByIdForUser: Effect.fn('Repositories.findByIdForUser')(function* ({ user, projectId }) {
          const found = yield* asUserCall(
            github.getRepoByIdForUser({
              token: user.accessToken,
              repositoryId: repositoryIdOf(projectId),
            }),
          );
          return Option.filter(found, ({ canRead }) => canRead);
        }),
        isInstalled,
        appToken,
        accessForRun: Effect.fn('Repositories.accessForRun')(function* ({
          repositoryId,
          owner,
          repo,
          fullName,
        }) {
          const token = yield* appToken({ id: repositoryId, owner, name: repo });
          if (Option.isNone(token)) {
            return yield* new ForbiddenError({
              message: `CodeTinder's GitHub App isn't installed on ${fullName}.`,
            });
          }
          return { token: token.value, owner, repo };
        }),
      });
    }),
  );
}
