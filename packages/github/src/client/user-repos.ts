import { CODETINDER_WORKFLOW_PATH, REMOVAL_PR_BRANCH, SETUP_PR_BRANCH } from '@codetinder/core';
import * as Arr from 'effect/Array';
import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';
import type * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import {
  type GitHubApi,
  type GitHubError,
  GitHubUnavailableError,
  missingAsNone,
  type RepoAccess,
  repoPath,
} from '../api';

const RepoSchema = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  owner: Schema.Struct({ login: Schema.String }),
  html_url: Schema.String,
  default_branch: Schema.String,
  private: Schema.Boolean,
  permissions: Schema.optionalKey(
    Schema.Struct({
      admin: Schema.optionalKey(Schema.Boolean),
      maintain: Schema.optionalKey(Schema.Boolean),
      push: Schema.optionalKey(Schema.Boolean),
      pull: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

/** A repository as one signed-in user sees it. */
export type UserRepo = {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly htmlUrl: string;
  readonly defaultBranch: string;
  readonly isPrivate: boolean;
  readonly canRead: boolean;
  /** Push, maintain or admin: may swipe, press Done and manage CodeTinder. */
  readonly canWrite: boolean;
};

const toUserRepo = ({
  id,
  name,
  owner: { login: owner },
  html_url: htmlUrl,
  default_branch: defaultBranch,
  private: isPrivate,
  permissions,
}: typeof RepoSchema.Type): UserRepo => ({
  id,
  owner,
  name,
  fullName: `${owner}/${name}`,
  htmlUrl,
  defaultBranch,
  isPrivate,
  canRead: permissions?.pull === true,
  canWrite:
    permissions?.push === true || permissions?.maintain === true || permissions?.admin === true,
});

const InstallationsPageSchema = Schema.Struct({
  installations: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      suspended_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});
const RepositoriesPageSchema = Schema.Struct({ repositories: Schema.Array(RepoSchema) });

/** How far CodeTinder's setup has come on a repository's default branch and in its own PRs. */
export type SetupProgress = {
  readonly hasWorkflow: boolean;
  readonly setupPrUrl: string | undefined;
  readonly removalPrUrl: string | undefined;
};

const OpenPrsSchema = Schema.Struct({
  nodes: Schema.Array(
    Schema.NullOr(Schema.Struct({ url: Schema.String, isCrossRepository: Schema.Boolean })),
  ),
});
const SetupProgressAnswerSchema = Schema.Struct({
  data: Schema.NullOr(
    Schema.Record(
      Schema.String,
      Schema.NullOr(
        Schema.Struct({
          workflow: Schema.NullOr(Schema.Struct({ __typename: Schema.String })),
          setup: OpenPrsSchema,
          removal: OpenPrsSchema,
        }),
      ),
    ),
  ),
});

const REPOS_PER_QUERY = 40;

// A fork's branch can have the same name, so each PR says whether it crosses repositories.
const openPrs = (branch: string) =>
  `pullRequests(headRefName: ${JSON.stringify(branch)}, states: OPEN, first: 20) { nodes { url isCrossRepository } }`;

const setupProgressQuery = (repoCount: number) => {
  const indexes = Array.from({ length: repoCount }, (_repo, index) => index);
  return `query(${indexes.map(index => `$owner${index}: String!, $name${index}: String!`).join(', ')}) {
${indexes.map(index => `  repo${index}: repository(owner: $owner${index}, name: $name${index}) { ...Setup }`).join('\n')}
}
fragment Setup on Repository {
  workflow: object(expression: ${JSON.stringify(`HEAD:${CODETINDER_WORKFLOW_PATH}`)}) { __typename }
  setup: ${openPrs(SETUP_PR_BRANCH)}
  removal: ${openPrs(REMOVAL_PR_BRANCH)}
}`;
};

const ownPrUrl = ({ nodes }: typeof OpenPrsSchema.Type) =>
  nodes.find(pullRequest => pullRequest?.isCrossRepository === false)?.url;

export type UserReposMethods = {
  /** Every repository the app is installed on and the user can reach. */
  readonly listUserInstallationsAndRepos: (
    userToken: Redacted.Redacted<string>,
  ) => Effect.Effect<readonly UserRepo[], GitHubError>;
  /** None when the user can't see it: GitHub doesn't say whether it exists. */
  readonly getRepoForUser: (
    repository: RepoAccess,
  ) => Effect.Effect<Option.Option<UserRepo>, GitHubError>;
  /** As `getRepoForUser`, by the id a rename doesn't change. */
  readonly getRepoByIdForUser: (repository: {
    readonly token: Redacted.Redacted<string>;
    readonly repositoryId: number;
  }) => Effect.Effect<Option.Option<UserRepo>, GitHubError>;
  /** The setup progress of each repository, by its id. */
  readonly getSetupProgress: (repositories: {
    readonly token: Redacted.Redacted<string>;
    readonly repos: readonly Pick<UserRepo, 'id' | 'owner' | 'name'>[];
  }) => Effect.Effect<ReadonlyMap<number, SetupProgress>, GitHubError>;
};

export const userRepos = (api: GitHubApi): UserReposMethods => ({
  listUserInstallationsAndRepos: Effect.fn('GitHubClient.listUserInstallationsAndRepos')(
    function* (userToken) {
      const installations = yield* api.pages(
        userToken,
        HttpClientRequest.get('/user/installations'),
        InstallationsPageSchema,
        page => page.installations,
      );
      const repos = yield* Effect.forEach(
        installations.filter(
          ({ suspended_at }) => suspended_at === undefined || suspended_at === null,
        ),
        ({ id }) =>
          api.pages(
            userToken,
            HttpClientRequest.get(`/user/installations/${id}/repositories`),
            RepositoriesPageSchema,
            page => page.repositories,
          ),
        { concurrency: 4 },
      );
      return repos.flat().map(toUserRepo);
    },
  ),

  getRepoForUser: Effect.fn('GitHubClient.getRepoForUser')(function* (repository) {
    return yield* missingAsNone(
      api.json(repository.token, HttpClientRequest.get(repoPath(repository)), RepoSchema),
    ).pipe(Effect.map(Option.map(toUserRepo)));
  }),

  getRepoByIdForUser: Effect.fn('GitHubClient.getRepoByIdForUser')(function* ({
    token,
    repositoryId,
  }) {
    return yield* missingAsNone(
      api.json(token, HttpClientRequest.get(`/repositories/${repositoryId}`), RepoSchema),
    ).pipe(Effect.map(Option.map(toUserRepo)));
  }),

  getSetupProgress: Effect.fn('GitHubClient.getSetupProgress')(function* ({ token, repos }) {
    const progress = yield* Effect.forEach(
      Arr.chunksOf(repos, REPOS_PER_QUERY),
      chunk =>
        Effect.gen(function* () {
          const { data } = yield* api.json(
            token,
            HttpClientRequest.post('/graphql').pipe(
              HttpClientRequest.bodyJsonUnsafe({
                query: setupProgressQuery(chunk.length),
                variables: Object.fromEntries(
                  chunk.flatMap(({ owner, name }, index) => [
                    [`owner${index}`, owner],
                    [`name${index}`, name],
                  ]),
                ),
              }),
            ),
            SetupProgressAnswerSchema,
          );
          if (data === null) {
            return yield* new GitHubUnavailableError({
              message: 'GitHub answered the setup query with errors only',
            });
          }
          return chunk.map(({ id }, index): readonly [number, SetupProgress] => {
            const found = data[`repo${index}`] ?? undefined;
            return [
              id,
              {
                hasWorkflow: found !== undefined && found.workflow !== null,
                setupPrUrl: found && ownPrUrl(found.setup),
                removalPrUrl: found && ownPrUrl(found.removal),
              },
            ];
          });
        }),
      { concurrency: 4 },
    );
    return new Map(progress.flat());
  }),
});
