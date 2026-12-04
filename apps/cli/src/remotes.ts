import { GitHubRepoFullNameSchema } from '@codetinder/api/github';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { developerGit } from './shell';
import { userError } from './user-error';

/** A git remote of this directory's repository that is on github.com (or explicitly paired via --remote + --repo). */
export type GitHubRemote = {
  readonly name: string;
  /** As git has it, since its protocol is the one the developer signs in with. It may hold a token. */
  readonly url: string;
  /** Distinct configured push URL, if the remote pushes elsewhere than it fetches. */
  readonly pushUrl?: string;
  readonly repoFullName: string;
};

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

const isSameRepo = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

const parseRepoFlag = (repo: string) =>
  Effect.fromOption(parseRepo(repo)).pipe(
    Effect.mapError(() => userError(`--repo takes owner/repo, not "${repo}".`)),
  );

/** Reads a remote's explicit push URL when it differs from the fetch URL. */
const readPushUrl = Effect.fn('remotes.readPushUrl')(function* ({
  name,
  url,
  repoFullName,
  allowCustomHost,
}: {
  readonly name: string;
  readonly url: string;
  readonly repoFullName: string;
  readonly allowCustomHost: boolean;
}) {
  const raw = yield* developerGit('.', ['remote', 'get-url', '--push', '--', name]).pipe(
    Effect.map(output => output.trim()),
    Effect.option,
  );
  if (Option.isNone(raw) || raw.value === '' || raw.value === url) return undefined;
  if (!isSafeRemoteUrl(raw.value)) {
    return yield* userError(`The push URL on git remote "${name}" isn't a supported Git URL.`);
  }
  if (!allowCustomHost) {
    const pushRepo = parseRemoteUrl(raw.value);
    if (Option.isNone(pushRepo) || !isSameRepo(pushRepo.value, repoFullName)) {
      return yield* userError(
        `The push URL on git remote "${name}" points to a different repository than ${repoFullName}.`,
      );
    }
  }
  return raw.value;
});

