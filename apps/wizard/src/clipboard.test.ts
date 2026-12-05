import { tmpdir } from 'node:os';
import { endedProcess, testLayer } from '@codetinder/cli-core/testing';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import type * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Stream from 'effect/Stream';
import { Clipboard } from './clipboard';

type Ran = {
  readonly line: string;
  readonly stdin: string;
  readonly options: ChildProcess.CommandOptions;
};

/** Uses the clipboard of a `platform` that has `programs`, running none of them. */
const withClipboard = <A, E>(
  {
    platform,
    programs = [],
    env = {},
    exitCode = 0,
  }: {
    readonly platform: NodeJS.Platform;
    readonly programs?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly exitCode?: number;
  },
  use: (clipboard: Clipboard['Service'], ran: readonly Ran[]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
    yield* Effect.forEach(programs, name =>
      fs.writeFileString(path.join(bin, name), '', { mode: 0o755 }),
    );
    const ran: Ran[] = [];
    const spawner = ChildProcessSpawner.make(command =>
      Effect.gen(function* () {
        if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
        const { stdin } = command.options;
        ran.push({
          line: [command.command, ...command.args].join(' '),
          stdin: Stream.isStream(stdin)
            ? yield* Stream.mkString(Stream.decodeText(stdin)).pipe(Effect.orDie)
            : '',
          options: command.options,
        });
        return endedProcess({ exitCode, stdout: 'held' });
      }),
    );
    return yield* Effect.flatMap(Clipboard, clipboard => use(clipboard, ran)).pipe(
      Effect.provide(
        Clipboard.layerFor(platform).pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
      Effect.provide(testLayer({ PATH: bin, ...env })),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

const WAYLAND = { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };

describe('Clipboard', () => {
  for (const { name, world, copy, clear, paste } of [
    {
      name: 'macOS',
      world: { platform: 'darwin' },
      copy: 'pbcopy',
      clear: 'pbcopy',
      paste: 'pbpaste',
    },
    {
      name: 'Windows',
      world: { platform: 'win32' },
      copy: 'clip',
      clear: 'clip',
      paste: 'powershell -NoProfile -NonInteractive -Command Get-Clipboard -Raw',
    },
    {
      name: 'Wayland',
      world: { platform: 'linux', programs: ['xclip', 'wl-copy'], env: WAYLAND },
      copy: 'wl-copy',
      clear: 'wl-copy --clear',
      paste: 'wl-paste --no-newline',
    },
    {
      name: 'X11 with xclip',
      world: { platform: 'linux', programs: ['xclip', 'xsel'], env: WAYLAND },
      copy: 'xclip -selection clipboard',
      clear: 'xclip -selection clipboard',
      paste: 'xclip -selection clipboard -o',
    },
    {
      name: 'X11 with xsel',
      world: { platform: 'linux', programs: ['xsel'], env: { DISPLAY: ':0' } },
      copy: 'xsel --clipboard --input',
      clear: 'xsel --clipboard --clear',
      paste: 'xsel --clipboard --output',
    },
  ] as const) {
    it.live(`copies over stdin, clears and reads on ${name}`, () =>
      withClipboard(world, (clipboard, ran) =>
        Effect.gen(function* () {
          assert.isTrue(yield* clipboard.isAvailable());
          yield* clipboard.copy('the $(key)');
          yield* clipboard.copy('');
          assert.deepStrictEqual(yield* clipboard.read(), Option.some('held'));
          assert.deepStrictEqual(
            ran.map(({ line, stdin }) => [line, stdin]),
            [
              [copy, 'the $(key)'],
              [clear, ''],
              [paste, ''],
            ],
          );
          for (const { options } of ran) {
            assert.property(options.env, 'CODETINDER_REPO_PRIVATE_KEY');
            assert.isUndefined(options.env?.CODETINDER_REPO_PRIVATE_KEY);
            assert.strictEqual(options.cwd, tmpdir());
          }
          // Or the child that serves the text on Linux would hang it, or be stopped.
          assert.include(ran[0]?.options, { stdout: 'ignore', stderr: 'ignore', detached: false });
        }),
      ),
    );
  }

  for (const [name, world] of Object.entries({
    'no clipboard program': { platform: 'linux', env: WAYLAND },
    'no display': { platform: 'linux', programs: ['wl-copy', 'xclip', 'xsel'] },
  } as const)) {
    it.live(`is unavailable on Linux with ${name}`, () =>
      withClipboard(world, (clipboard, ran) =>
        Effect.gen(function* () {
          assert.isFalse(yield* clipboard.isAvailable());
          assert.strictEqual((yield* Effect.exit(clipboard.copy('key')))._tag, 'Failure');
          assert.deepStrictEqual(yield* clipboard.read(), Option.none());
          assert.deepStrictEqual(ran, []);
        }),
      ),
    );
  }

  it.live("never hands the key to a program of the checkout's own", () =>
    withClipboard(
      { platform: 'darwin', env: { PATH: '/repo/node_modules/.bin:/usr/bin:/bin' } },
      (clipboard, ran) =>
        Effect.gen(function* () {
          yield* clipboard.copy('key');
          yield* clipboard.read();
          assert.strictEqual(ran.length, 2);
          for (const { options } of ran) assert.strictEqual(options.env?.PATH, '/usr/bin:/bin');
        }),
    ),
  );

  it.live('says when a program fails', () =>
    withClipboard({ platform: 'darwin', exitCode: 1 }, clipboard =>
      Effect.gen(function* () {
        assert.strictEqual((yield* Effect.flip(clipboard.copy('key')))._tag, 'ClipboardError');
        assert.deepStrictEqual(yield* clipboard.read(), Option.none());
      }),
    ),
  );
});
