import { tmpdir } from 'node:os';
import { CREDENTIAL_ENV_NAMES, runCaptured } from '@codetinder/cli-core';
import * as Effect from 'effect/Effect';

/** Pins every `gh --repo` call to github.com even when `GH_HOST` points at an enterprise host. */
export const githubRepoArg = (repo: string) => `github.com/${repo}`;

const GH_SCRUBBED_ENV_NAMES: readonly string[] = [...CREDENTIAL_ENV_NAMES, 'GH_HOST'];

/** Runs `gh` and returns its stdout; fails with the last line it complained with. */
export const runGh = Effect.fn('gh.run')(function* (args: readonly string[], stdin?: string) {
  const { exitCode, stdout, stderr } = yield* runCaptured({
    command: 'gh',
    args,
    cwd: tmpdir(),
    // gh needs its own login, proxy and config variables, whatever they are. No managed or
    // ambient vendor credential is passed on to it.
    inheritExcept: GH_SCRUBBED_ENV_NAMES,
    ...(stdin === undefined ? {} : { stdin }),
  }).pipe(Effect.mapError(() => '`gh` is not installed'));
  if (exitCode === 0) return stdout;
  return yield* Effect.fail(stderr.trim().split('\n').at(-1) ?? `exit ${exitCode}`);
});

export const isGhReady = runGh(['auth', 'status', '--hostname', 'github.com']).pipe(
  Effect.isSuccess,
);
