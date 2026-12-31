import type { CiAgentAuthSuccess, CiRotateAgentAuthPayload } from '@codetinder/api/github';
import { decryptAgentAuth, deriveRepoPublicKey, encryptAgentAuth } from '@codetinder/cli-core';
import {
  type AcpxConfig,
  AGENT_AUTH_MODES,
  AGENT_NAMES,
  AGENT_PROVIDERS,
  type AgentAuthMode,
  type AgentName,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Path from 'effect/Path';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import * as TestClock from 'effect/testing/TestClock';
import {
  AcpxAgentDriver,
  AGENT_LAUNCHES,
  AgentAuthStore,
  AgentAuthStoreError,
  AgentDriver,
  type AgentMode,
  agentArgs,
} from './agent';
import {
  AUTH_EPOCH,
  consoleText,
  JOB_SECRETS,
  REPO_PRIVATE_KEY,
  type RecordedRequest,
  type ScriptedAnswer,
  scriptedServer,
  testLayer,
} from './test-support';
import { WorkerClient } from './worker-client';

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

/** What each agent's credential holds, by how it signs in. */
const CREDENTIALS: Readonly<Record<AgentName, Readonly<Record<AgentAuthMode, string>>>> = {
  claude: { subscription: 'secret-claude-oauth', 'api-key': 'secret-anthropic-key' },
  codex: {
    subscription: '{"tokens":{"refresh_token":"secret-codex-refresh"}}',
    'api-key': 'secret-openai-key',
  },
  grok: { subscription: '{"refresh_token":"secret-grok-refresh"}', 'api-key': 'secret-xai-key' },
  agy: {
    subscription: '{"access_token":"secret-agy-access","refresh_token":"secret-agy-refresh"}',
    'api-key': 'secret-gemini-key',
  },
};

const PROJECT_ID = 'gh:42';

type StoreReason = AgentAuthStoreError['reason'];

const storeError = (reason: StoreReason) =>
  new AgentAuthStoreError({ reason, message: `the server said ${reason}` });

type World = {
  /** What the agent does, as Node code. */
  readonly script?: string;
  readonly agent?: AgentName;
  readonly mode?: AgentAuthMode;
  readonly secret?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly getFailure?: StoreReason;
  /** How each save in turn goes wrong (`LostAck` writes the row then fails `Unavailable`). */
  readonly rotateFailures?: readonly (StoreReason | 'Defect' | 'LostAck' | undefined)[];
};

/** Runs `use` with the real driver over a stubbed `npx` and an encrypted credential in memory. */
const withDriver = <A, E>(
  {
    script = `process.stdout.write('the answer')`,
    agent: storedAgent = 'codex',
    mode: authMode = 'subscription',
    secret = CREDENTIALS[storedAgent][authMode],
    env = {},
    getFailure,
    rotateFailures = [],
  }: World,
  use: (world: {
    readonly activeAgent: Effect.Effect<AgentName, unknown>;
    readonly ask: (acpx?: AcpxConfig) => Effect.Effect<string, unknown>;
    readonly lastRun: Effect.Effect<typeof RunSchema.Type>;
    readonly rotations: readonly CiRotateAgentAuthPayload[];
    /** What a run after this one would decrypt. */
    readonly savedSecret: Effect.Effect<string>;
    readonly output: Effect.Effect<string>;
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
    const bin = path.join(dir, 'bin');
    const recordFile = path.join(dir, 'run.json');
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(path.join(bin, 'npx'), stubNpx(recordFile, script));
    yield* fs.chmod(path.join(bin, 'npx'), 0o755);

    const binding = { agent: storedAgent, epoch: AUTH_EPOCH };
    let record: CiAgentAuthSuccess = {
      projectId: PROJECT_ID,
      agent: storedAgent,
      epoch: AUTH_EPOCH,
      generation: 1,
      ciphertext: yield* encryptAgentAuth({
        ...binding,
        publicKey: yield* deriveRepoPublicKey(REPO_PRIVATE_KEY),
        generation: 1,
        payload: { v: 1, agent: storedAgent, mode: authMode, secret },
      }),
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const rotations: CiRotateAgentAuthPayload[] = [];
    const store = Layer.succeed(AgentAuthStore, {
      get: () =>
        Effect.suspend(() =>
          getFailure === undefined ? Effect.succeed(record) : Effect.fail(storeError(getFailure)),
        ),
      rotate: payload =>
        Effect.suspend(() => {
          const failure = rotateFailures[rotations.length];
          rotations.push(payload);
          if (failure === 'Defect') return Effect.die(new Error('a bug'));
          if (failure === 'LostAck') {
            record = {
              ...record,
              ciphertext: payload.ciphertext,
              generation: record.generation + 1,
            };
            return Effect.fail(storeError('Unavailable'));
          }
          if (failure !== undefined) return Effect.fail(storeError(failure));
          if (
            payload.expectedGeneration === record.generation - 1 &&
            payload.ciphertext === record.ciphertext
          ) {
            return Effect.succeed({ generation: record.generation });
          }
          if (payload.expectedGeneration !== record.generation) {
            return Effect.fail(storeError('GenerationMismatch'));
          }
          record = {
            ...record,
            ciphertext: payload.ciphertext,
            generation: record.generation + 1,
          };
          return Effect.succeed({ generation: record.generation });
        }),
    });
    return yield* Effect.gen(function* () {
      const driver = yield* AgentDriver;
      const context = yield* Effect.context<never>();
      return yield* use({
        activeAgent: driver.activeAgent(),
        ask: (acpx?: AcpxConfig) =>
          driver.runPrompt({
            cwd: '/workspace',
            prompt: 'the task',
            mode: 'read-only',
            timeout: Duration.minutes(1),
            ...(acpx !== undefined && { acpx }),
          }),
        lastRun: fs
          .readFileString(recordFile)
          .pipe(Effect.flatMap(Schema.decodeEffect(RunSchema)), Effect.orDie),
        rotations,
        savedSecret: Effect.suspend(() =>
          decryptAgentAuth({
            ...binding,
            privateKey: REPO_PRIVATE_KEY,
            generation: record.generation,
            ciphertext: record.ciphertext,
          }),
        ).pipe(
          Effect.map(payload => payload.secret),
          Effect.orDie,
        ),
        output: consoleText.pipe(Effect.provide(context)),
      });
    }).pipe(
      Effect.provide(AcpxAgentDriver.pipe(Layer.provide(store))),
      Effect.provide(testLayer({ ...env, PATH: `${bin}:${hostPath}` })),
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

const ALLOWED_NAMES = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'GROK_HOME',
  'GROK_AUTH_PATH',
  'GEMINI_HOME',
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  // macOS gives every process this one.
  '__CF_USER_TEXT_ENCODING',
]);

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
    const { secretEnvName, apiKeyEnvName, localAuthRelativePath } = AGENT_PROVIDERS[agent];
    const extrasOf = ({ env }: typeof RunSchema.Type) =>
      Object.entries(env).filter(([name]) => !ALLOWED_NAMES.has(name));

    it.live(`decrypts ${agent}'s subscription, and gives it nothing of the job's`, () =>
      withDriver({ agent }, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* ask(), 'the answer');
          const run = yield* lastRun;
          const { subscription } = CREDENTIALS[agent];
          assert.deepStrictEqual(
            extrasOf(run),
            secretEnvName === undefined ? [] : [[secretEnvName, subscription]],
          );
          assert.deepStrictEqual(leakedSecrets(run), []);
          if (localAuthRelativePath === undefined) return;
          assert.deepStrictEqual(run.homeFiles[localAuthRelativePath], {
            text: subscription,
            mode: 0o600,
          });
        }),
      ),
    );

    it.live(`decrypts ${agent}'s API key, and gives it nothing of the job's`, () =>
      withDriver({ agent, mode: 'api-key' }, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          yield* ask();
          const run = yield* lastRun;
          assert.deepStrictEqual(
            Object.fromEntries(extrasOf(run)),
            Object.fromEntries(
              [apiKeyEnvName, ...AGENT_LAUNCHES[agent].apiKeyAliases].map(name => [
                name,
                CREDENTIALS[agent]['api-key'],
              ]),
            ),
          );
          assert.deepStrictEqual(leakedSecrets(run), []);
          if (localAuthRelativePath !== undefined) {
            assert.notProperty(run.homeFiles, localAuthRelativePath);
          }
        }),
      ),
    );
  }

  it.live('runs the agent of the stored credential, whatever the environment names', () =>
    withDriver(
      { agent: 'grok', env: { CODETINDER_AGENT: 'claude', GITHUB_REPOSITORY_ID: '43' } },
      ({ activeAgent, ask, lastRun }) =>
        Effect.gen(function* () {
          assert.strictEqual(yield* activeAgent, 'grok');
          yield* ask();
          assert.include((yield* lastRun).args, 'grok-build');
        }),
    ),
  );

  it.live('forces file-based token storage for agy and sets modelProvider only for API keys', () =>
    Effect.forEach(AGENT_AUTH_MODES, mode =>
      withDriver({ agent: 'agy', mode }, ({ ask, lastRun }) =>
        Effect.gen(function* () {
          yield* ask();
          const run = yield* lastRun;
          assert.strictEqual(run.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
          assert.strictEqual(run.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
          assert.strictEqual(
            run.homeFiles['.gemini/antigravity-cli/settings.json']?.text,
            mode === 'api-key' ? '{"modelProvider":"gemini"}\n' : undefined,
          );
        }),
      ),
    ),
  );

  it.live('runs in a home made for the prompt, every directory inside it, and deletes it', () =>
    withDriver({}, ({ ask, lastRun }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* ask();
        const first = yield* lastRun;
        yield* ask();
        const second = yield* lastRun;
        assert.notStrictEqual(first.env.HOME, second.env.HOME);
        const { HOME: home = '', GEMINI_HOME: geminiHome } = second.env;
        assert.strictEqual(geminiHome, `${home}/.gemini`);
        assert.strictEqual(second.env.CODEX_HOME, `${home}/.codex`);
        assert.strictEqual(second.env.GROK_HOME, `${home}/.grok`);
        assert.strictEqual(second.env.GROK_AUTH_PATH, `${home}/.grok/auth.json`);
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
    withDriver({ agent: 'claude' }, ({ ask, lastRun }) =>
      Effect.gen(function* () {
        yield* ask();
        const { args, stdin } = yield* lastRun;
        assert.strictEqual(stdin, 'the task');
        assert.notInclude(args.join(' '), 'the task');
      }),
    ),
  );

  describe('a login the agent renews', () => {
    /** Adds one to the renewals its login file counts, then answers. */
    const RENEW = `
      const file = path.join(home, '.codex/auth.json');
      const renewals = JSON.parse(fs.readFileSync(file, 'utf8')).renewals ?? 0;
      fs.writeFileSync(file, JSON.stringify({ renewals: renewals + 1, token: 'renewed-token-' + (renewals + 1) }));
      process.stdout.write('the answer');`;
    const renewed = (renewals: number) =>
      JSON.stringify({ renewals, token: `renewed-token-${renewals}` });

    it.live('is kept for the next prompt, and saved encrypted as the next generation', () =>
      withDriver({ script: RENEW }, ({ ask, lastRun, rotations, savedSecret, output }) =>
        Effect.gen(function* () {
          yield* ask();
          assert.strictEqual(yield* savedSecret, renewed(1));
          yield* ask();
          assert.strictEqual((yield* lastRun).homeFiles['.codex/auth.json']?.text, renewed(1));
          assert.strictEqual(yield* savedSecret, renewed(2));
          assert.deepStrictEqual(
            rotations.map(({ agent, epoch, expectedGeneration }) => [
              agent,
              epoch,
              expectedGeneration,
            ]),
            [
              ['codex', AUTH_EPOCH, 1],
              ['codex', AUTH_EPOCH, 2],
            ],
          );
          assert.notInclude(JSON.stringify(rotations), 'renewed-token');
          assert.include(
            yield* output,
            'The agent renewed its login; saved the encrypted credential.',
          );
          assert.notInclude(yield* output, 'renewed-token');
        }),
      ),
    );

    it.live('is saved when the prompt fails, but never a broken one', () =>
      Effect.gen(function* () {
        const renewThenFail = (text: string) =>
          withDriver(
            {
              agent: 'grok',
              script: `
                fs.writeFileSync(path.join(home, '.grok/auth.json'), ${JSON.stringify(text)});
                process.exit(1);`,
            },
            ({ ask, savedSecret }) =>
              ask().pipe(
                Effect.flip,
                Effect.andThen(() => savedSecret),
              ),
          );
        assert.strictEqual(yield* renewThenFail('{"new":true}'), '{"new":true}');
        assert.strictEqual(yield* renewThenFail('{"new":tr'), CREDENTIALS.grok.subscription);
      }),
    );

    it.live('is not saved when the agent left it as it was, or signs in with a key', () =>
      Effect.forEach(AGENT_AUTH_MODES, mode =>
        withDriver({ mode }, ({ ask, rotations }) =>
          Effect.gen(function* () {
            yield* ask();
            assert.deepStrictEqual(rotations, []);
          }),
        ),
      ),
    );

    it.live('never overwrites a credential the wizard replaced meanwhile', () =>
      withDriver(
        { script: RENEW, rotateFailures: ['EpochMismatch'] },
        ({ ask, lastRun, rotations, output }) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* ask(), 'the answer');
            assert.include(yield* output, `\`${WIZARD_COMMAND}\` replaced the credential`);
            yield* ask();
            // It goes on with its own login, and tries to save no more.
            assert.strictEqual((yield* lastRun).homeFiles['.codex/auth.json']?.text, renewed(1));
            yield* ask();
            assert.strictEqual((yield* lastRun).homeFiles['.codex/auth.json']?.text, renewed(2));
            assert.strictEqual(rotations.length, 1);
          }),
      ),
    );

    /** Renews its login at the first prompt alone. */
    const RENEW_ONCE = `
      const file = path.join(home, '.codex/auth.json');
      if (JSON.parse(fs.readFileSync(file, 'utf8')).renewals === undefined) fs.writeFileSync(file, '{"renewals":1}');
      process.stdout.write('the answer');`;

    it.live('is not saved again once another run has saved its own', () =>
      withDriver(
        { script: RENEW_ONCE, rotateFailures: ['GenerationMismatch'] },
        ({ ask, lastRun, rotations, output }) =>
          Effect.gen(function* () {
            assert.strictEqual(yield* ask(), 'the answer');
            assert.include(yield* output, 'another run already renewed');
            yield* ask();
            assert.strictEqual(
              (yield* lastRun).homeFiles['.codex/auth.json']?.text,
              '{"renewals":1}',
            );
            assert.strictEqual(rotations.length, 1);
          }),
      ),
    );

    for (const failure of ['Unavailable', 'Forbidden', 'Defect'] as const) {
      it.live(`is saved after the next prompt, and the answer kept, on: ${failure}`, () =>
        withDriver(
          { script: RENEW_ONCE, rotateFailures: [failure] },
          ({ ask, rotations, savedSecret, output }) =>
            Effect.gen(function* () {
              assert.strictEqual(yield* ask(), 'the answer');
              assert.include(yield* output, "couldn't save the agent's renewed login");
              assert.strictEqual(yield* savedSecret, CREDENTIALS.codex.subscription);
              yield* ask();
              assert.strictEqual(yield* savedSecret, '{"renewals":1}');
              yield* ask();
              assert.strictEqual(rotations.length, 2);
            }),
        ),
      );
    }

    it.live(
      'reuses the exact ciphertext after a lost rotate response when the login is unchanged',
      () =>
        withDriver(
          { script: RENEW_ONCE, rotateFailures: ['LostAck'] },
          ({ ask, rotations, savedSecret }) =>
            Effect.gen(function* () {
              yield* ask();
              yield* ask();
              assert.strictEqual(rotations.length, 2);
              assert.strictEqual(rotations[1]?.ciphertext, rotations[0]?.ciphertext);
              assert.strictEqual(yield* savedSecret, '{"renewals":1}');
            }),
        ),
    );

    it.live('reconciles a lost rotate response when the next prompt renews the login again', () =>
      withDriver(
        { script: RENEW, rotateFailures: ['LostAck'] },
        ({ ask, rotations, savedSecret }) =>
          Effect.gen(function* () {
            yield* ask();
            yield* ask();
            assert.strictEqual(rotations.length, 3);
            assert.strictEqual(rotations[2]?.expectedGeneration, 2);
            assert.strictEqual(yield* savedSecret, renewed(2));
          }),
      ),
    );

    it.live('is saved when the prompt is cut off', () =>
      withDriver(
        {
          script: `
            fs.writeFileSync(path.join(home, '.codex/auth.json'), '{"renewals":1}');
            fs.writeFileSync(path.join(home, '.codex/auth-ready'), '');
            require('node:net').createServer().listen(0, '127.0.0.1');`,
        },
        ({ ask, lastRun, savedSecret }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const fiber = yield* Effect.forkChild(ask());
            const run = yield* lastRun.pipe(
              Effect.sandbox,
              Effect.retry(Schedule.spaced('10 millis')),
              Effect.timeoutOrElse({
                duration: '5 seconds',
                orElse: () => Effect.die('stub agent did not start'),
              }),
            );
            yield* fs.readFileString(`${run.env.HOME ?? ''}/.codex/auth-ready`).pipe(
              Effect.sandbox,
              Effect.retry(Schedule.spaced('10 millis')),
              Effect.timeoutOrElse({
                duration: '5 seconds',
                orElse: () => Effect.die('stub agent did not write renewed auth'),
              }),
            );
            yield* Fiber.interrupt(fiber);
            assert.strictEqual(yield* savedSecret, '{"renewals":1}');
          }),
      ),
    );
  });

  describe('in the log of a GitHub Actions job', () => {
    const IN_ACTIONS = { GITHUB_ACTIONS: 'true' };
    const MULTILINE = JSON.stringify(
      {
        mode: 'chatgpt',
        refresh_token: 'refresh-100%-token',
        key: 'first-line-of-key\nsecond-line-of-key',
      },
      null,
      2,
    );

    it.live('masks the decrypted credential, a line at a time, and each renewed one', () =>
      withDriver(
        {
          env: IN_ACTIONS,
          secret: MULTILINE,
          script: `fs.writeFileSync(path.join(home, '.codex/auth.json'), '{"refresh_token":"renewed-refresh-token"}'); process.stdout.write('the answer');`,
        },
        ({ ask, output }) =>
          Effect.gen(function* () {
            yield* ask();
            const lines = (yield* output).split('\n');
            const masked = lines
              .filter(line => line.startsWith('::add-mask::'))
              .map(line => line.slice('::add-mask::'.length));
            for (const secret of [
              'refresh-100%25-token',
              'first-line-of-key',
              'second-line-of-key',
              'renewed-refresh-token',
            ]) {
              assert.include(masked, secret);
            }
            assert.notInclude(masked, 'chatgpt');
            assert.isTrue(masked.every(text => text.length >= 16));
            assert.strictEqual(new Set(masked).size, masked.length);
            // Nothing of the secret is on a line that isn't a mask.
            const plainLines = lines.filter(line => !line.startsWith('::add-mask::')).join('\n');
            assert.notInclude(plainLines, 'line-of-key');
            assert.notInclude(plainLines, 'renewed-refresh-token');
          }),
      ),
    );

    it.live('prints no mask anywhere else, where it would show the secret', () =>
      withDriver({ agent: 'claude' }, ({ ask, output }) =>
        Effect.gen(function* () {
          yield* ask();
          assert.notInclude(yield* output, 'add-mask');
          assert.notInclude(yield* output, CREDENTIALS.claude.subscription);
        }),
      ),
    );
  });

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
            const error = yield* ask().pipe(Effect.flip);
            assert.include(error, { _tag: 'AgentFailedError', reason: 'SessionSuperseded' });
            assert.strictEqual(
              String(Object(error).message),
              `Your agent login expired or was replaced by another run. Retry the run, or run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to reconnect.`,
            );
          }),
        ),
      );
    }),
  );

  it.live('keeps an answer Codex gave after falling back to another transport', () => {
    const reply = 'Warning: Falling back to HTTPS. unexpected status 503, url: wss://x\n\n{"a":1}';
    return withDriver({ script: `process.stdout.write(${JSON.stringify(reply)});` }, ({ ask }) =>
      Effect.map(ask(), answer => assert.strictEqual(answer, reply)),
    );
  });

  it.live('names the key to renew when a static credential is refused', () =>
    Effect.forEach(['claude', 'codex'] as const, agent =>
      withDriver(
        {
          agent,
          mode: 'api-key',
          script: `process.stderr.write('[acpx] error: RUNTIME 401 OAuth token is invalid\\n'); process.exit(1);`,
        },
        ({ ask }) =>
          Effect.gen(function* () {
            const error = Object(yield* ask().pipe(Effect.flip));
            assert.strictEqual(error.reason, 'MissingCredential');
            assert.strictEqual(
              error.message,
              `${AGENT_PROVIDERS[agent].label} rejected the saved credential. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to reconnect.`,
            );
            assert.notInclude(error.message, 'superseded');
          }),
      ),
    ),
  );

  it.live('tells the user how to install agy when its CLI is missing on the runner', () =>
    withDriver(
      {
        agent: 'agy',
        script: `process.stderr.write('[acpx] error: ENOENT agy not found in PATH\\n'); process.exit(1);`,
      },
      ({ ask }) =>
        Effect.gen(function* () {
          const error = Object(yield* ask().pipe(Effect.flip));
          assert.strictEqual(error.reason, 'NotInstalled');
          assert.strictEqual(
            error.message,
            `The Antigravity CLI (\`agy\`) isn't installed on this runner. Run \`${WIZARD_COMMAND}\` and choose "Update workflow and setup files", or install it with \`curl -fsSL https://antigravity.google/cli/install.sh | bash\`.`,
          );
        }),
    ),
  );

  it.live('keeps the credential and its key out of the failure it reports', () =>
    Effect.gen(function* () {
      const failWith = (world: World, text: string) =>
        withDriver(
          {
            ...world,
            script: `${world.script ?? ''}; process.stderr.write('[acpx] error: RUNTIME bad key ' + ${text} + '\\n'); process.exit(1);`,
          },
          ({ ask }) =>
            ask().pipe(
              Effect.flip,
              Effect.map(error => String(Object(error).message)),
            ),
        );
      const claude: World = { agent: 'claude' };
      assert.include(yield* failWith(claude, 'process.env.CLAUDE_CODE_OAUTH_TOKEN'), 'bad key ***');
      assert.include(yield* failWith(claude, JSON.stringify(REPO_PRIVATE_KEY)), 'bad key ***');
      assert.include(
        yield* failWith(claude, JSON.stringify(REPO_PRIVATE_KEY.slice('v1.'.length))),
        'bad key ***',
      );
      // Codex had traded its login for this one by then.
      const renew = `fs.writeFileSync(path.join(home, '.codex/auth.json'), '{"refresh_token":"renewed-refresh-token"}')`;
      assert.include(yield* failWith({ script: renew }, "'renewed-refresh-token'"), 'bad key ***');
    }),
  );

  it.live('keeps an answer given after a refused permission, and fails without one', () =>
    Effect.gen(function* () {
      const refused = (answer: string) =>
        withDriver(
          { script: `process.stdout.write(${JSON.stringify(answer)}); process.exitCode = 5;` },
          ({ ask }) => ask().pipe(Effect.result),
        );
      assert.include(yield* refused('the answer'), { _tag: 'Success', success: 'the answer' });
      assert.include(yield* refused(''), { _tag: 'Failure' });
    }),
  );

  it.live('forwards configured acpx model and configOptions to the spawned command', () =>
    withDriver({ agent: 'agy' }, ({ ask, lastRun }) =>
      Effect.gen(function* () {
        yield* ask({ model: 'gemini-helium', configOptions: { thought_level: 'xhigh' } });
        const { args } = yield* lastRun;
        assert.include(
          args.join(' '),
          '--model=gemini-helium --agent agy acp exec --config-option=thought_level=xhigh --config-option=mode=default --file=-',
        );
      }),
    ),
  );

  describe('a credential it can not use', () => {
    const ANOTHER_KEY = `v1.${'another-key-'.padEnd(43, 'A')}`;
    const cases: Readonly<
      Record<
        string,
        {
          readonly world: World;
          readonly reason?: string;
          readonly says: string;
        }
      >
    > = {
      'no key': {
        world: { env: { CODETINDER_REPO_PRIVATE_KEY: ' ' } },
        says: `CODETINDER_REPO_PRIVATE_KEY is not set in GitHub Secrets. Run \`${WIZARD_COMMAND}\` and choose "Add repository key" or "Rotate encryption key" to save a new one.`,
      },
      'unrelated agent credential env vars alone': {
        world: {
          env: {
            CODETINDER_REPO_PRIVATE_KEY: '',
            CODETINDER_CLAUDE_CODE_OAUTH_TOKEN: 'unused',
            CODETINDER_OPENAI_API_KEY: 'unused',
          },
        },
        says: `CODETINDER_REPO_PRIVATE_KEY is not set in GitHub Secrets. Run \`${WIZARD_COMMAND}\` and choose "Add repository key" or "Rotate encryption key" to save a new one.`,
      },
      'a malformed key': {
        world: { env: { CODETINDER_REPO_PRIVATE_KEY: 'v1.short-key' } },
        says: `CODETINDER_REPO_PRIVATE_KEY in GitHub Secrets isn't a valid CodeTinder key. Run \`${WIZARD_COMMAND}\` and choose "Rotate encryption key" to replace it.`,
      },
      'nothing stored': {
        world: { getFailure: 'NotFound' },
        says: `No coding agent is connected for this repository. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to connect one.`,
      },
      'a server that is down': {
        world: { getFailure: 'Unavailable' },
        reason: 'Failed',
        says: "couldn't fetch the encrypted credential: the server said Unavailable",
      },
      'a key that opens nothing': {
        world: { env: { CODETINDER_REPO_PRIVATE_KEY: ANOTHER_KEY } },
        says: `CODETINDER_REPO_PRIVATE_KEY doesn't match the stored credential. Merge any open key-rotation PR and run \`${WIZARD_CONNECT_AGENT_COMMAND}\`, or run \`${WIZARD_COMMAND}\` and choose "Rotate encryption key" if the private key was lost.`,
      },
    };
    for (const [name, { world, reason = 'MissingCredential', says }] of Object.entries(cases)) {
      it.live(`stops before running anything, given ${name}`, () =>
        withDriver(world, ({ activeAgent, ask, lastRun }) =>
          Effect.gen(function* () {
            const error = Object(yield* ask().pipe(Effect.flip));
            assert.deepStrictEqual(yield* activeAgent.pipe(Effect.flip), error);
            assert.strictEqual(error.reason, reason);
            assert.include(error.message, says);
            assert.notInclude(error.message, 'secret-');
            assert.strictEqual((yield* Effect.exit(lastRun))._tag, 'Failure');
          }),
        ),
      );
    }
  });
});

