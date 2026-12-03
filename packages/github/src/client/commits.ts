import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  encodeSegments,
  type GitHubApi,
  type GitHubError,
  type RepoAccess,
  repoPath,
} from '../api';
import { readTreeEntries, writtenMode } from './contents';
import { findOpenPr } from './pull-requests';

/** The branch isn't at the commit the change was made from any more, or refuses a direct push. */
export class BranchMovedError extends Schema.TaggedError<BranchMovedError>()('BranchMovedError', {
  branch: Schema.String,
}) {}

/** The change would write through a symlink, or over a directory or a submodule. */
export class NotRegularFileError extends Schema.TaggedError<NotRegularFileError>()(
  'NotRegularFileError',
  { path: Schema.String },
) {}

const ShaSchema = Schema.Struct({ sha: Schema.String });
const CommitSchema = Schema.Struct({
  sha: Schema.String,
  tree: ShaSchema,
  parents: Schema.Array(ShaSchema),
});
const RefSchema = Schema.Struct({ object: ShaSchema });
const CreatedPrSchema = Schema.Struct({ number: Schema.Int, html_url: Schema.String });

/** A change to commit on top of `parentSha`, as whole files. */
export type Change = {
  readonly parentSha: string;
  readonly message: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly deletions?: readonly string[];
};

export type CommitsMethods = {
  /**
   * Commits the change onto `branch`, which must still be at `parentSha`. Sent again after a lost
   * answer, it finds its own commit there and answers with that.
   */
  readonly pushCommit: (
    push: RepoAccess & Change & { readonly branch: string },
  ) => Effect.Effect<
    { readonly sha: string },
    BranchMovedError | NotRegularFileError | GitHubError
  >;
  /**
   * Puts the change on `branch`, one of CodeTinder's own, replacing what an earlier attempt left
   * there, and opens a PR from it into `base`. An open one is updated.
   */
  readonly createBranchAndCommitAndPr: (
    proposal: RepoAccess &
      Change & {
        readonly branch: string;
        readonly base: string;
        readonly title: string;
        readonly body: string;
      },
  ) => Effect.Effect<
    { readonly number: number; readonly url: string; readonly isExisting: boolean },
    NotRegularFileError | GitHubError
  >;
};

