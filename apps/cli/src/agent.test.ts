import { AGENT_NAMES, AGENT_PROVIDERS, type AgentName } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import { AcpxAgentDriver, AGENT_LAUNCHES, AgentDriver, type AgentMode, agentArgs } from './agent';
import { JOB_SECRETS, testLayer } from './test-support';

const hostPath = process.env.PATH ?? '';

const RunSchema = Schema.fromJsonString(
  Schema.Struct({
    args: Schema.Array(Schema.String),
    env: Schema.Record(Schema.String, Schema.String),
    cwd: Schema.String,
    stdin: Schema.String,
    /** Every file of the run's home, with its text and mode. */
    homeFiles: Schema.Record(
      Schema.String,
      Schema.Struct({ text: Schema.String, mode: Schema.Int }),
    ),
  }),
);

/** An `npx` that records how it was run, then does `script` (Node code, with `home` at hand). */
const stubNpx = (recordFile: string, script: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HOME;
const homeFiles = {};
for (const name of fs.readdirSync(home, { recursive: true })) {
  const stat = fs.lstatSync(path.join(home, name));
  if (!stat.isFile()) continue;
  homeFiles[name] = { text: fs.readFileSync(path.join(home, name), 'utf8'), mode: stat.mode & 0o777 };
}
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  args: process.argv.slice(2), env: process.env, cwd: process.cwd(),
  stdin: fs.readFileSync(0, 'utf8'), homeFiles,
}));
${script}
`;

/** Runs `use` with the real driver over a stubbed `npx`, in a job holding `secrets`. */
const withDriver = <A, E>(
  {
    script = `process.stdout.write('the answer')`,
    secrets = JOB_SECRETS,
  }: { readonly script?: string; readonly secrets?: Readonly<Record<string, string>> },
  use: (world: {
    readonly ask: (agent: AgentName, mode?: AgentMode) => Effect.Effect<string, unknown>;
    readonly lastRun: Effect.Effect<typeof RunSchema.Type>;
    readonly rotatedFile: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
    const bin = path.join(dir, 'bin');
    const recordFile = path.join(dir, 'run.json');
    const rotatedFile = path.join(dir, 'rotated.json');
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(path.join(bin, 'npx'), stubNpx(recordFile, script));
    yield* fs.chmod(path.join(bin, 'npx'), 0o755);
    const env = testLayer({
      ...Object.fromEntries(Object.keys(JOB_SECRETS).map(name => [name, ''])),
      ...secrets,
      PATH: `${bin}:${hostPath}`,
      CODETINDER_ROTATED_AUTH_OUT: rotatedFile,
    });
    return yield* Effect.gen(function* () {
      const driver = yield* AgentDriver;
      return yield* use({
        ask: (agent, mode = 'read-only') =>
          driver.runPrompt({
            cwd: '/workspace',
            prompt: 'the task',
            mode,
            agent,
            timeout: Duration.minutes(1),
          }),
        lastRun: fs
          .readFileString(recordFile)
          .pipe(Effect.flatMap(Schema.decodeEffect(RunSchema)), Effect.orDie),
        rotatedFile,
      });
    }).pipe(Effect.provide(AcpxAgentDriver), Effect.provide(env));
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

const ALLOWED_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'GEMINI_HOME',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  // macOS gives every process this one.
  '__CF_USER_TEXT_ENCODING',
]);

const without = (...names: readonly string[]) =>
  Object.fromEntries(Object.entries(JOB_SECRETS).filter(([name]) => !names.includes(name)));

/** The job's secrets whose value appears anywhere in what the agent was given. */
const leakedSecrets = (run: typeof RunSchema.Type): string[] => {
  const seen = JSON.stringify([
    run.args,
    Object.entries(run.env),
    Object.values(run.homeFiles).map(({ text }) => text),
  ]);
  return Object.entries(JOB_SECRETS)
    .filter(
      ([, value]) => seen.includes(JSON.stringify(value).slice(1, -1)) || seen.includes(value),
    )
    .map(([name]) => name);
};

describe('AcpxAgentDriver', () => {
  for (const agent of AGENT_NAMES) {
    const { secretName, secretEnvName, apiKeySecretName, apiKeyEnvName, localAuthRelativePath } =
      AGENT_PROVIDERS[agent];

    it.live(`gives ${agent} its subscription and nothing else of the job's`, () =>
      withDriver({}, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* ask(agent), 'the answer');
          const run = yield* lastRun;
          const extraNames = Object.keys(run.env).filter(name => !ALLOWED_NAMES.has(name));
          assert.deepStrictEqual(extraNames, secretEnvName === undefined ? [] : [secretEnvName]);
          assert.deepStrictEqual(
            leakedSecrets({ ...run, homeFiles: {} }),
            localAuthRelativePath === undefined ? [secretName] : [],
          );
          if (localAuthRelativePath === undefined) return;
          assert.deepStrictEqual(run.homeFiles[localAuthRelativePath], {
            text: JOB_SECRETS[secretName as keyof typeof JOB_SECRETS],
            mode: 0o600,
          });
        }),
      ),
    );

    it.live(`gives ${agent} its API key when the job has no subscription`, () =>
      withDriver({ secrets: without(secretName) }, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          yield* ask(agent);
          const run = yield* lastRun;
          const key = JOB_SECRETS[apiKeySecretName as keyof typeof JOB_SECRETS];
          const extras = Object.entries(run.env).filter(([name]) => !ALLOWED_NAMES.has(name));
          assert.deepStrictEqual(
            extras.map(([name]) => name).sort(),
            [apiKeyEnvName, ...AGENT_LAUNCHES[agent].apiKeyAliases].sort(),
          );
          // Under another name, it is still the one credential.
          assert.deepStrictEqual([...new Set(extras.map(([, value]) => value))], [key]);
          assert.deepStrictEqual(leakedSecrets(run), [apiKeySecretName]);
        }),
      ),
    );
  }

  it.live('forces file-based token storage for agy and sets modelProvider only for API keys', () =>
    Effect.gen(function* () {
      yield* withDriver({}, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          yield* ask('agy');
          const run = yield* lastRun;
          assert.strictEqual(run.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
          assert.strictEqual(run.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
          assert.isUndefined(run.homeFiles['.gemini/antigravity-cli/settings.json']);
        }),
      );
      yield* withDriver({ secrets: without('CODETINDER_AGY_AUTH_JSON') }, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          yield* ask('agy');
          const run = yield* lastRun;
          assert.strictEqual(run.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
          assert.strictEqual(
            run.homeFiles['.gemini/antigravity-cli/settings.json']?.text,
            '{"modelProvider":"gemini"}\n',
          );
        }),
      );
    }),
  );

  it.live('runs in a home made for the prompt, every directory inside it, and deletes it', () =>
    withDriver({}, ({ ask, lastRun }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* ask('codex');
        const first = yield* lastRun;
        yield* ask('codex');
        const second = yield* lastRun;
        assert.notStrictEqual(first.env.HOME, second.env.HOME);
        const { HOME: home = '', GEMINI_HOME: geminiHome } = second.env;
        assert.strictEqual(geminiHome, `${home}/.gemini`);
        assert.strictEqual(second.env.CODEX_HOME, `${home}/.codex`);
        assert.strictEqual(second.env.XDG_CONFIG_HOME, `${home}/.config`);
        assert.strictEqual(second.env.TMPDIR, `${home}/tmp`);
        // Not the workspace: npm would read the pull request's configuration there.
        assert.strictEqual(second.cwd, `${home}/launch`);
        // Codex's home holds only its login and file-store config, never the host's settings.
        assert.deepStrictEqual(Object.keys(second.homeFiles).sort(), [
          '.codex/auth.json',
          '.codex/config.toml',
        ]);
        assert.strictEqual(
          second.homeFiles['.codex/config.toml']?.text,
          'cli_auth_credentials_store = "file"\n',
        );
        assert.isFalse(yield* fs.exists(home));
      }),
    ),
  );

  it.live('sends the prompt over stdin, never as an argument', () =>
    withDriver({}, ({ ask, lastRun }) =>
      Effect.gen(function* () {
        yield* ask('claude');
        const { args, stdin } = yield* lastRun;
        assert.strictEqual(stdin, 'the task');
        assert.notInclude(args.join(' '), 'the task');
      }),
    ),
  );

  it.live('keeps a renewed login for the next prompt, and writes it out for the workflow', () =>
    withDriver(
      {
        script: `
          const file = path.join(home, '.codex/auth.json');
          const renewals = JSON.parse(fs.readFileSync(file, 'utf8')).renewals ?? 0;
          fs.writeFileSync(file, JSON.stringify({ renewals: renewals + 1 }));
          process.stdout.write('the answer');`,
      },
      ({ ask, lastRun, rotatedFile }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* ask('codex');
          assert.strictEqual(yield* fs.readFileString(rotatedFile), '{"renewals":1}');
          assert.strictEqual((yield* fs.stat(rotatedFile)).mode & 0o777, 0o600);
          yield* ask('codex');
          assert.strictEqual(
            (yield* lastRun).homeFiles['.codex/auth.json']?.text,
            '{"renewals":1}',
          );
          assert.strictEqual(yield* fs.readFileString(rotatedFile), '{"renewals":2}');
        }),
    ),
  );

  it.live('writes a renewed login out when the prompt fails, but never a broken one', () =>
    Effect.gen(function* () {
      const renewThenFail = (text: string) =>
        withDriver(
          {
            script: `
              fs.writeFileSync(path.join(home, '.grok/auth.json'), ${JSON.stringify(text)});
              process.exit(1);`,
          },
          ({ ask, rotatedFile }) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              yield* ask('grok').pipe(Effect.flip);
              return yield* fs.readFileString(rotatedFile).pipe(Effect.orElseSucceed(() => 'none'));
            }),
        );
      assert.strictEqual(yield* renewThenFail('{"new":true}'), '{"new":true}');
      assert.strictEqual(yield* renewThenFail('{"new":tr'), 'none');
    }),
  );

  it.live('writes no login out when the agent left it as it was', () =>
    withDriver({}, ({ ask, rotatedFile }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* ask('codex');
        assert.isFalse(yield* fs.exists(rotatedFile));
      }),
    ),
  );

  it.live('says a rotating login was superseded, as the agent reports it', () =>
    Effect.gen(function* () {
      const failures = [
        `process.stderr.write('[acpx] error: RUNTIME AUTH_REQUIRED Authentication required\\n'); process.exit(1);`,
        // Codex answers with the failure, in a run that ends well.
        `process.stdout.write('Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.\\n');`,
        `process.stdout.write('unexpected status 401 Unauthorized: token_expired, url: https://example.com\\n');`,
      ];
      yield* Effect.forEach(failures, script =>
        withDriver({ script }, ({ ask }) =>
          Effect.gen(function* () {
            const error = yield* ask('codex').pipe(Effect.flip);
            assert.include(error, { _tag: 'AgentFailedError', reason: 'SessionSuperseded' });
            assert.include(
              String(Object(error).message),
              'start a new run or re-run `npx codetinder auth`',
            );
          }),
        ),
      );
    }),
  );

  it.live('keeps an answer Codex gave after falling back to another transport', () => {
    const reply = 'Warning: Falling back to HTTPS. unexpected status 503, url: wss://x\n\n{"a":1}';
    return withDriver({ script: `process.stdout.write(${JSON.stringify(reply)});` }, ({ ask }) =>
      Effect.map(ask('codex'), answer => assert.strictEqual(answer, reply)),
    );
  });

  it.live('names the secret to renew when a static credential is refused', () =>
    withDriver(
      {
        script: `process.stderr.write('[acpx] error: RUNTIME 401 OAuth token is invalid\\n'); process.exit(1);`,
      },
      ({ ask }) =>
        Effect.gen(function* () {
          const { message } = Object(yield* ask('claude').pipe(Effect.flip));
          assert.include(message, 'repository secret CODETINDER_CLAUDE_CODE_OAUTH_TOKEN');
          assert.notInclude(message, 'superseded');
        }),
    ),
  );

  it.live('reads no credential from an unprefixed variable', () =>
    withDriver(
      { secrets: { CLAUDE_CODE_OAUTH_TOKEN: 'unprefixed', ANTHROPIC_API_KEY: 'unprefixed' } },
      ({ ask }) =>
        Effect.gen(function* () {
          const error = yield* ask('claude').pipe(Effect.flip);
          assert.include(error, { reason: 'MissingCredential' });
        }),
    ),
  );

  it.live('names the CodeTinder secret of a refused API key', () =>
    withDriver(
      {
        secrets: without('CODETINDER_CODEX_AUTH_JSON'),
        script: `process.stderr.write('[acpx] error: RUNTIME 401 Unauthorized\\n'); process.exit(1);`,
      },
      ({ ask }) =>
        Effect.gen(function* () {
          const { message } = Object(yield* ask('codex').pipe(Effect.flip));
          assert.include(message, 'repository secret CODETINDER_OPENAI_API_KEY');
        }),
    ),
  );

  it.live('keeps the credential out of the failure it reports', () =>
    withDriver(
      {
        script: `process.stderr.write('[acpx] error: RUNTIME bad key ' + process.env.CLAUDE_CODE_OAUTH_TOKEN + '\\n'); process.exit(1);`,
      },
      ({ ask }) =>
        Effect.gen(function* () {
          const { message } = Object(yield* ask('claude').pipe(Effect.flip));
          assert.include(message, 'bad key ***');
        }),
    ),
  );

  it.live('keeps an answer given after a refused permission, and fails without one', () =>
    Effect.gen(function* () {
      const refused = (answer: string) =>
        withDriver(
          { script: `process.stdout.write(${JSON.stringify(answer)}); process.exitCode = 5;` },
          ({ ask }) => ask('claude').pipe(Effect.result),
        );
      assert.include(yield* refused('the answer'), { _tag: 'Success', success: 'the answer' });
      assert.include(yield* refused(''), { _tag: 'Failure' });
    }),
  );

  it.live('says which secret is missing, without running anything', () =>
    withDriver({ secrets: {} }, ({ ask }) =>
      Effect.gen(function* () {
        const error = yield* ask('claude').pipe(Effect.flip);
        assert.include(error, { reason: 'MissingCredential' });
        assert.include(
          Object(error).message,
          'CODETINDER_CLAUDE_CODE_OAUTH_TOKEN or CODETINDER_ANTHROPIC_API_KEY',
        );
      }),
    ),
  );
});