/** The remotes of this directory's repository; none outside one. */
const readRemotes = Effect.fn('remotes.read')(function* () {
  const listed = yield* developerGit('.', ['remote']).pipe(Effect.orElseSucceed(() => ''));
  const names = listed.split('\n').filter(name => name !== '');
  const rawRemotes = yield* Effect.forEach(names, name =>
    developerGit('.', ['remote', 'get-url', '--', name]).pipe(
      Effect.map(output => Option.some({ name, url: output.trim() })),
      Effect.orElseSucceed(() => Option.none<{ readonly name: string; readonly url: string }>()),
    ),
  );
  const urlsByName = new Map(
    rawRemotes.flatMap(Option.toArray).map(({ name, url }) => [name, url]),
  );
  const githubRemotes = rawRemotes.flatMap(entry =>
    Option.isNone(entry)
      ? []
      : Option.toArray(
          Option.map(
            parseRemoteUrl(entry.value.url),
            (repoFullName): GitHubRemote => ({
              name: entry.value.name,
              url: entry.value.url,
              repoFullName,
            }),
          ),
        ),
  );
  return { names, urlsByName, githubRemotes };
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

/** The GitHub remote to use: the only one, else the one the developer picks. */
const chooseRemote = Effect.fn('remotes.choose')(function* ({
  names,
  githubRemotes,
  canAsk,
  noRemotesMessage,
}: {
  readonly names: readonly string[];
  readonly githubRemotes: readonly GitHubRemote[];
  readonly canAsk: boolean;
  readonly noRemotesMessage: string;
}) {
  const [firstRemote, ...otherRemotes] = githubRemotes;
  if (firstRemote === undefined) return yield* userError(noRemotesMessage);
  if (otherRemotes.length === 0) return firstRemote;

  const trackedName = yield* readTrackedRemote(names);
  const preferredName = Option.getOrElse(trackedName, () => 'origin');
  const preferred = githubRemotes.find(({ name }) => name === preferredName);
  if (!canAsk) {
    if (preferred !== undefined) return preferred;
    return yield* userError(
      `This repository has several GitHub remotes (${githubRemotes.map(({ name, repoFullName }) => `${name}: ${repoFullName}`).join(', ')}). Name one with --repo owner/repo.`,
    );
  }
  return yield* Prompt.Select<GitHubRemote>({
    message: 'Which GitHub repository?',
    choices: [
      ...(preferred === undefined ? [] : [preferred]),
      ...githubRemotes.filter(remote => remote !== preferred),
    ].map(remote => ({
      title: `${remote.name} (${remote.repoFullName})${Option.contains(trackedName, remote.name) ? ' (upstream)' : ''}`,
      value: remote,
    })),
  });
});

/** The repository `auth` targets, with the matching local git remote when one is requested and present. */
export const resolveRepoTarget = Effect.fn('remotes.resolveRepoTarget')(function* ({
  repo,
  canAsk,
  lookupRemote = true,
}: {
  readonly repo: Option.Option<string>;
  readonly canAsk: boolean;
  readonly lookupRemote?: boolean;
}) {
  if (Option.isSome(repo)) {
    const repoFullName = yield* parseRepoFlag(repo.value);
    if (!lookupRemote) return { repo: repoFullName, remoteName: undefined };
    const remotes = yield* Effect.option(readRemotes());
    if (Option.isNone(remotes)) return { repo: repoFullName, remoteName: undefined };
    const { names, githubRemotes } = remotes.value;
    const matches = githubRemotes.filter(remote => isSameRepo(remote.repoFullName, repoFullName));
    if (matches.length === 0) return { repo: repoFullName, remoteName: undefined };
    const trackedName = yield* readTrackedRemote(names);
    const preferred =
      matches.find(({ name }) => Option.contains(trackedName, name)) ??
      matches.find(({ name }) => name === 'origin') ??
      matches[0];
    return { repo: repoFullName, remoteName: preferred?.name };
  }
  const chosen = yield* chooseRemote({
    ...(yield* readRemotes()),
    canAsk,
    noRemotesMessage:
      'No git remote here is on GitHub. Run this in a clone of your GitHub repository, add its remote with `git remote add origin git@github.com:owner/repo.git`, or name the repository with --repo owner/repo.',
  });
  return { repo: chosen.repoFullName, remoteName: chosen.name };
});

/** Reads a regular file from a remote's fetched default branch, never from the working tree. */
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
  const candidates = new Set([
    ...(Option.isSome(head) ? [head.value] : []),
    `refs/remotes/${remoteName}/main`,
    `refs/remotes/${remoteName}/master`,
  ]);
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

export const readRemoteConfigFile = Effect.fn('remotes.readRemoteConfigFile')(function* (
  remoteName: string,
  filePath: string,
): Effect.fn.Return<RemoteConfigFile, never, Effect.Services<ReturnType<typeof developerGit>>> {
  const ref = yield* resolveRemoteDefaultRef(remoteName);
  if (Option.isNone(ref)) return { _tag: 'NoRemoteRef' };
  const refName = ref.value;
  const refLabel = refName.replace(/^refs\/remotes\//, '');
  const listed = yield* developerGit('.', ['ls-tree', '-z', refName, '--', filePath]).pipe(
    Effect.orElseSucceed(() => ''),
  );
  if (listed === '') return { _tag: 'Missing', refLabel };
  if (!/^100(?:644|755) blob /u.test(listed)) return { _tag: 'NotRegularFile', refLabel };
  const content = yield* developerGit('.', ['show', `${refName}:${filePath}`]).pipe(Effect.option);
  if (Option.isNone(content)) return { _tag: 'Missing', refLabel };
  return { _tag: 'Text', refLabel, content: content.value };
});

/** The remote `setup` clones and pushes to: one git already knows how to sign in to. */
export const resolveRemote = Effect.fn('remotes.resolveRemote')(function* ({
  repo,
  remote: remoteName,
  canAsk,
}: {
  readonly repo: Option.Option<string>;
  readonly remote: Option.Option<string>;
  readonly canAsk: boolean;
}) {
  const repoFullName = Option.isSome(repo)
    ? Option.some(yield* parseRepoFlag(repo.value))
    : Option.none<string>();
  const { names, urlsByName, githubRemotes } = yield* readRemotes();

  if (Option.isSome(remoteName) && !names.includes(remoteName.value)) {
    return yield* userError(`There is no git remote called "${remoteName.value}" here.`);
  }
  const withPushUrl = (remote: GitHubRemote, allowCustomHost: boolean) =>
    readPushUrl({ ...remote, allowCustomHost }).pipe(
      Effect.map(pushUrl => (pushUrl === undefined ? remote : { ...remote, pushUrl })),
    );

  // Explicit --remote + --repo allows SSH host aliases such as `git@github-work:owner/repo.git`.
  if (Option.isSome(remoteName) && Option.isSome(repoFullName)) {
    const parsedRemote = githubRemotes.find(({ name }) => name === remoteName.value);
    if (parsedRemote !== undefined) {
      if (!isSameRepo(parsedRemote.repoFullName, repoFullName.value)) {
        return yield* userError(
          `The git remote "${remoteName.value}" isn't ${repoFullName.value}.`,
        );
      }
      return yield* withPushUrl(parsedRemote, false);
    }
    const rawUrl = urlsByName.get(remoteName.value) ?? '';
    if (!isSafeRemoteUrl(rawUrl)) {
      return yield* userError(
        `The git remote "${remoteName.value}" doesn't have a supported Git URL.`,
      );
    }
    return yield* withPushUrl(
      { name: remoteName.value, url: rawUrl, repoFullName: repoFullName.value },
      true,
    );
  }

  const named = githubRemotes.filter(
    ({ name }) => Option.isNone(remoteName) || name === remoteName.value,
  );
  if (Option.isSome(remoteName) && named.length === 0) {
    return yield* userError(
      `The git remote "${remoteName.value}" isn't on GitHub. If it uses an SSH host alias, pass --repo owner/repo too.`,
    );
  }
  if (Option.isNone(repoFullName)) {
    const chosen = yield* chooseRemote({
      names,
      githubRemotes: named,
      canAsk,
      noRemotesMessage:
        'No git remote here is on GitHub. Run this in a clone of your GitHub repository, add a remote with `git remote add origin git@github.com:owner/repo.git`, or for an SSH host alias pass both --remote <name> and --repo owner/repo.',
    });
    return yield* withPushUrl(chosen, false);
  }

  const matching = named.find(remote => isSameRepo(remote.repoFullName, repoFullName.value));
  if (matching !== undefined) return yield* withPushUrl(matching, false);
  return yield* userError(
    `No git remote here is ${repoFullName.value}. Run this in a clone of it, add a remote with \`git remote add <name> git@github.com:${repoFullName.value}.git\`, or for an SSH host alias pass both --remote <name> and --repo ${repoFullName.value}.`,
  );
});