export const commits = (api: GitHubApi): CommitsMethods => {
  const getCommit = ({ token, ...repository }: RepoAccess, sha: string) =>
    api.json(
      token,
      HttpClientRequest.get(`${repoPath(repository)}/git/commits/${sha}`),
      CommitSchema,
    );

  // No author is named, so GitHub signs the commit as the app's bot.
  const createCommit = Effect.fnUntraced(function* ({
    parentSha,
    message,
    files,
    deletions = [],
    ...repository
  }: RepoAccess & Change) {
    const parent = yield* getCommit(repository, parentSha);
    const existing = yield* readTreeEntries(api, {
      ...repository,
      commit: parentSha,
      paths: [...files.map(({ path }) => path), ...deletions],
    });
    const irregular = files.find(({ path }) => {
      const mode = existing.get(path)?.mode;
      return mode !== undefined && !mode.startsWith('100');
    });
    if (irregular !== undefined) return yield* new NotRegularFileError({ path: irregular.path });

    const tree = yield* api.json(
      repository.token,
      HttpClientRequest.post(`${repoPath(repository)}/git/trees`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          base_tree: parent.tree.sha,
          tree: [
            ...files.map(({ path, content }) => ({
              path,
              mode: writtenMode(existing.get(path)?.mode),
              type: 'blob',
              content,
            })),
            ...deletions
              .filter(path => existing.has(path))
              .map(path => ({ path, mode: writtenMode(undefined), type: 'blob', sha: null })),
          ],
        }),
      ),
      ShaSchema,
    );
    const commit = yield* api.json(
      repository.token,
      HttpClientRequest.post(`${repoPath(repository)}/git/commits`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ message, tree: tree.sha, parents: [parentSha] }),
      ),
      ShaSchema,
    );
    return { sha: commit.sha, treeSha: tree.sha };
  });

  const updateRef = (
    { token, ...repository }: RepoAccess,
    { branch, sha, isForced }: { branch: string; sha: string; isForced: boolean },
  ) =>
    api.noContent(
      token,
      HttpClientRequest.patch(
        `${repoPath(repository)}/git/refs/heads/${encodeSegments(branch)}`,
      ).pipe(HttpClientRequest.bodyJsonUnsafe({ sha, force: isForced })),
    );

  return {
    pushCommit: Effect.fn('GitHubClient.pushCommit')(function* ({ branch, ...change }) {
      const readHead = () =>
        api
          .json(
            change.token,
            HttpClientRequest.get(`${repoPath(change)}/git/ref/heads/${encodeSegments(branch)}`),
            RefSchema,
          )
          .pipe(Effect.catchTag('GitHubRefusedError', () => new BranchMovedError({ branch })));

      const commit = yield* createCommit(change);
      const isOurs = (head: typeof CommitSchema.Type) =>
        head.tree.sha === commit.treeSha &&
        head.parents.length === 1 &&
        head.parents[0]?.sha === change.parentSha;

      const currentRef = yield* readHead();
      if (currentRef.object.sha !== change.parentSha) {
        const currentCommit = yield* getCommit(change, currentRef.object.sha).pipe(
          Effect.catchTag('GitHubRefusedError', () => new BranchMovedError({ branch })),
        );
        if (isOurs(currentCommit)) return { sha: currentCommit.sha };
        return yield* new BranchMovedError({ branch });
      }

      const isPushed = yield* updateRef(change, {
        branch,
        sha: commit.sha,
        isForced: false,
      }).pipe(
        Effect.as(true),
        Effect.catchTag('GitHubRefusedError', () => Effect.succeed(false)),
      );
      if (isPushed) return { sha: commit.sha };

      const head = yield* readHead().pipe(
        Effect.flatMap(({ object }) => getCommit(change, object.sha)),
        Effect.catchTag('GitHubRefusedError', () => new BranchMovedError({ branch })),
      );
      if (!isOurs(head)) return yield* new BranchMovedError({ branch });
      return { sha: head.sha };
    }),

    createBranchAndCommitAndPr: Effect.fn('GitHubClient.createBranchAndCommitAndPr')(function* ({
      branch,
      base,
      title,
      body,
      ...change
    }) {
      const { sha } = yield* createCommit(change);
      yield* api
        .noContent(
          change.token,
          HttpClientRequest.post(`${repoPath(change)}/git/refs`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ ref: `refs/heads/${branch}`, sha }),
          ),
        )
        .pipe(
          // 422: the branch exists, left by an earlier attempt or a closed PR.
          Effect.catchTag('GitHubRefusedError', error =>
            error.status === 422
              ? updateRef(change, { branch, sha, isForced: true })
              : Effect.fail(error),
          ),
        );

      const pullsPath = `${repoPath(change)}/pulls`;
      return yield* api
        .json(
          change.token,
          HttpClientRequest.post(pullsPath).pipe(
            HttpClientRequest.bodyJsonUnsafe({ title, body, head: branch, base }),
          ),
          CreatedPrSchema,
        )
        .pipe(
          Effect.map(({ number, html_url }) => ({ number, url: html_url, isExisting: false })),
          Effect.catchTag(
            'GitHubRefusedError',
            Effect.fnUntraced(function* (error) {
              if (error.status !== 422) return yield* error;
              const open = yield* findOpenPr(api, { ...change, headBranch: branch });
              if (Option.isNone(open)) return yield* error;
              const { number, url } = open.value;
              yield* api.noContent(
                change.token,
                HttpClientRequest.patch(`${pullsPath}/${number}`).pipe(
                  HttpClientRequest.bodyJsonUnsafe({ title, body, base }),
                ),
              );
              return { number, url, isExisting: true };
            }),
          ),
        );
    }),
  };
};
