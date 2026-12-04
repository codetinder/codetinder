import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Redacted from 'effect/Redacted';
import * as Stream from 'effect/Stream';
import { CliAuthBrowserOpener } from './approval';
import { Clipboard, ClipboardError } from './clipboard';
import { saveRepoPrivateKey } from './repo-key';
import {
  consoleText,
  endedProcess,
  REPO_PRIVATE_KEY,
  testLayer,
  typingTerminal,
} from './test-support';

const SECRETS_URL = 'https://github.com/ada/engine/settings/secrets/actions';
const SAVE_LINE = 'gh secret set CODETINDER_REPO_PRIVATE_KEY --repo github.com/ada/engine';
const RECOVERY = 'Here is how to make a new one.';

const makeClipboard = ({
  isAvailable = true,
  failingCopies = 0,
  isReadable = true,
  replacement,
}: {
  readonly isAvailable?: boolean;
  readonly failingCopies?: number;
  readonly isReadable?: boolean;
  /** What the developer copies over the key. */
  readonly replacement?: string;
} = {}) => {
  /** Everything it has held. */
  const held: string[] = [];
  let copyCount = 0;
  const service: Clipboard['Service'] = {
    isAvailable: () => Effect.succeed(isAvailable),
    copy: text =>
      Effect.suspend(() => {
        copyCount += 1;
        if (copyCount <= failingCopies) return Effect.fail(new ClipboardError({ message: 'no' }));
        held.push(text);
        return Effect.void;
      }),
    read: () =>
      Effect.sync(() =>
        isReadable ? Option.some(replacement ?? held.at(-1) ?? '') : Option.none(),
      ),
  };
  return { held, service };
};

/** Saves the key, with `typed` typed at the prompts in turn; none for no terminal. */
const save = ({
  typed,
  clipboard = makeClipboard(),
  hasGh = false,
  yes = false,
  isGhFailing = false,
}: {
  readonly typed?: readonly string[];
  readonly clipboard?: ReturnType<typeof makeClipboard>;
  readonly hasGh?: boolean;
  readonly yes?: boolean;
  readonly isGhFailing?: boolean;
}) =>
  Effect.gen(function* () {
    const ran: { readonly line: string; readonly stdin: string }[] = [];
    const opened: string[] = [];
    const spawner = ChildProcessSpawner.make(command =>
      Effect.gen(function* () {
        if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
        const { stdin } = command.options;
        ran.push({
          line: [command.command, ...command.args].join(' '),
          stdin: Stream.isStream(stdin)
            ? yield* Stream.mkString(Stream.decodeText(stdin)).pipe(Effect.orDie)
            : '',
        });
        return endedProcess(
          isGhFailing ? { exitCode: 1, stderr: `HTTP 403: ${REPO_PRIVATE_KEY} not allowed\n` } : {},
        );
      }),
    );
    const { layer: terminalLayer, screen } = yield* typingTerminal(typed ?? []);
    const exit = yield* saveRepoPrivateKey({
      repo: 'ada/engine',
      privateKey: Redacted.make(REPO_PRIVATE_KEY),
      recovery: RECOVERY,
      hasGh,
      isInteractive: typed !== undefined,
      yes,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(Clipboard, clipboard.service),
          Layer.succeed(CliAuthBrowserOpener, {
            open: url => Effect.sync(() => void opened.push(url)),
          }),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          terminalLayer,
        ),
      ),
      Effect.exit,
    );
    return {
      exit,
      ran,
      opened,
      held: clipboard.held,
      output: `${yield* consoleText}\n${screen.join('')}`,
    };
  }).pipe(Effect.provide(testLayer()));

