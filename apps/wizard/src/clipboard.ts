import { tmpdir } from 'node:os';
import {
  CREDENTIAL_ENV_NAMES,
  cleanToolEnv,
  isProgramInstalled,
  runCaptured,
} from '@codetinder/cli-core';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import type * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import type * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';

type ClipboardCommand = { readonly command: string; readonly args: readonly string[] };

/** A system's clipboard programs. What is copied goes in over stdin, never as an argument. */
type ClipboardTool = {
  readonly copy: ClipboardCommand;
  readonly paste: ClipboardCommand;
  /** For a program that doesn't take an empty stdin as an empty clipboard. */
  readonly clear?: ClipboardCommand;
};

const MACOS: ClipboardTool = {
  copy: { command: 'pbcopy', args: [] },
  paste: { command: 'pbpaste', args: [] },
};

const WINDOWS: ClipboardTool = {
  copy: { command: 'clip', args: [] },
  paste: {
    command: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
  },
};

/** Each works only in a session of the display server whose variable is set. */
const LINUX: readonly (ClipboardTool & { readonly displayEnvName: string })[] = [
  {
    displayEnvName: 'WAYLAND_DISPLAY',
    copy: { command: 'wl-copy', args: [] },
    paste: { command: 'wl-paste', args: ['--no-newline'] },
    clear: { command: 'wl-copy', args: ['--clear'] },
  },
  {
    displayEnvName: 'DISPLAY',
    copy: { command: 'xclip', args: ['-selection', 'clipboard'] },
    paste: { command: 'xclip', args: ['-selection', 'clipboard', '-o'] },
  },
  {
    displayEnvName: 'DISPLAY',
    copy: { command: 'xsel', args: ['--clipboard', '--input'] },
    paste: { command: 'xsel', args: ['--clipboard', '--output'] },
    clear: { command: 'xsel', args: ['--clipboard', '--clear'] },
  },
];

const findTool = Effect.fn('clipboard.findTool')(function* (platform: NodeJS.Platform) {
  if (platform === 'darwin') return Option.some(MACOS);
  if (platform === 'win32') return Option.some(WINDOWS);
  const usable = yield* Effect.filter(LINUX, ({ displayEnvName, copy }) =>
    Config.NonEmptyString(displayEnvName).pipe(
      Effect.isSuccess,
      Effect.flatMap(hasDisplay =>
        hasDisplay ? isProgramInstalled(copy.command) : Effect.succeed(false),
      ),
    ),
  );
  return Option.fromNullishOr<ClipboardTool | undefined>(usable[0]);
});

export class ClipboardError extends Schema.TaggedError<ClipboardError>()('ClipboardError', {
  message: Schema.String,
}) {}

const copyFailed = () => new ClipboardError({ message: "couldn't copy to the clipboard" });

/** A clipboard whose owner doesn't answer would hang its reader. */
const TIMEOUT = '5 seconds';

/** The system's clipboard, for a secret the developer pastes somewhere themselves. */
export class Clipboard extends Context.Service<
  Clipboard,
  {
    readonly isAvailable: () => Effect.Effect<boolean>;
    /** Replaces what it holds; an empty text clears it. */
    readonly copy: (text: string) => Effect.Effect<void, ClipboardError>;
    /** What it holds, or none when that can't be told. */
    readonly read: () => Effect.Effect<Option.Option<string>>;
  }
>()('@codetinder/wizard/Clipboard') {
  static readonly layerFor = (platform: NodeJS.Platform) =>
    Layer.effect(
      Clipboard,
      Effect.gen(function* () {
        const context = yield* Effect.context<
          ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
        >();
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const tool = yield* Effect.cached(findTool(platform).pipe(Effect.provide(context)));
        return Clipboard.of({
          isAvailable: () => Effect.map(tool, Option.isSome),
          copy: Effect.fn('Clipboard.copy')(
            function* (text) {
              const { copy, clear } = yield* Effect.flatMap(tool, Effect.fromOption);
              const { command, args } = text === '' && clear !== undefined ? clear : copy;
              const exitCode = yield* spawner.exitCode(
                ChildProcess.make(command, args, {
                  // It is handed the private key: never to a program the checkout brought along.
                  cwd: tmpdir(),
                  env: yield* cleanToolEnv(),
                  extendEnv: true,
                  stdin: text === '' ? 'ignore' : Stream.make(text).pipe(Stream.encodeText),
                  // On Linux a child of it stays behind to serve the text: it would hold a pipe open,
                  // and be stopped with a process group of its own.
                  stdout: 'ignore',
                  stderr: 'ignore',
                  detached: false,
                }),
              );
              if (Number(exitCode) !== 0) return yield* copyFailed();
            },
            Effect.timeout(TIMEOUT),
            Effect.mapError(copyFailed),
          ),
          read: Effect.fn('Clipboard.read')(
            function* () {
              const { paste } = yield* Effect.flatMap(tool, Effect.fromOption);
              const { exitCode, stdout } = yield* runCaptured({
                ...paste,
                cwd: tmpdir(),
                inheritExcept: CREDENTIAL_ENV_NAMES,
              });
              if (exitCode !== 0) return yield* copyFailed();
              return stdout;
            },
            Effect.timeout(TIMEOUT),
            Effect.option,
            Effect.provide(context),
          ),
        });
      }),
    );

  static readonly layer = Clipboard.layerFor(process.platform);
}
