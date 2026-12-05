import { type ProjectSandbox, runProjectBinary } from '@codetinder/cli-core';
import {
  errorsIn,
  firstErrorIn,
  hasSourceErrors,
  isTypeScriptFile,
  type RoundAnswer,
  typecheckFiles,
  typecheckTsconfig,
} from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';

const TSC_PATH = 'node_modules/.bin/tsc';
const TYPECHECK_TSCONFIG = '.codetinder-typecheck.tsconfig.json';

/** `tsc --showConfig` prints the config with its comments gone; only references matter here. */
const ResolvedConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    references: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
  }),
);

/** A card with its place in the answer, 1-based: the number its typecheck file is named for. */
export type NumberedCard = { readonly number: number; readonly card: RoundAnswer['cards'][number] };

export const numberCards = (cards: RoundAnswer['cards']): NumberedCard[] =>
  cards.map((card, index) => ({ number: index + 1, card }));

/** A card named in a log line by its number and its operation. */
export const cardLabel = ({ number, card }: NumberedCard) => `card ${number} (${card.operation})`;

export type FailedCard = { readonly numbered: NumberedCard; readonly errors: readonly string[] };

/**
 * How the typecheck went: not run, unable to check the sources (`Skipped`), failing on the
 * function as written (`Rejected`: its context is incomplete or wrong), or `Checked`, each card
 * passing or failing.
 */
export type Typecheck =
  | { readonly _tag: 'Unchecked'; readonly reason: string }
  | { readonly _tag: 'Skipped'; readonly reason: string }
  | { readonly _tag: 'Rejected'; readonly reason: string; readonly errors: readonly string[] }
  | {
      readonly _tag: 'Checked';
      readonly cards: readonly NumberedCard[];
      readonly failed: readonly FailedCard[];
    };

/** The tsconfig nearest above `dir`, never past the repository's root. */
const nearestTsconfig = (
  root: string,
  dir: string,
): Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const candidate = path.join(dir, 'tsconfig.json');
    if (yield* fs.exists(candidate).pipe(Effect.orDie)) return Option.some(candidate);
    return dir === root ? Option.none() : yield* nearestTsconfig(root, path.dirname(dir));
  });

const tsc = (sandbox: ProjectSandbox, args: readonly string[]) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* runProjectBinary({
      sandbox,
      command: path.join(sandbox.root, TSC_PATH),
      args: [...args, '--pretty', 'false'],
    });
  });

/** The config's references. One tsc can't read has none here: the typecheck then reports it. */
const referencesOf = Effect.fn('typecheck.referencesOf')(function* (
  sandbox: ProjectSandbox,
  tsconfig: string,
) {
  const { output } = yield* tsc(sandbox, ['-p', tsconfig, '--showConfig']);
  return Option.match(Schema.decodeOption(ResolvedConfigSchema)(output), {
    onNone: () => [],
    onSome: ({ references }) => references ?? [],
  });
});

/** The files `tsc` lists for a config, dependencies aside. */
const listProject = Effect.fn('typecheck.listProject')(function* (
  sandbox: ProjectSandbox,
  tsconfig: string,
) {
  const path = yield* Path.Path;
  const { output } = yield* tsc(sandbox, ['-p', tsconfig, '--listFilesOnly']);
  const files = output
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.includes('/node_modules/'))
    .map(line => path.resolve(sandbox.root, line));
  return { tsconfig, files };
});

/**
 * The project the function belongs to. A solution-style root (`files: []`, `references`) inherits
 * no compiler options, so the reference that includes the function is the one to extend; without
 * one, the nearest tsconfig.
 */
const owningProject = Effect.fn('typecheck.owningProject')(function* (
  sandbox: ProjectSandbox,
  nearest: string,
  file: string,
) {
  const path = yield* Path.Path;
  const references = yield* referencesOf(sandbox, nearest);
  const candidates = yield* Effect.forEach(
    references,
    ({ path: referencePath }) =>
      listProject(sandbox, path.resolve(path.dirname(nearest), referencePath)),
    { concurrency: 4 },
  );
  const owner = candidates.find(({ files }) => files.includes(file));
  return owner ?? (yield* listProject(sandbox, nearest));
});

const unchecked = (reason: string): Typecheck => ({ _tag: 'Unchecked', reason });

/** The first line of tsc's output, which says why it couldn't check the sources. */
const firstLine = (output: string, exitCode: number): string =>
  output
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '') ?? `tsc exited with code ${exitCode}`;

/**
 * Typechecks the function as written and each card's after with the project's own compiler, from
 * files beside the function's, so its imports resolve as they do there.
 */
export const typecheck = Effect.fn('typecheck.run')(function* (
  sandbox: ProjectSandbox,
  answer: RoundAnswer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { root } = sandbox;

  if (!isTypeScriptFile(answer.target.file)) return unchecked('the function is not TypeScript');
  if (!(yield* fs.exists(path.join(root, TSC_PATH)).pipe(Effect.orDie))) {
    return unchecked(`${TSC_PATH} is missing`);
  }
  const targetFile = path.join(root, answer.target.file);
  const dir = path.dirname(targetFile);
  const nearest = yield* nearestTsconfig(root, dir);
  if (Option.isNone(nearest)) return unchecked('no tsconfig.json above the function');

  const project = yield* owningProject(sandbox, nearest.value, targetFile);
  const ambient = project.files.filter(file => file.endsWith('.d.ts'));

  const files = typecheckFiles(answer);
  const checkedFiles = [files.original, ...files.cards];
  // Beside the project's own: an inherited `types: ["./…"]` resolves from the config extending it.
  const tsconfigPath = path.join(path.dirname(project.tsconfig), TYPECHECK_TSCONFIG);
  const writes = [
    ...checkedFiles.map(({ name, text }) => ({ file: path.join(dir, name), text })),
    {
      file: tsconfigPath,
      text: typecheckTsconfig({
        extendsPath: project.tsconfig,
        files: [...checkedFiles.map(({ name }) => path.join(dir, name)), ...ambient],
      }),
    },
  ];
  const { output, exitCode } = yield* Effect.acquireUseRelease(
    Effect.forEach(writes, ({ file, text }) => fs.writeFileString(file, text), {
      discard: true,
    }).pipe(Effect.orDie),
    () => tsc(sandbox, ['-p', tsconfigPath]),
    () =>
      Effect.forEach(writes, ({ file }) => fs.remove(file, { force: true }), {
        discard: true,
      }).pipe(Effect.orDie),
  );

  const originalError = firstErrorIn(output, files.original.name);
  if (originalError !== undefined) {
    return {
      _tag: 'Rejected',
      reason: `the picked function doesn't typecheck with its context: ${originalError}`,
      errors: errorsIn(output, files.original),
    } satisfies Typecheck;
  }
  if (exitCode !== 0 && !hasSourceErrors(output)) {
    return {
      _tag: 'Skipped',
      reason: `TypeScript couldn't check the picked function: ${firstLine(output, exitCode)}`,
    } satisfies Typecheck;
  }

  const checked = files.cards.map((file, index) => ({
    numbered: { number: index + 1, card: file.card },
    errors: errorsIn(output, file),
  }));
  return {
    _tag: 'Checked',
    cards: checked.filter(({ errors }) => errors.length === 0).map(({ numbered }) => numbered),
    failed: checked.filter(({ errors }) => errors.length > 0),
  } satisfies Typecheck;
});
