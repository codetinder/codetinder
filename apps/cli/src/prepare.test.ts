import type { CiAgentAuthSuccess } from '@codetinder/api/github';
import type { AgentName } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import { AgentAuthStore, AgentAuthStoreError } from './agent';
import { prepare } from './prepare';
import { AUTH_KEY, consoleText, JOB_SECRETS, testLayer } from './test-support';
import { WorkerClient } from './worker-client';

const storeOf = (stored: AgentName | AgentAuthStoreError['reason']) =>
  Layer.mock(AgentAuthStore, {
    get: () =>
      stored === 'claude' || stored === 'codex' || stored === 'grok' || stored === 'agy'
        ? Effect.succeed<CiAgentAuthSuccess>({
            projectId: 'gh:42',
            agent: stored,
            epoch: AUTH_KEY.epoch,
            generation: 1,
            ciphertext: 'A'.repeat(40),
            updatedAt: '2026-01-01T00:00:00Z',
          })
        : Effect.fail(
            new AgentAuthStoreError({ reason: stored, message: `the server said ${stored}` }),
          ),
  });

/** A `curl` that records how it was run, and downloads an installer that does the same. */
const STUB_CURL = `#!/bin/sh
{ echo "curl $*"; env; } >> "$(dirname "$0")/log"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; break; fi
  shift
done
cat > "$out" <<'INSTALLER'
{ echo "installer $*"; env; } >> "$(dirname "$0")/installer-log"
mkdir -p "$2" && echo > "$2/agy"
INSTALLER
`;

/** Runs `prepare` in a job whose `PATH` has the stubs, `programs` and the system's own. */
const runPrepare = <E>(
  store: Parameters<typeof prepare<E, never>>[0],
  {
    curl = STUB_CURL,
    hasAgy = false,
    hasRunnerTemp = true,
  }: {
    readonly curl?: string;
    readonly hasAgy?: boolean;
    readonly hasRunnerTemp?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
    const bin = path.join(dir, 'bin');
    const runnerTemp = path.join(dir, 'runner temp');
    const githubPath = path.join(dir, 'github-path');
    yield* Effect.forEach([bin, runnerTemp], location => fs.makeDirectory(location));
    yield* fs.writeFileString(githubPath, '/already/there\n');
    const programs = { curl, ...(hasAgy ? { agy: '#!/bin/sh\n' } : {}) };
    yield* Effect.forEach(Object.entries(programs), ([name, text]) =>
      fs.writeFileString(path.join(bin, name), text, { mode: 0o755 }),
    );
    const output = yield* prepare(store).pipe(
      Effect.andThen(consoleText),
      Effect.provide(
        testLayer({
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: '/host/home',
          HTTPS_PROXY: 'http://proxy.test',
          GITHUB_PATH: githubPath,
          ...(hasRunnerTemp ? { RUNNER_TEMP: runnerTemp } : {}),
        }),
      ),
    );
    const readLog = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
    return {
      output,
      runnerTemp,
      curlLog: yield* readLog(path.join(bin, 'log')),
      installerLog: yield* readLog(path.join(runnerTemp, 'installer-log')),
      addedPaths: (yield* fs.readFileString(githubPath)).split('\n').slice(1, -1),
    };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

describe('codetinder prepare', () => {
  it.live('installs agy without any of the job’s secrets, and puts it on the PATH', () =>
    Effect.gen(function* () {
      const { output, runnerTemp, curlLog, installerLog, addedPaths } = yield* runPrepare(
        storeOf('agy'),
      );
      assert.include(
        curlLog,
        `curl --proto =https -fsSL https://antigravity.google/cli/install.sh -o ${runnerTemp}/agy-install.sh`,
      );
      assert.include(installerLog, `installer --dir ${runnerTemp}/agy-bin`);
      for (const log of [curlLog, installerLog]) {
        assert.include(log, `HOME=${runnerTemp}/agy-install-home`);
        assert.include(log, 'HTTPS_PROXY=http://proxy.test');
        for (const secret of Object.values(JOB_SECRETS)) assert.notInclude(log, secret);
        assert.notInclude(log, 'GITHUB_PATH');
      }
      assert.deepStrictEqual(addedPaths, [`${runnerTemp}/agy-bin`]);
      assert.include(output, 'Installed the Antigravity CLI');
    }),
  );

  it.live('installs it in a directory of its own outside a runner', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { addedPaths } = yield* runPrepare(storeOf('agy'), { hasRunnerTemp: false });
      const [added = ''] = addedPaths;
      assert.match(added, /codetinder-agy-[^/]+\/agy-bin$/);
      assert.isTrue(yield* fs.exists(path.join(added, 'agy')));
      yield* fs.remove(path.dirname(added), { recursive: true });
    }).pipe(Effect.provide(testLayer())),
  );

  for (const [name, stored, hasAgy] of [
    ['agy is already there', 'agy', true],
    ['the agent is on npm', 'codex', false],
    ['no agent is connected yet', 'NotFound', false],
  ] as const) {
    it.live(`does and says nothing when ${name}`, () =>
      Effect.gen(function* () {
        const { output, curlLog, addedPaths } = yield* runPrepare(storeOf(stored), { hasAgy });
        assert.strictEqual(output, '');
        assert.isUndefined(curlLog);
        assert.deepStrictEqual(addedPaths, []);
      }),
    );
  }

  for (const reason of ['Unavailable', 'Forbidden'] as const) {
    it.live(`warns in one line, and leaves the job be, on: ${reason}`, () =>
      Effect.gen(function* () {
        const { output, curlLog } = yield* runPrepare(storeOf(reason));
        assert.strictEqual(
          output,
          `Warning: couldn't prepare the coding agent: the server said ${reason}`,
        );
        assert.isUndefined(curlLog);
      }),
    );
  }

  it.live('warns when the installer cannot be downloaded', () =>
    Effect.gen(function* () {
      const { output, addedPaths } = yield* runPrepare(storeOf('agy'), {
        curl: '#!/bin/sh\necho "curl: (6) no such host" >&2\nexit 6\n',
      });
      assert.include(output, '`curl` exited with 6: curl: (6) no such host');
      assert.deepStrictEqual(addedPaths, []);
    }),
  );

  it.live('warns when the job has no OIDC token', () =>
    Effect.gen(function* () {
      const output = yield* prepare(
        AgentAuthStore.layerFromWorkerClient.pipe(Layer.provide(WorkerClient.layer)),
      ).pipe(
        Effect.andThen(consoleText),
        Effect.provide(testLayer({ CODETINDER_OIDC_TOKEN: '', CODETINDER_URL: 'not a url' })),
      );
      assert.match(output, /^Warning: couldn't prepare the coding agent: .+$/);
    }),
  );
});