describe('saving the private key with gh', () => {
  it.effect('pipes it over stdin, and prints none of it', () =>
    Effect.gen(function* () {
      const { exit, ran, output } = yield* save({ hasGh: true });
      assert.strictEqual(exit._tag, 'Success');
      assert.deepStrictEqual(ran, [{ line: SAVE_LINE, stdin: REPO_PRIVATE_KEY }]);
      assert.include(output, 'Saved CODETINDER_REPO_PRIVATE_KEY in GitHub Secrets.');
      assert.notInclude(output, REPO_PRIVATE_KEY);
    }),
  );

  it.effect('falls back to saving it by hand when gh fails, with its complaint scrubbed', () =>
    Effect.gen(function* () {
      // Copy and open, done.
      const { exit, held, opened, output } = yield* save({
        hasGh: true,
        isGhFailing: true,
        typed: ['', ''],
      });
      assert.strictEqual(exit._tag, 'Success');
      assert.include(
        output,
        "`gh` couldn't save CODETINDER_REPO_PRIVATE_KEY: HTTP 403: *** not allowed",
      );
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY, '']);
      assert.deepStrictEqual(opened, [SECRETS_URL]);
      assert.notInclude(output, REPO_PRIVATE_KEY);
    }),
  );

  it.effect('fails with how to recover when it may not ask', () =>
    Effect.gen(function* () {
      for (const world of [{}, { yes: true, typed: [] }]) {
        const { exit, held } = yield* save({ hasGh: true, isGhFailing: true, ...world });
        assert.strictEqual(exit._tag, 'Failure');
        assert.include(JSON.stringify(exit), RECOVERY);
        assert.notInclude(JSON.stringify(exit), REPO_PRIVATE_KEY);
        assert.deepStrictEqual(held, []);
      }
    }),
  );
});

describe('saving the private key by hand', () => {
  it.effect('copies it, opens GitHub Secrets, and clears the clipboard once saved', () =>
    Effect.gen(function* () {
      const { exit, ran, held, opened, output } = yield* save({ typed: ['', ''] });
      assert.strictEqual(exit._tag, 'Success');
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY, '']);
      assert.deepStrictEqual(opened, [SECRETS_URL]);
      assert.include(
        output,
        `Save it at:   ${SECRETS_URL}\nSecret name:  CODETINDER_REPO_PRIVATE_KEY`,
      );
      assert.include(output, 'Done, I saved it');
      assert.include(output, 'Cleared the key from your clipboard.');
      assert.notInclude(output, REPO_PRIVATE_KEY);
      assert.deepStrictEqual(ran, []);
    }),
  );

  it.effect('copies it again when asked, and opens nothing for a copy alone', () =>
    Effect.gen(function* () {
      // Copy only, copy again, done.
      const { held, opened } = yield* save({ typed: ['down', '', 'down', '', ''] });
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY, REPO_PRIVATE_KEY, '']);
      assert.deepStrictEqual(opened, []);
    }),
  );

  it.effect('leaves alone what was copied over the key', () =>
    Effect.gen(function* () {
      const clipboard = makeClipboard({ replacement: 'a shopping list' });
      const { held, output } = yield* save({ typed: ['', ''], clipboard });
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY]);
      assert.notInclude(output, 'Cleared');
    }),
  );

  it.effect('says so when the clipboard may still hold the key', () =>
    Effect.gen(function* () {
      const clipboard = makeClipboard({ isReadable: false });
      const { held, output } = yield* save({ typed: ['', ''], clipboard });
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY]);
      assert.include(output, 'Your clipboard may still hold the key');
    }),
  );

  it.effect('reveals the key only when asked, and copies nothing then', () =>
    Effect.gen(function* () {
      // Reveal, done.
      const { held, opened, output } = yield* save({ typed: ['down', 'down', '', ''] });
      assert.include(output, `\n${REPO_PRIVATE_KEY}\n`);
      assert.deepStrictEqual(held, []);
      assert.deepStrictEqual(opened, []);
    }),
  );

  for (const [name, clipboard, typed] of [
    ['without a clipboard', makeClipboard({ isAvailable: false }), ['', '']],
    // The copy fails, so it asks again without one.
    ['when the copy fails', makeClipboard({ failingCopies: 1 }), ['', '', '']],
  ] as const) {
    it.effect(`offers to open GitHub Secrets and reveal the key ${name}`, () =>
      Effect.gen(function* () {
        const { exit, held, opened, output } = yield* save({ typed, clipboard });
        assert.strictEqual(exit._tag, 'Success');
        assert.include(output, 'Open GitHub Secrets and reveal key in terminal');
        assert.include(output, REPO_PRIVATE_KEY);
        assert.notInclude(output, 'Copy key to clipboard again');
        assert.deepStrictEqual(held, []);
        // Not for the copy that failed.
        assert.deepStrictEqual(opened, [SECRETS_URL]);
      }),
    );
  }

  it.effect('clears the clipboard, and says how to recover, when stopped before the end', () =>
    Effect.gen(function* () {
      const { exit, held, output } = yield* save({ typed: [''] });
      assert.include(JSON.stringify(exit), 'QuitError');
      assert.deepStrictEqual(held, [REPO_PRIVATE_KEY, '']);
      assert.include(output, `this key is gone. ${RECOVERY}`);
      assert.notInclude(output, REPO_PRIVATE_KEY);
    }),
  );
});
