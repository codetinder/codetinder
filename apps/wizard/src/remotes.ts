import { GitHubRepoFullNameSchema } from '@codetinder/api/github';
import { decodeProjectConfig, developerGit, userError } from '@codetinder/cli-core';
import { CODETINDER_WORKFLOW_PATH, PROJECT_CONFIG_PATH } from '@codetinder/core';
import * as Arr from 'effect/Array';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';

export type GitRemote = {
  readonly name: string;
  /** As git has it, since its protocol is the one the developer signs in with. It may hold a token. */
  readonly url: string;
};

/** A git remote of this directory's repository, and the GitHub repository it leads to. */
export type GitHubRemote = GitRemote & { readonly repoFullName: string };

/** Rejects git option-like values and `helper::` remote-helper syntax before calling git. */
export const isSafeRemoteUrl = (remote: string): boolean => {
  const trimmed = remote.trim();
  return trimmed !== '' && !trimmed.startsWith('-') && !trimmed.includes('::');
};

/** `owner/repo`, when that is what `text` is. */
export const parseRepo = Schema.decodeUnknownOption(GitHubRepoFullNameSchema);

/** The `owner/repo` of a github.com remote: explicit scheme URL or `user@github.com:owner/repo`. */
export const parseRemoteUrl = (remote: string): Option.Option<string> => {
  const trimmed = remote.trim();
  if (!isSafeRemoteUrl(trimmed)) return Option.none();
  const schemeMatch =
    /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/(.+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  const scpMatch = /^[A-Za-z0-9._-]+@(?:www\.|ssh\.)?github\.com:(.+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  return parseRepo(schemeMatch?.[1] ?? scpMatch?.[1]);
};

export const isSameRepo = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

/**
 * Where a remote pushes, when that isn't where it fetches. It has to lead to the same repository,
 * which nothing can tell of a remote whose host is an alias of the developer's own.
 */
export const readPushUrl = Effect.fn('remotes.readPushUrl')(function* ({
  name,
  url,
  repoFullName,
}: GitHubRemote) {
  const configured = yield* developerGit('.', ['remote', 'get-url', '--push', '--', name]).pipe(
    Effect.map(output => output.trim()),
    Effect.orElseSucceed(() => url),
  );
  if (configured === '' || configured === url) return undefined;
  if (!isSafeRemoteUrl(configured)) {
    return yield* userError(`The push URL on git remote "${name}" isn't a supported Git URL.`);
  }
  const parsedPush = parseRemoteUrl(configured);
  const isAlias = Option.isNone(parseRemoteUrl(url));
  if (isAlias && Option.isNone(parsedPush)) return configured;
  if (!Option.exists(parsedPush, pushRepo => isSameRepo(pushRepo, repoFullName))) {
    return yield* userError(
      `The push URL on git remote "${name}" points to a different repository than ${repoFullName}.`,
    );
  }
  return configured;
});

/** The remotes of this directory's repository; none outside one. */
export const readRemotes = Effect.fn('remotes.read')(function* () {
  const listed = yield* developerGit('.', ['remote']).pipe(Effect.orElseSucceed(() => ''));
  const remotes = yield* Effect.forEach(
    listed.split('\n').filter(name => name !== ''),
    name =>
      developerGit('.', ['remote', 'get-url', '--', name]).pipe(
        Effect.map((output): readonly GitRemote[] => [{ name, url: output.trim() }]),
        Effect.orElseSucceed(() => []),
      ),
  );
  const [githubRemotes, otherRemotes] = Arr.partition(remotes.flat(), remote =>
    Result.fromOption(
      Option.map(
        parseRemoteUrl(remote.url),
        (repoFullName): GitHubRemote => ({
          ...remote,
          repoFullName,
        }),
      ),
      () => remote,
    ),
  );
  return {
    githubRemotes,
    /** Those that may lead to GitHub by an SSH host alias, such as `git@github-work:owner/repo.git`. */
    otherRemotes: otherRemotes.filter(({ url }) => isSafeRemoteUrl(url)),
  };
});

/** The remote the current branch tracks, else the one `main` or `master` does. */
const readTrackedRemote = Effect.fn('remotes.readTracked')(function* (names: readonly string[]) {
  const trackedBy = (branch: string) =>
    developerGit('.', [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      `${branch}@{upstream}`,
    ]).pipe(
      Effect.flatMap(upstream =>
        // A remote's name may have a slash in it, as a branch's may: the longest that fits is it.
        Effect.fromNullishOr(
          names
            .filter(name => upstream.startsWith(`${name}/`))
            .toSorted((left, right) => right.length - left.length)[0],
        ),
      ),
    );
  return yield* Effect.firstSuccessOf(['', 'main', 'master'].map(trackedBy)).pipe(Effect.option);
});

/**
 * The remote a command without a terminal works with: the one `--remote` names, else the only
 * GitHub remote, else the one the branch tracks. A remote with an SSH host alias has no repository
 * CodeTinder can tell.
 */
export type ResolvedRemote =
  | {
      readonly _tag: 'Chosen';
      readonly remote: GitRemote;
      readonly repoFullName: string | undefined;
    }
  | { readonly _tag: 'NoGitHubRemote' }
  | { readonly _tag: 'Ambiguous'; readonly candidates: readonly GitHubRemote[] };

/** The remote `remoteName` names, and its GitHub repository when CodeTinder can tell it. */
export const findRemote = Effect.fn('remotes.find')(function* (remoteName: string) {
  const { githubRemotes, otherRemotes } = yield* readRemotes();
  const github = githubRemotes.find(({ name }) => name === remoteName);
  if (github !== undefined) {
    const { name, url, repoFullName } = github;
    return { remote: { name, url } satisfies GitRemote, repoFullName };
  }
  const other = otherRemotes.find(({ name }) => name === remoteName);
  if (other === undefined) {
    const looksLikeUrl = remoteName.includes('://') || remoteName.includes('@');
    return yield* userError(
      looksLikeUrl
        ? 'Pass a git remote name (such as `origin`), not a URL, to `--remote`.'
        : `There is no git remote "${remoteName}" here.`,
    );
  }
  return { remote: other, repoFullName: undefined };
});

export const resolveRemote = Effect.fn('remotes.resolve')(function* (
  remoteName: string | undefined,
) {
  if (remoteName !== undefined) {
    return { _tag: 'Chosen', ...(yield* findRemote(remoteName)) } satisfies ResolvedRemote;
  }
  const { githubRemotes } = yield* readRemotes();
  const [onlyRemote, ...moreRemotes] = githubRemotes;
  if (onlyRemote === undefined) return { _tag: 'NoGitHubRemote' } satisfies ResolvedRemote;
  const tracked = Arr.isReadonlyArrayNonEmpty(moreRemotes)
    ? Option.flatMap(yield* readTrackedRemote(githubRemotes.map(({ name }) => name)), trackedName =>
        Option.fromNullishOr(githubRemotes.find(({ name }) => name === trackedName)),
      )
    : Option.some(onlyRemote);
  if (Option.isNone(tracked)) {
    return { _tag: 'Ambiguous', candidates: githubRemotes } satisfies ResolvedRemote;
  }
  const { name, url, repoFullName } = tracked.value;
  return { _tag: 'Chosen', remote: { name, url }, repoFullName } satisfies ResolvedRemote;
});

/** The only remote, else the one the developer picks, starting from the one their branch tracks. */
export const chooseRemote = Effect.fn('remotes.choose')(function* (
  remotes: Arr.NonEmptyReadonlyArray<GitHubRemote>,
) {
  if (remotes.length === 1) return remotes[0];
  const trackedName = yield* readTrackedRemote(remotes.map(({ name }) => name));
  const preferredName = Option.getOrElse(trackedName, () => 'origin');
  return yield* Prompt.Select<GitHubRemote>({
    message: 'Which GitHub repository?',
    choices: [
      ...remotes.filter(({ name }) => name === preferredName),
      ...remotes.filter(({ name }) => name !== preferredName),
    ].map(remote => ({
      title: `${remote.name} (${remote.repoFullName})${Option.contains(trackedName, remote.name) ? ' (upstream)' : ''}`,
      value: remote,
    })),
  });
});

export type RemoteConfigFile =
  | { readonly _tag: 'NoRemoteRef' }
  | { readonly _tag: 'Missing'; readonly refLabel: string }
  | { readonly _tag: 'NotRegularFile'; readonly refLabel: string }
  | { readonly _tag: 'Text'; readonly refLabel: string; readonly content: string };

const resolveRemoteDefaultRef = Effect.fn('remotes.resolveRemoteDefaultRef')(function* (
  remoteName: string,
) {
  const head = yield* developerGit('.', [
    'symbolic-ref',
    '--quiet',
    `refs/remotes/${remoteName}/HEAD`,
  ]).pipe(
    Effect.map(ref => ref.trim()),
    Effect.filterOrFail(
      ref => ref.startsWith(`refs/remotes/${remoteName}/`),
      () => new Error('unexpected ref'),
    ),
    Effect.option,
  );
  const candidates = Option.isSome(head)
    ? [head.value]
    : [`refs/remotes/${remoteName}/main`, `refs/remotes/${remoteName}/master`];
  for (const candidate of candidates) {
    const exists = yield* developerGit('.', [
      'rev-parse',
      '--verify',
      '--quiet',
      `${candidate}^{commit}`,
    ]).pipe(Effect.isSuccess);
    if (exists) return Option.some(candidate);
  }
  return Option.none<string>();
});

/** Reads a regular file from a remote's fetched default branch, never from the working tree. */
export const readRemoteConfigFile = Effect.fn('remotes.readRemoteConfigFile')(function* (
  remoteName: string,
  filePath: string,
): Effect.fn.Return<RemoteConfigFile, never, Effect.Services<ReturnType<typeof developerGit>>> {
  const ref = yield* resolveRemoteDefaultRef(remoteName);
  if (Option.isNone(ref)) return { _tag: 'NoRemoteRef' };
  const refName = ref.value;
  const refLabel = refName.replace(/^refs\/remotes\//, '');
  // `--full-tree`, or the path would be looked up under the directory the wizard runs in.
  const listed = yield* developerGit('.', [
    'ls-tree',
    '--full-tree',
    '-z',
    refName,
    '--',
    filePath,
  ]).pipe(Effect.orElseSucceed(() => ''));
  if (listed === '') return { _tag: 'Missing', refLabel };
  if (!/^100(?:644|755) blob /u.test(listed)) return { _tag: 'NotRegularFile', refLabel };
  const content = yield* developerGit('.', ['show', `${refName}:${filePath}`]).pipe(Effect.option);
  if (Option.isNone(content)) return { _tag: 'Missing', refLabel };
  return { _tag: 'Text', refLabel, content: content.value };
});

/** What a repository's fetched default branch says of CodeTinder. The working tree has no say. */
export const inspectRemote = Effect.fn('remotes.inspectRemote')(function* (remoteName: string) {
  const config = yield* readRemoteConfigFile(remoteName, PROJECT_CONFIG_PATH);
  if (config._tag === 'NoRemoteRef') return { _tag: 'NotFetched' } as const;
  const { refLabel } = config;
  const workflow = yield* readRemoteConfigFile(remoteName, CODETINDER_WORKFLOW_PATH);
  const hasWorkflow = workflow._tag === 'Text';
  if (config._tag === 'Missing') {
    return hasWorkflow
      ? ({ _tag: 'Partial', refLabel, problem: 'no-config', hasWorkflow } as const)
      : ({ _tag: 'Fresh', refLabel } as const);
  }
  const settings = config._tag === 'Text' ? decodeProjectConfig(config.content) : Option.none();
  if (Option.isNone(settings)) {
    return { _tag: 'Partial', refLabel, problem: 'invalid-config', hasWorkflow } as const;
  }
  const { publicKey } = settings.value;
  if (publicKey === undefined) {
    return { _tag: 'Partial', refLabel, problem: 'no-key', hasWorkflow } as const;
  }
  return { _tag: 'Ready', refLabel, publicKey, hasWorkflow } as const;
});

export type RemoteState = Effect.Success<ReturnType<typeof inspectRemote>>;