describe('agentArgs', () => {
  const argsOf = (agent: AgentName, mode: AgentMode, acpx?: AcpxConfig) =>
    agentArgs({
      agent,
      mode,
      cwd: '/workspace',
      timeout: Duration.minutes(8),
      npmCache: '/cache',
      ...(acpx !== undefined && { acpx }),
    }).join(' ');

  it("names each agent's own permission mode", () => {
    assert.include(argsOf('claude', 'read-only'), 'claude exec --config-option=mode=default');
    assert.include(argsOf('claude', 'edit'), 'claude exec --config-option=mode=acceptEdits');
    assert.include(argsOf('codex', 'read-only'), 'codex exec --config-option=mode=read-only');
    assert.include(argsOf('codex', 'edit'), 'codex exec --config-option=mode=workspace-write');
    assert.include(argsOf('agy', 'edit'), '--agent agy acp exec --config-option=mode=accept-edits');
    assert.include(argsOf('grok', 'read-only'), 'grok-build exec --file=-');
  });

  it('passes acpx model before the agent and configOptions before mode, dropping reserved keys', () => {
    const agyArgs = argsOf('agy', 'read-only', {
      model: 'gemini-helium',
      configOptions: { thought_level: 'xhigh', mode: 'auto', MODEL: 'other' },
    });
    assert.include(
      agyArgs,
      '--model=gemini-helium --agent agy acp exec --config-option=thought_level=xhigh --config-option=mode=default --file=-',
    );
    assert.notInclude(agyArgs, 'mode=auto');
    assert.notInclude(agyArgs, 'MODEL=other');

    const codexArgs = argsOf('codex', 'edit', {
      model: 'gpt-6.3-astra',
      configOptions: { reasoning_effort: 'xhigh', 'fast-mode': 'on' },
    });
    assert.include(
      codexArgs,
      '--model=gpt-6.3-astra codex exec --config-option=reasoning_effort=xhigh --config-option=fast-mode=on --config-option=mode=workspace-write --file=-',
    );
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

describe('AgentAuthStore.layerFromWorkerClient', () => {
  const ROTATE: CiRotateAgentAuthPayload = {
    agent: 'codex',
    epoch: AUTH_EPOCH,
    expectedGeneration: 1,
    ciphertext: `v1.${'A'.repeat(84)}`,
  };
  const RECORD = {
    projectId: PROJECT_ID,
    agent: 'codex',
    epoch: AUTH_EPOCH,
    generation: 2,
    ciphertext: `v1.${'B'.repeat(84)}`,
    updatedAt: '2026-01-01T00:00:00Z',
  };

  const withStore = <A, E>(
    answer: (request: RecordedRequest) => ScriptedAnswer,
    use: (store: AgentAuthStore['Service']) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(AgentAuthStore, use).pipe(
      Effect.provide(
        AgentAuthStore.layerFromWorkerClient.pipe(Layer.provide(scriptedServer(answer).layer)),
      ),
      Effect.provide(testLayer()),
    );

  it.effect("keeps the server's reason", () =>
    Effect.gen(function* () {
      const errorOf = (status: number, body: object) =>
        withStore(
          ({ route }) =>
            route.startsWith('GET')
              ? { body: RECORD }
              : { status, body: { message: 'm', ...body } },
          store => store.rotate(ROTATE).pipe(Effect.flip),
        ).pipe(Effect.map(({ reason }) => reason));
      assert.strictEqual(yield* errorOf(404, { code: 'NotFoundError' }), 'NotFound');
      assert.strictEqual(yield* errorOf(401, { code: 'UnauthorizedError' }), 'Forbidden');
      assert.strictEqual(yield* errorOf(403, { code: 'ForbiddenError' }), 'Forbidden');
      assert.strictEqual(yield* errorOf(400, { code: 'BadRequestError' }), 'BadRequest');
      assert.strictEqual(yield* errorOf(413, { code: 'PayloadTooLargeError' }), 'BadRequest');
      for (const reason of ['EpochMismatch', 'GenerationMismatch'] as const) {
        assert.strictEqual(yield* errorOf(409, { code: 'ConflictError', reason }), reason);
      }
      assert.strictEqual(yield* errorOf(500, {}), 'Unavailable');
    }),
  );

  it.effect('gives up on a server that never answers, even as the run ends', () =>
    Effect.gen(function* () {
      const hanging: typeof globalThis.fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      const fiber = yield* Effect.flatMap(AgentAuthStore, store => store.rotate(ROTATE)).pipe(
        Effect.flip,
        Effect.uninterruptible,
        Effect.provide(
          AgentAuthStore.layerFromWorkerClient.pipe(
            Layer.provide(WorkerClient.layer),
            Layer.provide(Layer.succeed(FetchHttpClient.Fetch, hanging)),
          ),
        ),
        Effect.provide(testLayer()),
        Effect.forkChild,
      );
      yield* TestClock.adjust('31 seconds');
      assert.strictEqual((yield* Fiber.join(fiber)).reason, 'Unavailable');
    }),
  );
});
