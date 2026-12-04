import { oneLine } from '@codetinder/core';
import * as Config from 'effect/Config';
import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import type * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import { AgentAuthStore } from './agent';
import { inheritEnv, isProgramInstalled, runCaptured } from './shell';
import { messageOf, userError } from './user-error';

const AGY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';

/**
 * All a vendor's installer inherits. The step holds no `CODETINDER_REPO_PRIVATE_KEY`, but it does hold what
 * mints the job's OIDC token, which would fetch or replace the repository's stored credential.
 */
const INSTALLER_ENV_NAMES = [
  'PATH',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
] as const;

/** A directory that outlives this step, as the job's later ones run what is installed in it. */
const installRoot = Effect.fn('prepare.installRoot')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runnerTemp = yield* Config.NonEmptyString('RUNNER_TEMP').pipe(Config.option, Effect.orDie);
  if (
    Option.isSome(runnerTemp) &&
    path.isAbsolute(runnerTemp.value) &&
    // Each line of the `GITHUB_PATH` file is a directory of its own.
    !/[\r\n]/.test(runnerTemp.value) &&
    (yield* fs.exists(runnerTemp.value))
  ) {
    return runnerTemp.value;
  }
  return yield* fs.makeTempDirectory({ prefix: 'codetinder-agy-' });
});

const installAgy = Effect.fn('prepare.installAgy')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* installRoot();
  const script = path.join(root, 'agy-install.sh');
  const bin = path.join(root, 'agy-bin');
  const home = path.join(root, 'agy-install-home');
  yield* fs.makeDirectory(home, { recursive: true });
  const env = { ...(yield* inheritEnv(INSTALLER_ENV_NAMES)), HOME: home };

  const run = Effect.fnUntraced(function* (command: string, args: readonly string[]) {
    const { exitCode, stderr } = yield* runCaptured({ command, args, cwd: root, env });
    if (exitCode === 0) return;
    return yield* userError(
      `\`${command}\` exited with ${exitCode}: ${stderr.trim().split('\n').at(-1) ?? ''}`,
    );
  });
  yield* run('curl', ['--proto', '=https', '-fsSL', AGY_INSTALLER_URL, '-o', script]);
  yield* run('bash', [script, '--dir', bin]);

  const githubPath = yield* Config.NonEmptyString('GITHUB_PATH').pipe(Config.option, Effect.orDie);
  if (Option.isSome(githubPath)) {
    yield* fs.writeFileString(githubPath.value, `${bin}\n`, { flag: 'a' });
  }
  yield* Console.log(`Installed the Antigravity CLI (\`agy\`) in ${bin}`);
}, Effect.timeout('5 minutes'));

const prepareAgent = Effect.fn('prepare.agent')(function* () {
  const store = yield* AgentAuthStore;
  const stored = yield* store.get().pipe(
    Effect.asSome,
    Effect.catchIf(
      ({ reason }) => reason === 'NotFound',
      () => Effect.succeedNone,
    ),
  );
  if (Option.isNone(stored) || stored.value.agent !== 'agy') return;
  if (yield* isProgramInstalled('agy')) return;
  yield* installAgy();
});

/**
 * Installs the connected agent's CLI when npm doesn't have it, in a step without the key to its
 * credential. It never fails: the step that runs the agent reports what is missing, once.
 */
export const prepare = <E, R>(store: Layer.Layer<AgentAuthStore, E, R>) =>
  prepareAgent().pipe(
    Effect.provide(store),
    Effect.catch(error =>
      Console.log(`Warning: couldn't prepare the coding agent: ${oneLine(messageOf(error))}`),
    ),
  );
