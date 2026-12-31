import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  type GitHubApi,
  type GitHubError,
  GitHubUnavailableError,
  missingAsNone,
  type RepoAccess,
  repoPath,
} from '../api';

const PullRequestSchema = Schema.Struct({
  number: Schema.Int,
  html_url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  draft: Schema.optionalKey(Schema.Boolean),
  head: Schema.Struct({
    sha: Schema.String,
    ref: Schema.String,
    // Null when the fork it came from is gone.
    repo: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  }),
  base: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.Struct({ id: Schema.Int }),
  }),
  merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

// REST API version 2026-03-10 no longer names the merge commit of a pull request; GraphQL does.
const MERGE_COMMIT_QUERY = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { mergeCommit { oid } } }
}`;

const MergeCommitAnswerSchema = Schema.Struct({
  data: Schema.NullOr(
    Schema.Struct({
      repository: Schema.NullOr(
        Schema.Struct({
          pullRequest: Schema.NullOr(
            Schema.Struct({ mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })) }),
          ),
        }),
      ),
    }),
  ),
});

export type PullRequest = {
  readonly number: number;
  readonly url: string;
  readonly isOpen: boolean;
  readonly isDraft: boolean;
  readonly isFromFork: boolean;
  readonly headSha: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  /** The commit it became on `baseBranch`, and one `baseBranch` was at before. */
  readonly merged?: { readonly commitSha: string; readonly baseSha: string };
};

const toPullRequest = (
  { number, html_url: url, state, draft, head, base }: typeof PullRequestSchema.Type,
  mergeCommitSha: string | undefined,
): PullRequest => ({
  number,
  url,
  isOpen: state === 'open',
  isDraft: draft === true,
  isFromFork: head.repo?.id !== base.repo.id,
  headSha: head.sha,
  headBranch: head.ref,
  baseBranch: base.ref,
  ...(mergeCommitSha !== undefined && { merged: { commitSha: mergeCommitSha, baseSha: base.sha } }),
});

const ChangedFilesSchema = Schema.Array(
  Schema.Struct({ filename: Schema.String, status: Schema.String }),
);

const IssueCommentSchema = Schema.Struct({
  id: Schema.Int,
  html_url: Schema.String,
  issue_url: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  performed_via_github_app: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.Int }))),
});

export type IssueComment = {
  readonly issueNumber: number;
  readonly body: string;
  /** Undefined when the account is gone. */
  readonly username: string | undefined;
};

const CollaboratorPermissionSchema = Schema.Struct({
  // The base of any custom role; `maintain` reads as `write` here.
  permission: Schema.String,
});
const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(['admin', 'maintain', 'write']);

type PrAccess = RepoAccess & { readonly prNumber: number };

export type PullRequestsMethods = {
  readonly getPullRequest: (
    pullRequest: PrAccess,
  ) => Effect.Effect<Option.Option<PullRequest>, GitHubError>;
  /** The open PR from this repository's own `headBranch`, never a fork's branch of that name. */
  readonly findOpenPrByBranch: (
    branch: RepoAccess & { readonly headBranch: string },
  ) => Effect.Effect<Option.Option<PullRequest>, GitHubError>;
  /** What the PR adds or changes, without the files it deletes. GitHub lists 3,000 at most. */
  readonly listPullRequestFiles: (
    pullRequest: PrAccess,
  ) => Effect.Effect<readonly string[], GitHubError>;
  readonly getIssueComment: (
    comment: RepoAccess & { readonly commentId: number },
  ) => Effect.Effect<Option.Option<IssueComment>, GitHubError>;
  /** Whether the user may push to the repository now: write, maintain or admin. */
  readonly hasWritePermission: (
    collaborator: RepoAccess & { readonly username: string },
  ) => Effect.Effect<boolean, GitHubError>;
  /** Edits our existing marked comment in place, or posts a new one when none exists. */
  readonly upsertMarkedComment: (
    comment: PrAccess & {
      readonly marker: string;
      readonly fallbackPrefix?: string;
      readonly body: string;
    },
  ) => Effect.Effect<{ readonly url: string }, GitHubError>;
  /** Finds the comment of ours that carries `marker` (or the latest with `fallbackPrefix`). */
  readonly findMarkedComment: (
    comment: PrAccess & { readonly marker: string; readonly fallbackPrefix?: string },
  ) => Effect.Effect<
    Option.Option<{ readonly id: number; readonly body: string; readonly url: string }>,
    GitHubError
  >;
  /** Replaces an existing issue comment's body; returns none when the comment is gone. */
  readonly updateIssueComment: (
    comment: RepoAccess & { readonly commentId: number; readonly body: string },
  ) => Effect.Effect<Option.Option<{ readonly url: string }>, GitHubError>;
  /** Adds a reaction (e.g. `eyes`) to a pull request / issue; idempotent on GitHub. */
  readonly addIssueReaction: (
    reaction: PrAccess & { readonly content: 'eyes' },
  ) => Effect.Effect<void, GitHubError>;
  /** Adds a reaction (e.g. `eyes`) to an issue/PR comment; idempotent on GitHub. */
  readonly addIssueCommentReaction: (
    reaction: RepoAccess & { readonly commentId: number; readonly content: 'eyes' },
  ) => Effect.Effect<void, GitHubError>;
  /** Closes an open pull request without merging it. */
  readonly closePullRequest: (pullRequest: PrAccess) => Effect.Effect<void, GitHubError>;
};

export const findOpenPr = Effect.fnUntraced(function* (
  api: GitHubApi,
  { token, headBranch, ...repository }: RepoAccess & { readonly headBranch: string },
) {
  const pullRequests = yield* api.json(
    token,
    HttpClientRequest.get(`${repoPath(repository)}/pulls`).pipe(
      HttpClientRequest.setUrlParams({
        state: 'open',
        head: `${repository.owner}:${headBranch}`,
        per_page: 100,
      }),
    ),
    Schema.Array(PullRequestSchema),
  );
  return Option.fromUndefinedOr(
    pullRequests
      .map(open => toPullRequest(open, undefined))
      .find(pullRequest => !pullRequest.isFromFork && pullRequest.headBranch === headBranch),
  );
});

export const pullRequests = (
  api: GitHubApi,
  { appId }: { readonly appId: string },
): PullRequestsMethods => {
  const findOwnMarkedComment = (
    repository: RepoAccess,
    prNumber: number,
    marker: string,
    fallbackPrefix?: string,
  ) =>
    api
      .pages(
        repository.token,
        HttpClientRequest.get(`${repoPath(repository)}/issues/${prNumber}/comments`),
        Schema.Array(IssueCommentSchema),
        page => page,
      )
      .pipe(
        Effect.map(comments => {
          // Anyone can paste a marker, so only a comment this app wrote counts.
          const ownComments = comments.filter(
            ({ performed_via_github_app }) => String(performed_via_github_app?.id) === appId,
          );
          const exactMatch = ownComments.findLast(({ body }) => body?.startsWith(marker) === true);
          if (exactMatch !== undefined || fallbackPrefix === undefined) return exactMatch;
          return ownComments.findLast(({ body }) => body?.startsWith(fallbackPrefix) === true);
        }),
      );

  const patchComment = (repository: RepoAccess, commentId: number, body: string) =>
    missingAsNone(
      api.json(
        repository.token,
        HttpClientRequest.patch(`${repoPath(repository)}/issues/comments/${commentId}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ body }),
        ),
        IssueCommentSchema,
      ),
    );

  return {
    getPullRequest: Effect.fn('GitHubClient.getPullRequest')(function* ({
      prNumber,
      ...repository
    }) {
      const found = yield* missingAsNone(
        api.json(
          repository.token,
          HttpClientRequest.get(`${repoPath(repository)}/pulls/${prNumber}`),
          PullRequestSchema,
        ),
      );
      if (Option.isNone(found)) return Option.none();
      const pullRequest = found.value;
      if (typeof pullRequest.merged_at !== 'string') {
        return Option.some(toPullRequest(pullRequest, undefined));
      }
      const { data } = yield* api.json(
        repository.token,
        HttpClientRequest.post('/graphql').pipe(
          HttpClientRequest.bodyJsonUnsafe({
            query: MERGE_COMMIT_QUERY,
            variables: { owner: repository.owner, name: repository.repo, number: prNumber },
          }),
        ),
        MergeCommitAnswerSchema,
      );
      const mergeCommit = data?.repository?.pullRequest?.mergeCommit;
      if (mergeCommit === undefined || mergeCommit === null) {
        return yield* new GitHubUnavailableError({
          message: `GitHub didn't name the commit #${prNumber} was merged as`,
        });
      }
      return Option.some(toPullRequest(pullRequest, mergeCommit.oid));
    }),

    findOpenPrByBranch: Effect.fn('GitHubClient.findOpenPrByBranch')(branch =>
      findOpenPr(api, branch),
    ),

    listPullRequestFiles: Effect.fn('GitHubClient.listPullRequestFiles')(function* ({
      prNumber,
      ...repository
    }) {
      const files = yield* api.pages(
        repository.token,
        HttpClientRequest.get(`${repoPath(repository)}/pulls/${prNumber}/files`),
        ChangedFilesSchema,
        page => page,
      );
      return files.filter(({ status }) => status !== 'removed').map(({ filename }) => filename);
    }),

    getIssueComment: Effect.fn('GitHubClient.getIssueComment')(function* ({
      commentId,
      ...repository
    }) {
      const comment = yield* missingAsNone(
        api.json(
          repository.token,
          HttpClientRequest.get(`${repoPath(repository)}/issues/comments/${commentId}`),
          IssueCommentSchema,
        ),
      );
      return Option.map(comment, ({ issue_url, body, user }) => ({
        issueNumber: Number(issue_url.slice(issue_url.lastIndexOf('/') + 1)),
        body: body ?? '',
        username: user?.login,
      }));
    }),

    hasWritePermission: Effect.fn('GitHubClient.hasWritePermission')(function* ({
      username,
      ...repository
    }) {
      const collaborator = yield* missingAsNone(
        api.json(
          repository.token,
          HttpClientRequest.get(
            `${repoPath(repository)}/collaborators/${encodeURIComponent(username)}/permission`,
          ),
          CollaboratorPermissionSchema,
        ),
      );
      return Option.exists(collaborator, ({ permission }) => WRITE_PERMISSIONS.has(permission));
    }),

    upsertMarkedComment: Effect.fn('GitHubClient.upsertMarkedComment')(function* ({
      prNumber,
      marker,
      fallbackPrefix,
      body,
      ...repository
    }) {
      const existing = yield* findOwnMarkedComment(repository, prNumber, marker, fallbackPrefix);
      if (existing !== undefined) {
        if ((existing.body ?? '') === body) return { url: existing.html_url };
        const updated = yield* patchComment(repository, existing.id, body);
        if (Option.isSome(updated)) return { url: updated.value.html_url };
      }
      const created = yield* api.json(
        repository.token,
        HttpClientRequest.post(`${repoPath(repository)}/issues/${prNumber}/comments`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ body }),
        ),
        IssueCommentSchema,
      );
      return { url: created.html_url };
    }),

    findMarkedComment: Effect.fn('GitHubClient.findMarkedComment')(function* ({
      prNumber,
      marker,
      fallbackPrefix,
      ...repository
    }) {
      const found = yield* findOwnMarkedComment(repository, prNumber, marker, fallbackPrefix);
      if (found === undefined) return Option.none();
      return Option.some({ id: found.id, body: found.body ?? '', url: found.html_url });
    }),

    updateIssueComment: Effect.fn('GitHubClient.updateIssueComment')(function* ({
      commentId,
      body,
      ...repository
    }) {
      const updated = yield* patchComment(repository, commentId, body);
      return Option.map(updated, ({ html_url }) => ({ url: html_url }));
    }),

    addIssueReaction: Effect.fn('GitHubClient.addIssueReaction')(function* ({
      prNumber,
      content,
      ...repository
    }) {
      yield* api.noContent(
        repository.token,
        HttpClientRequest.post(`${repoPath(repository)}/issues/${prNumber}/reactions`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ content }),
        ),
      );
    }),

    addIssueCommentReaction: Effect.fn('GitHubClient.addIssueCommentReaction')(function* ({
      commentId,
      content,
      ...repository
    }) {
      yield* api.noContent(
        repository.token,
        HttpClientRequest.post(
          `${repoPath(repository)}/issues/comments/${commentId}/reactions`,
        ).pipe(HttpClientRequest.bodyJsonUnsafe({ content })),
      );
    }),

    closePullRequest: Effect.fn('GitHubClient.closePullRequest')(function* ({
      prNumber,
      ...repository
    }) {
      yield* api.json(
        repository.token,
        HttpClientRequest.patch(`${repoPath(repository)}/pulls/${prNumber}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ state: 'closed' }),
        ),
        PullRequestSchema,
      );
    }),
  };
};
