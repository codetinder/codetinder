import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import {
  type GitHubApi,
  type GitHubError,
  GitHubRefusedError,
  missingAsNone,
  type RepoAccess,
  repoPath,
} from '../api';

export const SYMLINK_MODE = '120000';
const EXECUTABLE_MODE = '100755';
const REGULAR_MODE = '100644';

/** The mode a commit gives a file it writes: the one it had, so a script stays executable. */
export const writtenMode = (existingMode: string | undefined) =>
  existingMode === EXECUTABLE_MODE ? EXECUTABLE_MODE : REGULAR_MODE;

const TreeSchema = Schema.Struct({
  tree: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.String,
      type: Schema.String,
      sha: Schema.String,
    }),
  ),
});
export type TreeEntry = (typeof TreeSchema.Type.tree)[number];

const BlobSchema = Schema.Struct({ content: Schema.String, encoding: Schema.Literal('base64') });

const RepoHeadSchema = Schema.Struct({ default_branch: Schema.String });
const BranchSchema = Schema.Struct({ commit: Schema.Struct({ sha: Schema.String }) });

/** `bytes` as UTF-8 text, a byte order mark kept; none when they aren't valid UTF-8. */
const decodeUtf8 = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));

/**
 * The tree entry of each of `paths` at `commit`, without those that don't exist. Read from the git
 * trees, as the contents API reports a symlink within the repository as the file it points to.
 */
export const readTreeEntries = Effect.fnUntraced(function* (
  api: GitHubApi,
  {
    token,
    commit,
    paths,
    ...repository
  }: RepoAccess & { readonly commit: string; readonly paths: readonly string[] },
) {
  const entries = yield* Effect.forEach(
    new Set(paths.map(parentOf)),
    directory =>
      api
        .json(
          token,
          HttpClientRequest.get(
            `${repoPath(repository)}/git/trees/${encodeURIComponent(directory === '' ? commit : `${commit}:${directory}`)}`,
          ),
          TreeSchema,
        )
        .pipe(
          Effect.map(({ tree }) =>
            tree.map((entry): readonly [string, TreeEntry] => [
              directory === '' ? entry.path : `${directory}/${entry.path}`,
              entry,
            ]),
          ),
          // 404: no such directory. 422: the path is a file or a symlink, not a directory.
          Effect.catchTag('GitHubRefusedError', error =>
            directory !== '' && (error.status === 404 || error.status === 422)
              ? Effect.succeed([])
              : Effect.fail(error),
          ),
        ),
    { concurrency: 6 },
  );
  const wanted = new Set(paths);
  return new Map(entries.flat().filter(([path]) => wanted.has(path)));
});

export type RepoFileRead =
  | { readonly _tag: 'Missing' }
  | { readonly _tag: 'Symlink' }
  | { readonly _tag: 'NotUtf8' }
  | { readonly _tag: 'Text'; readonly content: string; readonly sha: string };

export type ContentsMethods = {
  /**
   * The default branch, its head commit and the names at the repository's root. None for a
   * repository with no commits.
   */
  readonly getRepoMeta: (repository: RepoAccess) => Effect.Effect<
    Option.Option<{
      readonly defaultBranch: string;
      readonly baseSha: string;
      readonly rootFiles: readonly string[];
    }>,
    GitHubError
  >;
  /** The file as committed at `ref`: a symlink is never followed. */
  readonly readFile: (
    file: RepoAccess & { readonly path: string; readonly ref: string },
  ) => Effect.Effect<RepoFileRead, GitHubError>;
};

export const contents = (api: GitHubApi): ContentsMethods => ({
  getRepoMeta: Effect.fn('GitHubClient.getRepoMeta')(function* (repository) {
    const { default_branch: defaultBranch } = yield* api.json(
      repository.token,
      HttpClientRequest.get(repoPath(repository)),
      RepoHeadSchema,
    );
    const branch = yield* missingAsNone(
      api.json(
        repository.token,
        HttpClientRequest.get(
          `${repoPath(repository)}/branches/${encodeURIComponent(defaultBranch)}`,
        ),
        BranchSchema,
      ),
    );
    if (Option.isNone(branch)) return Option.none();
    const baseSha = branch.value.commit.sha;
    const { tree } = yield* api.json(
      repository.token,
      HttpClientRequest.get(`${repoPath(repository)}/git/trees/${baseSha}`),
      TreeSchema,
    );
    return Option.some({ defaultBranch, baseSha, rootFiles: tree.map(({ path }) => path) });
  }),

  readFile: Effect.fn('GitHubClient.readFile')(function* ({ path, ref, ...repository }) {
    const entries = yield* readTreeEntries(api, { ...repository, commit: ref, paths: [path] });
    const entry = entries.get(path);
    if (entry === undefined) return { _tag: 'Missing' };
    if (entry.mode === SYMLINK_MODE) return { _tag: 'Symlink' };
    if (entry.type !== 'blob') {
      return yield* new GitHubRefusedError({
        status: 409,
        message: `${path} is a directory or a submodule, not a file`,
      });
    }
    const blob = yield* api.json(
      repository.token,
      HttpClientRequest.get(`${repoPath(repository)}/git/blobs/${entry.sha}`),
      BlobSchema,
    );
    const content = decodeUtf8(Uint8Array.fromBase64(blob.content));
    return content === undefined ? { _tag: 'NotUtf8' } : { _tag: 'Text', content, sha: entry.sha };
  }),
});
