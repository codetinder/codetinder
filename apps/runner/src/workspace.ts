import type { FilePatchSchema } from '@codetinder/api/github';
import { decodeUtf8, git, readPlainFile, userError } from '@codetinder/cli-core';
import { isRewritable } from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';

export type FilePatch = typeof FilePatchSchema.Type;

/**
 * What a coding agent, `acpx` or `npx` would load from the directory it runs in: hooks, MCP servers,
 * permissions, agent commands and package registries. A pull request must not configure the agent
 * that reads it, so these are left out of its copy at every depth.
 */
const STRIPPED_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.claude',
  '.mcp.json',
  '.codex',
  '.gemini',
  '.grok',
  '.agents',
  '.agent',
  '.cursor',
  '.acpxrc.json',
  '.npmrc',
  'node_modules',
]);

const isStripped = (file: string): boolean =>
  file.split('/').some(segment => STRIPPED_NAMES.has(segment.toLowerCase()));

/** A copied file as it was before the agent ran: what tells an edit, or a mode change, apart. */
type CopiedFile = {
  readonly stamp: string;
  readonly executeBits: number;
  readonly isReadable: boolean;
};

/** A copy of the checkout for an agent to read, and maybe edit, outside the repository. */
export type AgentWorkspace = {
  readonly dir: string;
  readonly copied: ReadonlyMap<string, CopiedFile>;
};

const describeFile = ({ size, mtime, mode }: FileSystem.File.Info): CopiedFile => ({
  stamp: `${size}:${Option.match(mtime, { onNone: () => '', onSome: date => date.getTime() })}`,
  executeBits: mode & 0o111,
  isReadable: (mode & 0o400) !== 0,
});

/** `git ls-files --stage -z` entries: `<mode> <object> <stage>\t<path>`. */
const parseIndex = (output: string) =>
  output.split('\0').flatMap(entry => {
    const tab = entry.indexOf('\t');
    if (tab === -1) return [];
    return [{ isRegularFile: entry.startsWith('100'), file: entry.slice(tab + 1) }];
  });

/**
 * Copies the checked out commit's regular files into a temporary directory that goes with the
 * scope: no `.git`, no symlinks or submodules, no untracked files, and no agent configuration.
 */
export const makeAgentWorkspace = Effect.fn('workspace.make')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs
    .makeTempDirectoryScoped({ prefix: 'codetinder-workspace-' })
    .pipe(Effect.flatMap(fs.realPath), Effect.orDie);
  const files = parseIndex(yield* git(root, ['ls-files', '--stage', '-z']))
    .filter(({ isRegularFile, file }) => isRegularFile && !isStripped(file))
    .map(({ file }) => file);
  if (files.length > 0) {
    yield* git(
      root,
      ['checkout-index', '-z', '--stdin', `--prefix=${dir}/`],
      files.map(file => `${file}\0`).join(''),
    );
  }
  const copied = yield* Effect.forEach(
    files,
    file =>
      fs.stat(path.join(dir, file)).pipe(
        Effect.orDie,
        Effect.map(info => [file, describeFile(info)] as const),
      ),
    { concurrency: 64 },
  );
  return { dir, copied: new Map(copied) } satisfies AgentWorkspace;
});

type Entry = { readonly file: string; readonly info: Option.Option<FileSystem.File.Info> };

/** Every file and symlink under `dir`, never following a symlink, whose `info` is none. */
const listEntries = (
  dir: string,
  parent = '',
): Effect.Effect<Entry[], never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(path.join(dir, parent)).pipe(Effect.orDie);
    const entries = yield* Effect.forEach(
      names.filter(name => !STRIPPED_NAMES.has(name.toLowerCase())),
      name =>
        Effect.gen(function* () {
          const file = parent === '' ? name : `${parent}/${name}`;
          const location = path.join(dir, file);
          const isSymlink = yield* fs.readLink(location).pipe(Effect.isSuccess);
          if (isSymlink) return [{ file, info: Option.none() }];
          const info = yield* fs.stat(location).pipe(Effect.orDie);
          if (info.type === 'Directory') return yield* listEntries(dir, file);
          return [{ file, info: Option.some(info) }];
        }),
      { concurrency: 16 },
    );
    return entries.flat();
  });

type Change =
  | { readonly _tag: 'Patch'; readonly patch: FilePatch }
  | { readonly _tag: 'Rejected'; readonly file: string; readonly reason: string };

/**
 * What the agent changed in its copy, as the only patches that may leave it: an edit to the text of
 * a regular file that was there before, in the pull request, and that a rewrite may touch
 * (`isRewritable`). Anything else it did is rejected, with why.
 */
export const collectRewrite = Effect.fn('workspace.collectRewrite')(function* ({
  root,
  workspace: { dir, copied },
  changedFiles,
}: {
  readonly root: string;
  readonly workspace: AgentWorkspace;
  readonly changedFiles: ReadonlySet<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rejected = (file: string, reason: string): Change[] => [{ _tag: 'Rejected', file, reason }];

  const judge = Effect.fnUntraced(function* ({ file, info }: Entry) {
    if (Option.isNone(info)) return rejected(file, 'it is a symlink');
    if (info.value.type !== 'File') return rejected(file, "it isn't a regular file");
    const before = copied.get(file);
    if (before === undefined) return rejected(file, 'it is a new file');
    const after = describeFile(info.value);
    if (after.executeBits !== before.executeBits || after.isReadable !== before.isReadable) {
      return rejected(file, 'its mode changed');
    }
    if (after.stamp === before.stamp) return [];
    if (!isRewritable(file, changedFiles)) return rejected(file, 'a rewrite may not change it');
    const bytes = yield* fs.readFile(path.join(dir, file)).pipe(Effect.option);
    if (Option.isNone(bytes)) return rejected(file, 'it is not readable');
    const content = decodeUtf8(bytes.value);
    if (Option.isNone(content)) return rejected(file, "it isn't UTF-8 text");
    const original = yield* readPlainFile(root, file);
    if (Option.isNone(original) || original.value._tag === 'NotUtf8') {
      return rejected(file, "the original isn't a plain text file");
    }
    if (original.value.content === content.value) return [];
    return [{ _tag: 'Patch', patch: { path: file, content: content.value } }] satisfies Change[];
  });

  const changes = (yield* Effect.forEach(yield* listEntries(dir), judge, {
    concurrency: 16,
  })).flat();
  return {
    patches: changes.flatMap(change => (change._tag === 'Patch' ? [change.patch] : [])),
    rejected: changes.filter(change => change._tag === 'Rejected'),
  };
});

/** Runs `use` with the patches written into the checkout, and puts the originals back after it. */
export const withPatches = Effect.fn('workspace.withPatches')(function* <A, E, R>(
  root: string,
  patches: readonly FilePatch[],
  use: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeAll = (files: readonly FilePatch[]) =>
    Effect.forEach(files, file => fs.writeFileString(path.join(root, file.path), file.content), {
      discard: true,
    }).pipe(Effect.orDie);
  const originals = yield* Effect.forEach(patches, ({ path: file }) =>
    readPlainFile(root, file).pipe(
      Effect.flatMap(read =>
        Option.isSome(read) && read.value._tag === 'Text'
          ? Effect.succeed({ path: file, content: read.value.content })
          : userError(`${file} is no longer a plain text file in the checkout`),
      ),
    ),
  );
  return yield* Effect.acquireUseRelease(
    writeAll(patches),
    () => use,
    () => writeAll(originals),
  );
});
