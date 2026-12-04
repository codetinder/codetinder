import { REPO_PRIVATE_KEY_SECRET_NAME, type RepoPrivateKey } from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Ref from 'effect/Ref';
import * as Result from 'effect/Result';
import { CliAuthBrowserOpener } from './approval';
import { Clipboard } from './clipboard';
import { githubRepoArg, runGh } from './gh';
import { userError } from './user-error';

export const secretsUrl = (repo: string) => `https://github.com/${repo}/settings/secrets/actions`;

/** The `gh` command that saves the key, which it reads from stdin. */
export const saveKeyArgs = (repo: string): readonly string[] => [
  'secret',
  'set',
  REPO_PRIVATE_KEY_SECRET_NAME,
  '--repo',
  githubRepoArg(repo),
];

type KeyAction = {
  readonly title: string;
  readonly isCopied?: boolean;
  readonly isOpened?: boolean;
  readonly isRevealed?: boolean;
};

const KEY_ACTIONS = {
  copyAndOpen: {
    title: 'Copy key to clipboard and open GitHub Secrets',
    isCopied: true,
    isOpened: true,
  },
  copy: { title: 'Copy key to clipboard only', isCopied: true },
  copyAgain: { title: 'Copy key to clipboard again', isCopied: true },
  openAndReveal: {
    title: 'Open GitHub Secrets and reveal key in terminal',
    isOpened: true,
    isRevealed: true,
  },
  open: { title: 'Open GitHub Secrets in browser', isOpened: true },
  reveal: { title: 'Reveal key in terminal', isRevealed: true },
} satisfies Readonly<Record<string, KeyAction>>;

const toChoice = (action: KeyAction) => ({ title: action.title, value: action });

/** Where a new private key goes, and how to get over its loss: it is kept nowhere else. */
type KeyDestination = {
  readonly repo: string;
  readonly privateKey: Redacted.Redacted<RepoPrivateKey>;
  readonly recovery: string;
};

/**
 * Has the developer save the key in GitHub themselves. It is shown only when they ask for that, and
 * a copy of it doesn't stay on their clipboard.
 */
const saveKeyByHand = Effect.fn('repoKey.saveByHand')(function* ({
  repo,
  privateKey,
  recovery,
}: KeyDestination) {
  const browser = yield* CliAuthBrowserOpener;
  const clipboard = yield* Clipboard;
  const key = Redacted.value(privateKey);
  const url = secretsUrl(repo);
  const canCopyRef = yield* Ref.make(yield* clipboard.isAvailable());
  const isCopiedRef = yield* Ref.make(false);

  /** Whether all of it was done: nothing is opened for a key that couldn't be copied. */
  const perform = Effect.fnUntraced(function* ({ isCopied, isOpened, isRevealed }: KeyAction) {
    if (isCopied) {
      // Set first: a copy that is cut off may have been made.
      yield* Ref.set(isCopiedRef, true);
      if (!(yield* clipboard.copy(key).pipe(Effect.isSuccess))) {
        yield* Ref.set(canCopyRef, false);
        yield* Console.log("Couldn't copy the key to your clipboard.");
        return false;
      }
      yield* Console.log('Copied the key to your clipboard.');
    }
    if (isRevealed) yield* Console.log(`\n${key}\n`);
    if (isOpened) yield* browser.open(url);
    return true;
  });

  const clearClipboard = Effect.gen(function* () {
    if (!(yield* Ref.get(isCopiedRef))) return;
    const held = yield* clipboard.read();
    // Whatever the developer has copied since is theirs to keep.
    if (Option.isSome(held) && held.value.trim() !== key) return;
    const isCleared = Option.isSome(held) && (yield* clipboard.copy('').pipe(Effect.isSuccess));
    yield* Console.log(
      isCleared
        ? 'Cleared the key from your clipboard.'
        : 'Your clipboard may still hold the key: copy something else to replace it.',
    );
  });

  const handOver = Effect.gen(function* () {
    yield* Console.log(`\nSave it at:   ${url}\nSecret name:  ${REPO_PRIVATE_KEY_SECRET_NAME}\n`);
    yield* Effect.suspend(() => Ref.get(canCopyRef)).pipe(
      Effect.flatMap(canCopy =>
        Prompt.Select<KeyAction>({
          message: `How do you want to add ${REPO_PRIVATE_KEY_SECRET_NAME} to GitHub?`,
          choices: (canCopy
            ? [KEY_ACTIONS.copyAndOpen, KEY_ACTIONS.copy, KEY_ACTIONS.reveal]
            : [KEY_ACTIONS.openAndReveal, KEY_ACTIONS.reveal]
          ).map(toChoice),
        }),
      ),
      Effect.flatMap(perform),
      Effect.repeat({ until: isDone => isDone }),
    );
    yield* Ref.get(canCopyRef).pipe(
      Effect.flatMap(canCopy =>
        Prompt.Select<KeyAction | undefined>({
          message: `Saved ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets?`,
          choices: [
            { title: 'Done, I saved it', value: undefined },
            ...[
              ...(canCopy ? [KEY_ACTIONS.copyAgain] : []),
              KEY_ACTIONS.open,
              KEY_ACTIONS.reveal,
            ].map(toChoice),
          ],
        }),
      ),
      Effect.tap(action => (action === undefined ? Effect.void : perform(action))),
      Effect.repeat({ until: action => action === undefined }),
    );
  });

  yield* handOver.pipe(
    Effect.tapErrorTag('QuitError', () =>
      Console.log(
        `\nIf you didn't finish saving ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub, this key is gone. ${recovery}`,
      ),
    ),
    Effect.ensuring(clearClipboard),
  );
});

/**
 * Saves a repository's new private key as its GitHub Actions secret: with `gh`, over stdin only since
 * an argument shows in a process list, or else by the developer's own hand.
 */
export const saveRepoPrivateKey = Effect.fn('repoKey.save')(function* ({
  hasGh,
  isInteractive,
  yes,
  ...destination
}: KeyDestination & {
  readonly hasGh: boolean;
  readonly isInteractive: boolean;
  readonly yes: boolean;
}) {
  if (!hasGh) return yield* saveKeyByHand(destination);
  const { repo, privateKey, recovery } = destination;
  const key = Redacted.value(privateKey);
  const saved = yield* runGh(saveKeyArgs(repo), key).pipe(Effect.result);
  if (Result.isSuccess(saved)) {
    return yield* Console.log(`Saved ${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets.`);
  }
  const complaint = `\`gh\` couldn't save ${REPO_PRIVATE_KEY_SECRET_NAME}: ${saved.failure.replaceAll(key, '***')}`;
  if (!isInteractive || yes) return yield* userError(`${complaint}\n\n${recovery}`);
  yield* Console.log(`\n${complaint}\n\nSave it yourself instead, so this key isn't lost:`);
  yield* saveKeyByHand(destination);
});