describe('agentArgs', () => {
  const argsOf = (agent: AgentName, mode: AgentMode) =>
    agentArgs({
      agent,
      mode,
      cwd: '/workspace',
      timeout: Duration.minutes(8),
      npmCache: '/cache',
    }).join(' ');

  it("names each agent's own permission mode", () => {
    assert.include(argsOf('claude', 'read-only'), 'claude exec --config-option=mode=default');
    assert.include(argsOf('claude', 'edit'), 'claude exec --config-option=mode=acceptEdits');
    assert.include(argsOf('codex', 'read-only'), 'codex exec --config-option=mode=read-only');
    assert.include(argsOf('codex', 'edit'), 'codex exec --config-option=mode=workspace-write');
    assert.include(argsOf('agy', 'edit'), '--agent agy acp exec --config-option=mode=accept-edits');
    assert.include(argsOf('grok', 'read-only'), 'grok-build exec --file=-');
  });

  it('never lets an agent run a command', () => {
    for (const agent of AGENT_NAMES) {
      for (const mode of ['read-only', 'edit'] as const) {
        const args = argsOf(agent, mode);
        assert.include(args, '--no-terminal');
        assert.include(args, '--non-interactive-permissions=deny');
        if (args.includes('--approve-all')) {
          assert.include(args, '"autoDeny":["execute"');
          assert.include(args, '"defaultAction":"deny"');
        }
      }
    }
  });

  it('pins every package it runs', () => {
    for (const agent of AGENT_NAMES) {
      const packages = argsOf(agent, 'edit')
        .split(' ')
        .filter(arg => arg.startsWith('--package='));
      assert.isTrue(packages.every(arg => /@\d+\.\d+\.\d+$/.test(arg)));
    }
  });
});
