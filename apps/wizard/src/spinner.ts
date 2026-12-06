import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Ref from 'effect/Ref';
import * as Stdio from 'effect/Stdio';
import * as Terminal from 'effect/Terminal';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
const ESC = String.fromCodePoint(0x1b);
const CLEAR_LINE = `\r${ESC}[2K`;
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const FRAME_INTERVAL = '80 millis';

const fitToColumns = (message: string, columns: number): string => {
  if (columns <= 0) return message;
  // Reserve two columns for the spinner glyph and space, plus one so the line never wraps.
  const maxLength = columns - 3;
  if (maxLength <= 1) return '';
  if (message.length <= maxLength) return message;
  return `${message.slice(0, maxLength - 1)}…`;
};

/**
 * Runs `effect` while rendering a single-line terminal spinner, then interrupts the spinner fiber,
 * erases its line, and restores the cursor on every exit path (success, failure, or interruption).
 */
export const withSpinner = Effect.fn('spinner.withSpinner')(function* <A, E, R>(
  message: string,
  effect: Effect.Effect<A, E, R>,
) {
  const stdio = yield* Stdio.Stdio;
  if (!(yield* stdio.stdoutIsTerminal)) {
    yield* Console.log(message);
    return yield* effect;
  }
  const terminal = yield* Terminal.Terminal;
  const display = (text: string) => terminal.display(text).pipe(Effect.ignore);
  const frameIndexRef = yield* Ref.make(0);
  const renderFrame = Effect.gen(function* () {
    const columns = yield* terminal.columns;
    const label = fitToColumns(message, columns);
    const frameIndex = yield* Ref.getAndUpdate(
      frameIndexRef,
      current => (current + 1) % SPINNER_FRAMES.length,
    );
    const frame = SPINNER_FRAMES[frameIndex] ?? SPINNER_FRAMES[0];
    yield* display(`${CLEAR_LINE}${label === '' ? frame : `${frame} ${label}`}`);
  });
  const spinLoop = Effect.sleep(FRAME_INTERVAL).pipe(Effect.andThen(renderFrame), Effect.forever);
  return yield* Effect.acquireUseRelease(
    display(HIDE_CURSOR).pipe(
      Effect.andThen(renderFrame),
      Effect.andThen(Effect.forkChild(spinLoop)),
    ),
    () => effect,
    fiber => Fiber.interrupt(fiber).pipe(Effect.andThen(display(`${CLEAR_LINE}${SHOW_CURSOR}`))),
  );
});
