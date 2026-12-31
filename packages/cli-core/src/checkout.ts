import {
  isNotCode,
  PRINCIPLES_PATH,
  PROJECT_CONFIG_PATH,
  type ProjectConfig,
  ProjectConfigSchema,
  readCurrentPrinciples,
  WRITTEN_RULES_FILES,
  type WrittenRulesFile,
} from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { git } from './shell';
import { userError } from './user-error';

/** The root of the repository the command runs in, with no symlink in its path. */
export const findRoot = Effect.fn('checkout.findRoot')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* git(path.resolve('.'), ['rev-parse', '--show-toplevel']).pipe(
    Effect.mapError(() => userError('Run this inside a git repository.')),
  );
  return yield* fs.realPath(root.trim()).pipe(Effect.orDie);
});

const remoteBranch = (branch: string) => `refs/remotes/origin/${branch}`;

/** Fetches a branch. Its name is the author's text, so it only ever appears inside a refspec. */
const fetchBranch = (root: string, branch: string) =>
  git(root, ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:${remoteBranch(branch)}`]);

const hasCommit = (root: string, revision: string) =>
  git(root, ['cat-file', '-e', `${revision}^{commit}`]).pipe(Effect.isSuccess);

/**
 * Checks out the pull request's commit, whatever the job checked out (the default branch, for a
 * comment or a dispatch), with its base branch at hand to diff against.
 */
export const checkoutPullRequest = Effect.fn('checkout.checkoutPullRequest')(function* ({
  root,
  headBranch,
  baseBranch,
  headSha,
}: {
  readonly root: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headSha: string;
}) {
  if (!(yield* hasCommit(root, headSha))) yield* fetchBranch(root, headBranch);
  if (!(yield* hasCommit(root, remoteBranch(baseBranch)))) yield* fetchBranch(root, baseBranch);
  yield* git(root, ['checkout', '--quiet', '--detach', headSha]);
});

/**
 * What the pull request changes: its diff, and the files in it. A merged one is compared with
 * `merged.baseSha`, in its own files only: others may have merged theirs in between.
 */
export const readPullRequestChanges = Effect.fn('checkout.readPullRequestChanges')(function* ({
  root,
  baseBranch,
  headSha,
  merged,
}: {
  readonly root: string;
  readonly baseBranch: string;
  readonly headSha: string;
  readonly merged?: { readonly baseSha: string; readonly files: readonly string[] };
}) {
  const diff = (...flags: string[]) =>
    git(root, [
      '--literal-pathspecs',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      ...flags,
      `${merged?.baseSha ?? remoteBranch(baseBranch)}...${headSha}`,
      '--',
      ...(merged?.files ?? []),
    ]);
  const names = yield* diff('--name-only', '-z');
  const files = names.split('\0').filter(file => file !== '');
  return { diff: yield* diff(), files, hasCode: files.some(file => !isNotCode(file)) };
});

/** `bytes` as UTF-8 text, a byte order mark kept; none when they aren't valid UTF-8. */
export const decodeUtf8 = (bytes: Uint8Array): Option.Option<string> =>
  Option.liftThrowable((input: Uint8Array) =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input),
  )(bytes);

/**
 * A file of the checkout, or none when it is missing, outside `root`, or reached through a
 * symlink: an agent-supplied path or symlink could point at any file of the machine, whose text
 * would end up in a prompt or a pull request.
 */
export const readPlainFile = Effect.fn('checkout.readPlainFile')(function* (
  root: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.isAbsolute(file)) return Option.none<WrittenRulesFile>();
  const realRoot = yield* fs.realPath(root).pipe(Effect.option);
  if (Option.isNone(realRoot)) return Option.none<WrittenRulesFile>();
  const location = path.resolve(realRoot.value, file);
  const relative = path.relative(realRoot.value, location);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return Option.none<WrittenRulesFile>();
  }
  const realLocation = yield* fs.realPath(location).pipe(Effect.option);
  if (!Option.contains(realLocation, location)) return Option.none<WrittenRulesFile>();
  const bytes = yield* fs.readFile(location).pipe(Effect.option);
  return Option.map(
    bytes,
    (content): WrittenRulesFile =>
      Option.match(decodeUtf8(content), {
        onNone: () => ({ _tag: 'NotUtf8' }),
        onSome: text => ({ _tag: 'Text', content: text }),
      }),
  );
});

const readPlainText = (root: string, file: string) =>
  readPlainFile(root, file).pipe(
    Effect.map(
      Option.flatMap(read => (read._tag === 'Text' ? Option.some(read.content) : Option.none())),
    ),
  );

export const decodeProjectConfig = Schema.decodeOption(Schema.fromJsonString(ProjectConfigSchema));

/** `.codetinder/config.json` of the checked out commit; a failure says what is wrong with it. */
export const readProjectConfig = Effect.fn('checkout.readProjectConfig')(function* (root: string) {
  const text = yield* readPlainText(root, PROJECT_CONFIG_PATH);
  if (Option.isNone(text)) {
    return Result.fail(
      `This pull request's branch doesn't have ${PROJECT_CONFIG_PATH}. Merge or rebase the default branch into it to pick up CodeTinder's setup.`,
    );
  }
  return Result.mapError(
    Schema.decodeResult(Schema.fromJsonString(ProjectConfigSchema))(text.value),
    error => `${PROJECT_CONFIG_PATH} is invalid: ${error.message}`,
  ) satisfies Result.Result<ProjectConfig, string>;
});

/** The principles doc, as a learn run starts from it: none of it yet reads as an empty one. */
export const readPrinciplesDoc = Effect.fn('checkout.readPrinciplesDoc')(function* (root: string) {
  const text = Option.getOrElse(yield* readPlainText(root, PRINCIPLES_PATH), () => '');
  return Result.mapBoth(readCurrentPrinciples(text), {
    onFailure: ({ line, message }) => `${PRINCIPLES_PATH}:${line}: ${message}`,
    onSuccess: current => ({ current, text }),
  });
});

/** The files the team writes its rules in that this repository has, by path. */
export const readWrittenRules = Effect.fn('checkout.readWrittenRules')(function* (root: string) {
  const entries = yield* Effect.forEach(WRITTEN_RULES_FILES, file =>
    readPlainFile(root, file).pipe(
      Effect.map(read => Option.toArray(Option.map(read, content => [file, content] as const))),
    ),
  );
  return new Map<string, WrittenRulesFile>(entries.flat());
});
