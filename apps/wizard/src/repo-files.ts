import { decodeUtf8, developerGit, userError } from '@codetinder/cli-core';
import type { GitHubRepoFile } from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';

/** Reads a symlink blob target straight from git's index or `HEAD` without following filesystem links. */
const readGitSymlinkTarget = Effect.fn('repoFiles.readGitSymlinkTarget')(function* (
  root: string,
  file: string,
) {
  const staged = yield* developerGit(root, ['ls-files', '--stage', '-z', '--', file]).pipe(
    Effect.orElseSucceed(() => ''),
  );
  const stagedEntry = staged.split('\0').find(entry => {
    const tabIndex = entry.indexOf('\t');
    return tabIndex !== -1 && entry.slice(tabIndex + 1) === file;
  });
  const stagedObjectId =
    stagedEntry === undefined ? undefined : /^120000 ([0-9a-f]+) \d\t/u.exec(stagedEntry)?.[1];
  const objectId =
    stagedEntry !== undefined
      ? stagedObjectId
      : yield* developerGit(root, ['ls-tree', '--full-tree', '-z', 'HEAD', '--', file]).pipe(
          Effect.orElseSucceed(() => ''),
          Effect.map(listed => {
            const exactEntry = listed.split('\0').find(entry => {
              const tabIndex = entry.indexOf('\t');
              return tabIndex !== -1 && entry.slice(tabIndex + 1) === file;
            });
            return exactEntry === undefined
              ? undefined
              : /^120000 blob ([0-9a-f]+)\t/u.exec(exactEntry)?.[1];
          }),
        );
  if (objectId === undefined) return Option.none<string | undefined>();
  const target = yield* developerGit(root, ['cat-file', 'blob', objectId]).pipe(Effect.option);
  if (Option.isNone(target) || target.value.includes('\0')) {
    return Option.some<string | undefined>(undefined);
  }
  return Option.some<string | undefined>(target.value);
});

const symlinkFile = (target: string | undefined): GitHubRepoFile => ({
  _tag: 'Symlink',
  ...(target !== undefined && { target }),
});

/** A file under `root` as CodeTinder may touch it, or a directory or device where a file belongs. */
export type InspectedRepoFile = GitHubRepoFile | { readonly _tag: 'NotRegularFile' };

/**
 * A file under `root`, a clone or a working tree. One reached through a symlink isn't followed: it
 * may lead outside the repository.
 */
export const inspectRepoFile = Effect.fn('repoFiles.inspect')(function* (
  root: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const segments = file.split('/');
  const ancestorPrefixes = segments
    .slice(0, -1)
    .map((_segment, index) => segments.slice(0, index + 1).join('/'));
  for (const ancestor of ancestorPrefixes) {
    const ancestorLocation = path.join(root, ancestor);
    if (yield* fs.readLink(ancestorLocation).pipe(Effect.isSuccess)) {
      return { _tag: 'Symlink' } satisfies InspectedRepoFile;
    }
    const ancestorInfo = yield* fs.stat(ancestorLocation).pipe(Effect.option);
    if (Option.isSome(ancestorInfo) && ancestorInfo.value.type !== 'Directory') {
      if (Option.isSome(yield* readGitSymlinkTarget(root, ancestor))) {
        return { _tag: 'Symlink' } satisfies InspectedRepoFile;
      }
      return { _tag: 'NotRegularFile' } satisfies InspectedRepoFile;
    }
  }

  const location = path.join(root, file);
  if (yield* fs.readLink(location).pipe(Effect.isSuccess)) {
    return symlinkFile(Option.getOrUndefined(yield* readGitSymlinkTarget(root, file)));
  }

  const info = yield* fs.stat(location).pipe(Effect.option);
  if (Option.isNone(info)) return { _tag: 'Missing' } satisfies InspectedRepoFile;
  if (info.value.type !== 'File') return { _tag: 'NotRegularFile' } satisfies InspectedRepoFile;
  // Under `core.symlinks=false`, git checks out a symlink (mode 120000) as a plain file on disk.
  const gitSymlink = yield* readGitSymlinkTarget(root, file);
  if (Option.isSome(gitSymlink)) return symlinkFile(gitSymlink.value);

  return Option.match(decodeUtf8(yield* fs.readFile(location)), {
    onNone: (): InspectedRepoFile => ({ _tag: 'NotUtf8' }),
    onSome: (content): InspectedRepoFile => ({ _tag: 'Text', content }),
  });
});

/** As `inspectRepoFile`, failing where a directory or device sits in place of the file. */
export const readRepoFile = Effect.fn('repoFiles.read')(function* (root: string, file: string) {
  const inspected = yield* inspectRepoFile(root, file);
  if (inspected._tag === 'NotRegularFile') {
    return yield* userError(`${file} isn't a regular file there, so CodeTinder can't be set up.`);
  }
  return inspected;
});
