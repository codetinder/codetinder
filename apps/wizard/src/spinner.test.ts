import { consoleText } from '@codetinder/cli-core/testing';
import { assert, describe, it } from '@effect/vitest';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';
import * as Stdio from 'effect/Stdio';
import * as Terminal from 'effect/Terminal';
import * as TestClock from 'effect/testing/TestClock';
import * as TestConsole from 'effect/testing/TestConsole';
import { withSpinner } from './spinner';

const ESC = String.fromCodePoint(0x1b);
const CLEAR_AND_SHOW = `\r${ESC}[2K${ESC}[?25h`;
const BRAILLE_SPINNER = /[\u2800-\u28ff]/u;

const visibleScreen = (raw: string): string => {
  const lines = [''];
  for (const token of raw.split(new RegExp(`(\\n|\\r${ESC}\\[2K|${ESC}\\[2K\\r)`))) {
    if (token === '\n') {
      lines.push('');
    } else if (token === `\r${ESC}[2K` || token === `${ESC}[2K\r`) {
      lines[lines.length - 1] = '';
    } else {
      lines[lines.length - 1] = `${lines.at(-1) ?? ''}${token}`;
    }
  }
  return lines.join('\n');
};

const makeTerminal = ({ columns = 120, isStdoutTerminal = true } = {}) => {
  const frames: string[] = [];
  const layer = Layer.mergeAll(
    Layer.fresh(TestConsole.layer),
    Stdio.layerTest({ stdoutIsTerminal: Effect.succeed(isStdoutTerminal) }),
    Layer.succeed(
      Terminal.Terminal,
      Terminal.make({
        columns: Effect.succeed(columns),
        rows: Effect.succeed(40),
        readInput: Queue.make(),
        readLine: Effect.fail(new Terminal.QuitError({})),
        display: text => Effect.sync(() => void frames.push(text)),
      }),
    ),
  );
  return { frames, layer };
};

describe('withSpinner', () => {
  it.effect('animates frames while waiting and clears the line on success', () => {
    const { frames, layer } = makeTerminal();
    return Effect.gen(function* () {
      const done = yield* Deferred.make<string>();
      const running = yield* Effect.forkChild(
        withSpinner('Reading ada/engine…', Deferred.await(done)),
      );
      yield* TestClock.adjust('0 millis');
      assert.isTrue(frames.some(frame => frame.includes('⠋ Reading ada/engine…')));

      yield* TestClock.adjust('80 millis');
      assert.isTrue(frames.some(frame => frame.includes('⠙ Reading ada/engine…')));

      yield* TestClock.adjust('80 millis');
      assert.isTrue(frames.some(frame => frame.includes('⠹ Reading ada/engine…')));

      yield* Deferred.succeed(done, 'ok');
      assert.strictEqual(yield* Fiber.join(running), 'ok');
      assert.strictEqual(frames.at(-1), CLEAR_AND_SHOW);
      assert.notMatch(visibleScreen(frames.join('')), BRAILLE_SPINNER);

      const countAfterExit = frames.length;
      yield* TestClock.adjust('1 second');
      assert.strictEqual(frames.length, countAfterExit);
    }).pipe(Effect.provide(layer));
  });

  it.effect('stops and clears the line when the wrapped effect fails', () => {
    const { frames, layer } = makeTerminal();
    return Effect.gen(function* () {
      const done = yield* Deferred.make<never, string>();
      const running = yield* Effect.forkChild(
        withSpinner('Reading ada/engine…', Deferred.await(done)),
      );
      yield* TestClock.adjust('80 millis');
      yield* Deferred.fail(done, 'boom');
      const error = yield* Effect.flip(Fiber.join(running));
      assert.strictEqual(error, 'boom');
      assert.strictEqual(frames.at(-1), CLEAR_AND_SHOW);
      assert.notMatch(visibleScreen(frames.join('')), BRAILLE_SPINNER);

      const countAfterExit = frames.length;
      yield* TestClock.adjust('1 second');
      assert.strictEqual(frames.length, countAfterExit);
    }).pipe(Effect.provide(layer));
  });

  it.effect('stops and clears the line when interrupted', () => {
    const { frames, layer } = makeTerminal();
    return Effect.gen(function* () {
      const running = yield* Effect.forkChild(withSpinner('Reading ada/engine…', Effect.never));
      yield* TestClock.adjust('80 millis');
      yield* Fiber.interrupt(running);
      assert.strictEqual(frames.at(-1), CLEAR_AND_SHOW);
      assert.notMatch(visibleScreen(frames.join('')), BRAILLE_SPINNER);

      const countAfterExit = frames.length;
      yield* TestClock.adjust('1 second');
      assert.strictEqual(frames.length, countAfterExit);
    }).pipe(Effect.provide(layer));
  });

  it.effect('logs a plain line without spinner glyphs when stdout is not a terminal', () => {
    const { frames, layer } = makeTerminal({ isStdoutTerminal: false });
    return Effect.gen(function* () {
      const value = yield* withSpinner('Reading ada/engine…', Effect.succeed(42));
      assert.strictEqual(value, 42);
      assert.deepStrictEqual(frames, []);
      assert.strictEqual(yield* consoleText, 'Reading ada/engine…');
    }).pipe(Effect.provide(layer));
  });

  it.effect('truncates long labels to avoid wrapping across terminal lines', () => {
    const { frames, layer } = makeTerminal({ columns: 18 });
    return Effect.gen(function* () {
      yield* withSpinner('Reading organization/very-long-repository-name…', Effect.void);
      const rendered = frames.find(frame => frame.includes('⠋ ')) ?? '';
      const plain = rendered.replaceAll(`\r${ESC}[2K`, '');
      assert.isAtMost(plain.length, 17);
      assert.isTrue(plain.endsWith('…'));
      assert.strictEqual(frames.at(-1), CLEAR_AND_SHOW);
    }).pipe(Effect.provide(layer));
  });
});
