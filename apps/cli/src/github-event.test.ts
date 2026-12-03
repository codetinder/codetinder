import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import { type RoundFlags, readRoundRequest } from './github-event';
import { testLayer } from './test-support';

const SHA = 'a'.repeat(40);

const noFlags: RoundFlags = {
  event: Option.none(),
  pr: Option.none(),
  headSha: Option.none(),
  commentId: Option.none(),
};

const read = (
  { event, payload }: { readonly event: string; readonly payload?: unknown },
  flags: Partial<RoundFlags> = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(file, JSON.stringify(payload));
    return yield* readRoundRequest({ ...noFlags, ...flags }).pipe(
      Effect.provide(testLayer({ GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: file })),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

const comment = (body: string) => ({
  event: 'issue_comment',
  payload: { issue: { number: 7, pull_request: {} }, comment: { id: 99, body } },
});

describe('readRoundRequest', () => {
  it.effect('reads a pull request event', () =>
    Effect.gen(function* () {
      const request = yield* read({
        event: 'pull_request',
        payload: { pull_request: { number: 7, head: { sha: SHA, ref: 'feature' } } },
      });
      assert.deepStrictEqual(
        request,
        Option.some({ event: 'pull_request', prNumber: 7, headSha: SHA }),
      );
    }),
  );

  it.effect('reads a round command, and no other comment that has the word', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* read(comment('/codetinder round')),
        Option.some({ event: 'issue_comment', prNumber: 7, commentId: 99 }),
      );
      assert.deepStrictEqual(yield* read(comment('another round of review?')), Option.none());
      assert.deepStrictEqual(yield* read(comment('> /codetinder round\n\nthanks')), Option.none());
    }),
  );

  it.effect('leaves a dispatch for codetinder.dev to resolve', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* read({ event: 'workflow_dispatch', payload: { inputs: {} } }),
        Option.some({ event: 'workflow_dispatch' }),
      );
    }),
  );

  it.effect('takes a pull request named by hand over the event', () =>
    Effect.gen(function* () {
      const request = yield* read(
        { event: 'push', payload: {} },
        { pr: Option.some(3), headSha: Option.some(SHA) },
      );
      assert.deepStrictEqual(
        request,
        Option.some({ event: 'workflow_dispatch', prNumber: 3, headSha: SHA }),
      );
    }),
  );

  it.effect('refuses an event it makes no rounds for', () =>
    Effect.gen(function* () {
      const { message } = yield* read({ event: 'push', payload: {} }).pipe(Effect.flip);
      assert.include(message, '`push`');
    }),
  );
});
