import { CliAuthCreateRequestPayloadSchema } from '@codetinder/api/github';
import { AGENT_PROVIDERS, type AgentAuthRequestStatus, parseAgentAuthKey } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Command from 'effect/cli/Command';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import type * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as Terminal from 'effect/Terminal';
import { decryptAgentAuth } from './agent-auth-crypto';
import { CliLayer, cli } from './app';
import { ApprovalPollInterval, ApprovalPollTimeout } from './approval';
import { extractClaudeToken, parseRemoteUrl, parseRepo, summarizeExistingSetup } from './auth';
import { consoleText, type RecordedRequest, type ScriptedAnswer, testLayer } from './test-support';

const CLAUDE_TOKEN =
  'sk-ant-oat01-secret-token-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const LOCAL_SESSION = '{"refresh_token":"local-secret"}';
const FRESH_SESSION = '{"refresh_token":"fresh-secret"}';

const POLL_TOKEN = 'poll-token-'.padEnd(43, 'A');
const USER_CODE = 'ABCD-2345';
const REQUEST_ID = 'request-id-'.padEnd(22, 'A');
const CREATE_ROUTE = 'POST /api/cli/agent-auth/requests';
const STATUS_ROUTE = `GET /api/cli/agent-auth/requests/${REQUEST_ID}/status`;

type Ran = {
  readonly line: string;
  readonly stdin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};

type World = {
  /** What is typed at the prompts in turn. A `y`, an `n` or `down` is one key; other text ends in Enter. None: no terminal. */
  readonly typed?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly isGhReady?: boolean;
  readonly failing?: string;
  readonly remote?: string;
  /** Whether a vendor's login writes its file, as one that uses the keychain doesn't. */
  readonly isLoginFileWritten?: boolean;
  /** The names of the secrets the repository already has. */
  readonly repoSecrets?: readonly string[];
  /** The `CODETINDER_AGENT` variable the repository already has. */
  readonly repoAgent?: string;
  /** Raw PTY transcript text written when `script` runs `claude setup-token`. */
  readonly claudeTranscript?: string;
  /** What each look at the approval finds in turn, the last of them from then on. */
  readonly statuses?: readonly (AgentAuthRequestStatus | 'down' | 'gone')[];
  /** What codetinder.dev answers an upload with, instead of taking it. */
  readonly uploadAnswer?: ScriptedAnswer;
  readonly expiresAt?: string;
  readonly pollTimeout?: Duration.Duration;
};

/** Runs `codetinder auth` with no real process: each command is recorded with what it was piped. */
const runAuth = (
  args: readonly string[],
  {
    typed,
    env = {},
    isGhReady = true,
    failing,
    remote = 'git@github.com:ada/engine.git',
    isLoginFileWritten = true,
    repoSecrets = [],
    repoAgent,
    claudeTranscript,
    statuses = ['approved'],
    uploadAnswer,
    expiresAt = '1970-01-01T00:10:00Z',
    pollTimeout,
  }: World,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-home-' });
    yield* fs.makeDirectory(path.join(home, '.codex'));
    yield* fs.writeFileString(path.join(home, '.codex/auth.json'), LOCAL_SESSION);

    const ran: Ran[] = [];
    const requests: (RecordedRequest & {
      readonly origin: string;
      /** How many commands had run by then. */
      readonly commandCount: number;
    })[] = [];
    const approveUrlOf = (origin: string) => `${origin}/cli/auth/${REQUEST_ID}`;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const { origin, pathname } = new URL(request.url);
      const text = await request.text();
      const route = `${request.method} ${pathname}`;
      requests.push({
        route,
        origin,
        body: text === '' ? undefined : JSON.parse(text),
        authorization: request.headers.get('authorization'),
        commandCount: ran.length,
      });
      const answer = ((): ScriptedAnswer => {
        if (route === CREATE_ROUTE) {
          return (
            uploadAnswer ?? {
              body: {
                id: REQUEST_ID,
                approveUrl: approveUrlOf(origin),
                userCode: USER_CODE,
                pollToken: POLL_TOKEN,
                expiresAt,
              },
            }
          );
        }
        const lookCount = requests.filter(recorded => recorded.route === STATUS_ROUTE).length;
        const status = statuses[lookCount - 1] ?? statuses.at(-1);
        if (status === 'down') return { status: 503, body: {} };
        if (status === 'gone') {
          return { status: 404, body: { code: 'NotFoundError', message: 'No such request' } };
        }
        return { body: { status } };
      })();
      return Response.json(answer.body, { status: answer.status ?? 200 });
    };
    const spawn = (command: ChildProcess.Command) =>
      Effect.gen(function* () {
        if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
        const { env: childEnv = {}, stdin: input } = command.options;
        const line = [command.command, ...command.args].join(' ');
        const stdin = Stream.isStream(input)
          ? yield* Stream.mkString(Stream.decodeText(input)).pipe(Effect.orDie)
          : '';
        ran.push({ line, stdin, env: childEnv });
        if (command.command === 'script' && claudeTranscript !== undefined) {
          const transcriptPath =
            process.platform === 'linux' ? command.args.at(-1) : command.args[1];
          if (transcriptPath !== undefined) {
            yield* fs.writeFileString(transcriptPath, claudeTranscript).pipe(Effect.orDie);
          }
        }
        if (line === 'codex login' && childEnv.CODEX_HOME !== undefined && isLoginFileWritten) {
          const configText = yield* fs
            .readFileString(path.join(childEnv.CODEX_HOME, 'config.toml'))
            .pipe(Effect.orElseSucceed(() => ''));
          if (configText.includes('cli_auth_credentials_store = "file"')) {
            yield* fs
              .writeFileString(path.join(childEnv.CODEX_HOME, 'auth.json'), FRESH_SESSION)
              .pipe(Effect.orDie);
          }
        }
        if (
          line === 'agy acp --login' &&
          childEnv.HOME !== undefined &&
          childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1' &&
          isLoginFileWritten
        ) {
          const agyDir = path.join(childEnv.HOME, '.gemini/antigravity-cli');
          yield* fs.makeDirectory(agyDir, { recursive: true }).pipe(Effect.orDie);
          yield* fs
            .writeFileString(path.join(agyDir, 'antigravity-oauth-token'), FRESH_SESSION)
            .pipe(Effect.orDie);
        }
        if (
          line === 'grok login' &&
          childEnv.HOME !== undefined &&
          childEnv.HOME !== home &&
          isLoginFileWritten
        ) {
          const grokDir = path.join(childEnv.HOME, '.grok');
          yield* fs.makeDirectory(grokDir, { recursive: true }).pipe(Effect.orDie);
          yield* fs
            .writeFileString(path.join(grokDir, 'auth.json'), FRESH_SESSION)
            .pipe(Effect.orDie);
        }
        const stdout = (() => {
          if (line.includes('remote get-url')) return `${remote}\n`;
          if (line.startsWith('gh api ')) return JSON.stringify({ id: 42, name: 'engine' });
          if (line.startsWith('gh secret list')) {
            return JSON.stringify(repoSecrets.map(name => ({ name })));
          }
          if (line.startsWith('gh variable list')) {
            return JSON.stringify(
              repoAgent === undefined ? [] : [{ name: 'CODETINDER_AGENT', value: repoAgent }],
            );
          }
          return '';
        })();
        const isFailing =
          (line.startsWith('gh auth status') && !isGhReady) ||
          (failing !== undefined && line.startsWith(failing));
        const bytes = (text: string) =>
          text === '' ? Stream.empty : Stream.make(new TextEncoder().encode(text));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(isFailing ? 1 : 0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: bytes(stdout),
          stderr: bytes(isFailing ? 'HTTP 403: not allowed\n' : ''),
          all: bytes(stdout),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      });

    const key = (input: string, name: string): Terminal.UserInput => ({
      input: Option.some(input),
      key: { name, ctrl: false, meta: false, shift: false },
    });
    const keys = yield* Queue.make<Terminal.UserInput, never>();
    const keysOf = (text: string) => {
      if (text === 'down') return [key('', 'down')];
      if (text === 'y' || text === 'n') return [key(text, text)];
      return [...[...text].map(letter => key(letter, letter)), key('', 'return')];
    };
    yield* Queue.offerAll(keys, (typed ?? []).flatMap(keysOf));
    const screen: string[] = [];
    const terminal = Terminal.make({
      columns: Effect.succeed(200),
      rows: Effect.succeed(50),
      readInput: Effect.succeed(keys),
      readLine: Effect.fail(new Terminal.QuitError({})),
      display: text => Effect.sync(() => void screen.push(text)),
    });

    const exit = yield* Command.runWith(cli, { version: 'test' })(['auth', ...args]).pipe(
      Effect.provide(
        Layer.mergeAll(
          CliLayer,
          Layer.succeed(FetchHttpClient.Fetch, fetch),
          Layer.succeed(ApprovalPollInterval, Duration.zero),
          ...(pollTimeout === undefined ? [] : [Layer.succeed(ApprovalPollTimeout, pollTimeout)]),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
          Layer.succeed(Terminal.Terminal, terminal),
          Stdio.layerTest({
            stdin: Stream.empty,
            stdinIsTerminal: Effect.succeed(typed !== undefined),
            stdoutIsTerminal: Effect.succeed(typed !== undefined),
          }),
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ PATH: '/bin', HOME: home, ...env }),
          ),
        ),
      ),
      Effect.exit,
    );
    const output = `${yield* consoleText}\n${screen.join('')}`;
    const ghLines = ran.map(({ line }) => line).filter(line => line.startsWith('gh '));
    /** The commands that change the repository. */
    const ghWrites = ghLines.filter(line => /^gh (?:secret|variable) (?:set|delete) /.test(line));
    const keySecret = ran.find(({ line }) => line.startsWith('gh secret set'))?.stdin ?? '';
    const upload = requests.find(({ route }) => route === CREATE_ROUTE);
    const opened = ran
      .filter(({ line }) => /^(?:open|xdg-open|rundll32) /.test(line))
      .map(({ line }) => line.split(' ').at(-1));
    return {
      exit,
      ran,
      requests,
      upload,
      keySecret,
      opened,
      ghLines,
      ghWrites,
      output,
      home,
    };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

type Outcome = Effect.Success<ReturnType<typeof runAuth>>;

/** The credential a job would read: the upload opened with the key that was given to GitHub. */
const readStored = ({ upload, keySecret }: Outcome) =>
  Effect.gen(function* () {
    const { projectId, agent, mode, epoch, ciphertext } = yield* Schema.decodeUnknownEffect(
      CliAuthCreateRequestPayloadSchema,
    )(upload?.body);
    const parsedKey = parseAgentAuthKey(keySecret);
    assert.strictEqual(parsedKey?.epoch, epoch);
    assert.strictEqual(projectId, 'gh:42');
    const payload = yield* decryptAgentAuth({
      keyBase64Url: parsedKey?.keyBase64Url ?? '',
      projectId,
      agent,
      epoch,
      generation: 1,
      ciphertext,
    });
    assert.strictEqual(payload.mode, mode);
    return { agent, mode, secret: payload.secret };
  });

/**
 * No credential in anything printed or sent, in any command's arguments, or in what it inherits; and
 * the key nowhere but in `gh`'s stdin.
 */
const assertNothingLeaked = ({ exit, output, ran, requests, keySecret }: Outcome) => {
  const [, , keyBase64Url = ''] = keySecret.split('.');
  const secrets = [CLAUDE_TOKEN, 'local-secret', 'fresh-secret', 'api-key-secret', keyBase64Url];
  for (const secret of secrets.filter(text => text !== '')) {
    assert.notInclude(output, secret);
    assert.notInclude(JSON.stringify(exit), secret);
    assert.notInclude(JSON.stringify(requests), secret);
    for (const { line, env } of ran) {
      assert.notInclude(line, secret);
      assert.notInclude(JSON.stringify(env), secret);
    }
  }
  assert.notInclude(output, POLL_TOKEN);
};

/** The line of the failure a developer reads. */
const failureOf = ({ exit }: Outcome): string => {
  assert.strictEqual(exit._tag, 'Failure');
  return JSON.stringify(exit);
};

const CLAUDE_FLAGS = ['--agent', 'claude', '--mode', 'subscription'];
const CODEX_FLAGS = ['--agent', 'codex', '--mode', 'subscription'];

const KEY_SECRET = 'CODETINDER_AUTH_KEY';
const CLAUDE_SECRET = 'CODETINDER_CLAUDE_CODE_OAUTH_TOKEN';
const PAT_SECRET = 'CODETINDER_SECRETS_PAT';

const SET_KEY_LINE = `gh secret set ${KEY_SECRET} --repo github.com/ada/engine`;
const setAgentLine = (agent: string) =>
  `gh variable set CODETINDER_AGENT --body ${agent} --repo github.com/ada/engine`;

describe('codetinder auth', () => {
  it.effect('shows the whole plan first, and does none of it when declined', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['n'],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      const { output, ghWrites, requests, exit } = outcome;
      assert.strictEqual(exit._tag, 'Success');
      for (const text of [
        'Repository:  ada/engine',
        `Agent:       ${AGENT_PROVIDERS.claude.label}, by subscription`,
        'AES-256-GCM and uploads only the ciphertext to https://codetinder.dev',
        `${KEY_SECRET} (the decryption key, never sent to https://codetinder.dev)`,
        SET_KEY_LINE,
        setAgentLine('claude'),
        '(y/N)',
        // Declined, it says why there is no other way, and where to look.
        "This can't be set up by hand",
        'https://github.com/ada/engine/settings/secrets/actions',
        'https://github.com/ada/engine/settings/variables/actions',
      ]) {
        assert.include(output, text);
      }
      assert.notInclude(output, 'This removes');
      assert.notInclude(output, PAT_SECRET);
      assert.deepStrictEqual(ghWrites, []);
      assert.deepStrictEqual(requests, []);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('treats Enter alone as no', () =>
    Effect.gen(function* () {
      const { ghWrites, requests } = yield* runAuth(CLAUDE_FLAGS, { typed: [''] });
      assert.deepStrictEqual(ghWrites, []);
      assert.deepStrictEqual(requests, []);
    }),
  );

  it.effect('uploads the ciphertext, has it approved, then gives the key to GitHub alone', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['y'],
        env: { [CLAUDE_SECRET]: `${CLAUDE_TOKEN}\n` },
      });
      assert.deepStrictEqual(outcome.ghLines, [
        'gh auth status --hostname github.com',
        'gh secret list --repo github.com/ada/engine --json name',
        'gh variable list --repo github.com/ada/engine --json name,value',
        'gh api --hostname github.com repos/ada/engine',
        SET_KEY_LINE,
        setAgentLine('claude'),
      ]);
      assert.deepStrictEqual(yield* readStored(outcome), {
        agent: 'claude',
        mode: 'subscription',
        secret: CLAUDE_TOKEN,
      });
      assert.deepStrictEqual(
        outcome.requests.map(({ route, authorization }) => [route, authorization]),
        [
          [CREATE_ROUTE, null],
          [STATUS_ROUTE, `Bearer ${POLL_TOKEN}`],
        ],
      );
      // Nothing in the repository had changed when the approval was asked for.
      const writeIndex = outcome.ran.findIndex(({ line }) => line === SET_KEY_LINE);
      assert.isTrue(outcome.requests.every(({ commandCount }) => commandCount <= writeIndex));
      const approveUrl = `https://codetinder.dev/cli/auth/${REQUEST_ID}`;
      assert.include(outcome.output, `Confirmation code:  ${USER_CODE}`);
      assert.include(outcome.output, `Approve in browser: ${approveUrl}`);
      assert.include(outcome.output, '(Expires in 10 minutes');
      assert.deepStrictEqual(outcome.opened, [approveUrl]);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('gives gh and the browser opener our environment, less credentials and GH_HOST', () =>
    Effect.gen(function* () {
      const { ran } = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['y'],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN, GH_HOST: 'git.corp.example' },
      });
      const scrubbedCredentials = [
        KEY_SECRET,
        ...Object.values(AGENT_PROVIDERS).flatMap(({ secretName, apiKeySecretName }) => [
          secretName,
          apiKeySecretName,
        ]),
        'CLAUDE_CODE_OAUTH_TOKEN',
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'XAI_API_KEY',
        'GEMINI_API_KEY',
      ];
      for (const { env } of ran.filter(({ line }) => line.startsWith('gh '))) {
        for (const name of [...scrubbedCredentials, 'GH_HOST']) {
          assert.property(env, name);
          assert.isUndefined(env[name]);
        }
      }
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const openerRuns = ran.filter(({ line }) => line.startsWith(`${opener} `));
      assert.strictEqual(openerRuns.length, 1);
      for (const { env } of openerRuns) {
        for (const name of scrubbedCredentials) {
          assert.property(env, name);
          assert.isUndefined(env[name]);
        }
      }
    }),
  );

  it.effect('asks for the agent and mode, captures a wrapped Claude token automatically', () =>
    Effect.gen(function* () {
      const half = Math.floor(CLAUDE_TOKEN.length / 2);
      const transcript = [
        '✓ Long-lived authentication token created',
        '',
        'Your OAuth token (valid for 1 year):',
        '',
        `\u001b[33m${CLAUDE_TOKEN.slice(0, half)}\r\r`,
        `${CLAUDE_TOKEN.slice(half)}\u001b[39m\r`,
        '',
        'Store this token securely.',
      ].join('\n');
      // Claude, its subscription, yes, run `claude setup-token` — no manual paste needed.
      const outcome = yield* runAuth([], {
        typed: ['', '', 'y', ''],
        claudeTranscript: transcript,
      });
      assert.isTrue(
        outcome.ran.some(({ line }) => line.startsWith('script ') && line.includes('claude')),
      );
      assert.include(outcome.output, 'Captured the token from `claude setup-token`.');
      assert.strictEqual((yield* readStored(outcome)).secret, CLAUDE_TOKEN);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('falls back to a hidden paste prompt when Claude output has no parseable token', () =>
    Effect.gen(function* () {
      // Claude, its subscription, yes, run `claude setup-token`, then paste manually.
      const outcome = yield* runAuth([], {
        typed: ['', '', 'y', '', CLAUDE_TOKEN],
        claudeTranscript: 'Done! Check your browser.\n',
      });
      assert.include(outcome.output, "Couldn't read the token automatically");
      assert.strictEqual((yield* readStored(outcome)).secret, CLAUDE_TOKEN);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect(
    'falls back to plain `claude setup-token` when `script` exits with empty transcript',
    () =>
      Effect.gen(function* () {
        const outcome = yield* runAuth([], {
          typed: ['', '', 'y', '', CLAUDE_TOKEN],
          failing: 'script',
        });
        assert.isTrue(outcome.ran.some(({ line }) => line === 'claude setup-token'));
        assert.strictEqual((yield* readStored(outcome)).secret, CLAUDE_TOKEN);
        assertNothingLeaked(outcome);
      }),
  );

  it.effect('does not re-run `claude setup-token` when aborted after producing output', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([], {
        typed: ['', '', 'y', ''],
        failing: 'script',
        claudeTranscript: 'Opening browser to sign in...\n',
      });
      assert.strictEqual(outcome.exit._tag, 'Failure');
      assert.isFalse(outcome.ran.some(({ line }) => line === 'claude setup-token'));
      assert.deepStrictEqual(outcome.requests, []);
    }),
  );

  for (const agent of ['claude', 'codex', 'grok', 'agy'] as const) {
    it.effect(`stores an API key for ${agent}, with no terminal and no browser`, () =>
      Effect.gen(function* () {
        const outcome = yield* runAuth(
          ['--agent', agent, '--mode', 'api-key', '--repo', 'lin/kernel', '--yes'],
          { env: { [AGENT_PROVIDERS[agent].apiKeySecretName]: 'api-key-secret' } },
        );
        assert.deepStrictEqual(outcome.ghWrites, [
          `gh secret set ${KEY_SECRET} --repo github.com/lin/kernel`,
          `gh variable set CODETINDER_AGENT --body ${agent} --repo github.com/lin/kernel`,
        ]);
        assert.deepStrictEqual(yield* readStored(outcome), {
          agent,
          mode: 'api-key',
          secret: 'api-key-secret',
        });
        // The link is there to open elsewhere.
        assert.include(outcome.output, `Confirmation code:  ${USER_CODE}`);
        assert.deepStrictEqual(outcome.opened, []);
        assertNothingLeaked(outcome);
      }),
    );
  }

  it.effect("signs in afresh for a rotating login, leaving this computer's alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Yes, a fresh login.
      const outcome = yield* runAuth(CODEX_FLAGS, { typed: ['y', ''] });
      const { output, ran, home } = outcome;
      assert.include(output, 'GitHub Actions and your computer need a login each');
      assert.notInclude(output, 'GitHub token');

      const [login] = ran.filter(({ line }) => line === 'codex login');
      const loginHome = login?.env.HOME ?? home;
      assert.notStrictEqual(loginHome, home);
      assert.strictEqual(login?.env.CODEX_HOME, `${loginHome}/.codex`);
      assert.isFalse(yield* fs.exists(loginHome));
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('codex')]);
      assert.deepStrictEqual(yield* readStored(outcome), {
        agent: 'codex',
        mode: 'subscription',
        secret: FRESH_SESSION,
      });
      assertNothingLeaked(outcome);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect('sets up an Antigravity subscription with forced file-based token storage', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const outcome = yield* runAuth(['--agent', 'agy', '--mode', 'subscription'], {
        typed: ['y', ''],
      });
      const { ran, home } = outcome;
      const [login] = ran.filter(({ line }) => line === 'agy acp --login');
      const loginHome = login?.env.HOME ?? home;
      assert.notStrictEqual(loginHome, home);
      assert.strictEqual(login?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.strictEqual(login?.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.isFalse(yield* fs.exists(loginHome));
      assert.strictEqual((yield* readStored(outcome)).secret, FRESH_SESSION);
      assertNothingLeaked(outcome);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("hands over this computer's login only with a new one here straight after", () =>
    Effect.gen(function* () {
      // Yes, the existing login, then run the login again.
      const outcome = yield* runAuth(CODEX_FLAGS, { typed: ['y', 'down', '', 'y'] });
      const { output, ran } = outcome;
      assert.include(output, "That login is GitHub Actions' now. Sign in again on this computer");
      assert.strictEqual((yield* readStored(outcome)).secret, LOCAL_SESSION);
      const lines = ran.map(({ line }) => line);
      const loginIndex = lines.indexOf('codex login');
      assert.isAbove(loginIndex, lines.indexOf(SET_KEY_LINE));
      // The new login is this computer's own.
      assert.deepStrictEqual(ran[loginIndex]?.env, {});
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('says the login must be renewed here, when run without a terminal', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--session', 'existing', '--yes'], {});
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Sign in again on this computer');
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('uploads nothing when a fresh login leaves no file, as with a keychain', () =>
    Effect.gen(function* () {
      const { exit, ran, ghWrites, requests } = yield* runAuth(
        [...CODEX_FLAGS, '--session', 'fresh', '--yes'],
        { isLoginFileWritten: false },
      );
      assert.strictEqual(exit._tag, 'Failure');
      assert.isTrue(ran.some(({ line }) => line === 'codex login'));
      assert.deepStrictEqual(ghWrites, []);
      assert.deepStrictEqual(requests, []);
    }),
  );

  it.effect('on a dry run, shows the plan and gathers, uploads and changes nothing', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--dry-run'], {});
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, SET_KEY_LINE);
      assert.include(outcome.output, 'Dry run: nothing was set.');
      assert.deepStrictEqual(outcome.ghWrites, []);
      assert.deepStrictEqual(outcome.requests, []);
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
    }),
  );

  it.effect('fails when gh is missing or signed out, asking for no credential', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--session', 'fresh', '--yes'], {
        isGhReady: false,
      });
      assert.include(failureOf(outcome), 'gh auth login');
      assert.deepStrictEqual(outcome.ghLines, ['gh auth status --hostname github.com']);
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
      assert.deepStrictEqual(outcome.requests, []);
    }),
  );

  it.effect("fails before signing in when gh can't read the repository", () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--session', 'fresh', '--yes'], {
        failing: 'gh api',
      });
      assert.include(
        failureOf(outcome),
        "Nothing was set: `gh` couldn't read ada/engine: HTTP 403: not allowed",
      );
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
      assert.deepStrictEqual(outcome.requests, []);
    }),
  );

  it.effect('sets nothing without a terminal to confirm in, unless told --yes', () =>
    Effect.gen(function* () {
      const { exit, ghWrites, requests, output } = yield* runAuth(CLAUDE_FLAGS, {});
      assert.strictEqual(exit._tag, 'Success');
      assert.deepStrictEqual(ghWrites, []);
      assert.deepStrictEqual(requests, []);
      assert.include(output, 'pass --yes');
    }),
  );

  it.effect('uploads to CODETINDER_URL, and names it throughout', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--yes'], {
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN, CODETINDER_URL: 'http://localhost:8791/' },
      });
      assert.deepStrictEqual(
        [...new Set(outcome.requests.map(({ origin }) => origin))],
        ['http://localhost:8791'],
      );
      assert.include(outcome.output, 'never sent to http://localhost:8791)');
      assert.notInclude(outcome.output, 'https://codetinder.dev');

      const malformed = yield* runAuth(CLAUDE_FLAGS, { env: { CODETINDER_URL: 'not a url' } });
      assert.include(failureOf(malformed), 'CODETINDER_URL is not a URL.');
    }),
  );
});

describe('the approval of an upload', () => {
  const FLAGS = [...CLAUDE_FLAGS, '--yes'];
  const WORLD = { env: { [CLAUDE_SECRET]: CLAUDE_TOKEN } } satisfies World;

  it.effect('is waited for, through a server that is down for a while', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(FLAGS, {
        ...WORLD,
        statuses: ['pending', 'down', 'pending', 'approved'],
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.strictEqual(outcome.requests.filter(({ route }) => route === STATUS_ROUTE).length, 4);
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('claude')]);
    }),
  );

  const refusals: readonly (Pick<
    World,
    'statuses' | 'expiresAt' | 'pollTimeout' | 'uploadAnswer'
  > & {
    readonly name: string;
    readonly says: string;
  })[] = [
    {
      name: 'is rejected',
      statuses: ['pending', 'rejected'],
      says: 'Upload was rejected in the browser. Nothing in GitHub Secrets was changed.',
    },
    {
      name: 'expires',
      statuses: ['pending', 'expired'],
      says: 'Approval link expired before it was approved. Run `npx codetinder auth` again; nothing in GitHub Secrets was changed.',
    },
    {
      name: 'is dropped by the server',
      statuses: ['gone'],
      says: 'Approval link expired before it was approved.',
    },
    {
      name: 'is past its time with the server down',
      statuses: ['down'],
      pollTimeout: Duration.zero,
      says: 'Approval link expired before it was approved.',
    },
    {
      name: 'cannot be asked for',
      uploadAnswer: {
        status: 429,
        body: { code: 'RateLimitedError', message: 'Too many requests.' },
      },
      says: "Couldn't upload the encrypted credential to https://codetinder.dev: Too many requests. Nothing in GitHub Secrets was changed.",
    },
  ];
  for (const { name, says, ...world } of refusals) {
    it.effect(`changes nothing in the repository when it ${name}`, () =>
      Effect.gen(function* () {
        const outcome = yield* runAuth(FLAGS, {
          ...WORLD,
          ...world,
          repoSecrets: [CLAUDE_SECRET],
        });
        assert.include(failureOf(outcome), says);
        assert.deepStrictEqual(outcome.ghWrites, []);
        assertNothingLeaked(outcome);
      }),
    );
  }

  it.effect(
    'keeps polling until the server decides expiry, even when the local clock is ahead',
    () =>
      Effect.gen(function* () {
        const { exit } = yield* runAuth(FLAGS, {
          ...WORLD,
          statuses: ['pending', 'down', 'approved'],
          expiresAt: '1970-01-01T00:00:00Z',
        });
        assert.strictEqual(exit._tag, 'Success');
      }),
  );

  it.effect('counts when given just before the local backstop ends', () =>
    Effect.gen(function* () {
      const { exit } = yield* runAuth(FLAGS, { ...WORLD, pollTimeout: Duration.zero });
      assert.strictEqual(exit._tag, 'Success');
    }),
  );

  it.effect('goes on when no browser can be opened', () =>
    Effect.gen(function* () {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const { exit, output } = yield* runAuth(CLAUDE_FLAGS, {
        ...WORLD,
        typed: ['y'],
        failing: opener,
      });
      assert.strictEqual(exit._tag, 'Success');
      assert.notInclude(output, 'HTTP 403');
    }),
  );

  it.effect('says how to recover when gh then refuses the key, and sets no variable', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(FLAGS, {
        ...WORLD,
        failing: 'gh secret set',
        repoSecrets: [CLAUDE_SECRET],
      });
      const failure = failureOf(outcome);
      assert.include(
        failure,
        `The encrypted credential was saved on https://codetinder.dev, but \`gh\` couldn't set ${KEY_SECRET}, the key that opens it: HTTP 403: not allowed.`,
      );
      assert.include(failure, 're-run `npx codetinder auth`');
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE]);
      assert.notStrictEqual(outcome.keySecret, '');
      assertNothingLeaked(outcome);
    }),
  );
});

const ON_CODEX = { repoAgent: 'codex', repoSecrets: [KEY_SECRET] };
const ON_CLAUDE = { repoAgent: 'claude', repoSecrets: [KEY_SECRET] };

describe('codetinder auth over an existing setup', () => {
  it.effect('says what is there, and re-authenticates the current agent when asked', () =>
    Effect.gen(function* () {
      // Re-authenticate, subscription, yes, a fresh login.
      const outcome = yield* runAuth([], { ...ON_CODEX, typed: ['', '', 'y', ''] });
      assert.include(
        outcome.output,
        `ada/engine already has CodeTinder: active agent Codex; ${KEY_SECRET} is set.`,
      );
      assert.include(outcome.output, 'Re-authenticate Codex');
      assert.notInclude(outcome.output, 'This removes');
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('codex')]);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('switches to another agent', () =>
    Effect.gen(function* () {
      // Switch, the first of the others (Claude), its subscription, yes.
      const outcome = yield* runAuth([], {
        ...ON_CODEX,
        typed: ['down', '', '', '', 'y'],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.include(outcome.output, `active agent Codex; ${KEY_SECRET} is set.`);
      assert.notInclude(outcome.output, AGENT_PROVIDERS.codex.label);
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('claude')]);
      assert.strictEqual((yield* readStored(outcome)).agent, 'claude');
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('switches to the agent named by --agent once confirmed', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(['--agent', 'grok', '--mode', 'api-key'], {
        ...ON_CODEX,
        typed: ['', 'y'],
        env: { CODETINDER_XAI_API_KEY: 'api-key-secret' },
      });
      assert.include(outcome.output, 'Codex is already set up on ada/engine.');
      assert.include(outcome.output, 'Switch to Grok');
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('grok')]);
    }),
  );

  it.effect(
    're-authenticates the current agent instead of the one named, ignoring the other mode flag',
    () =>
      Effect.gen(function* () {
        // Pick "Re-authenticate Claude instead", accept subscription mode, yes.
        const outcome = yield* runAuth(['--agent', 'codex', '--mode', 'api-key'], {
          ...ON_CLAUDE,
          typed: ['down', '', '', 'y'],
          env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
        });
        assert.include(outcome.output, 'Re-authenticate Claude instead');
        assert.deepStrictEqual(yield* readStored(outcome), {
          agent: 'claude',
          mode: 'subscription',
          secret: CLAUDE_TOKEN,
        });
      }),
  );

  it.effect('asks nothing about switching when --agent is the current one', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(['--agent', 'codex', '--mode', 'api-key'], {
        ...ON_CODEX,
        typed: ['y'],
        env: { CODETINDER_OPENAI_API_KEY: 'api-key-secret' },
      });
      assert.include(outcome.output, 'Codex is already set up: re-authenticating it.');
      assert.notInclude(outcome.output, 'What would you like to do?');
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('codex')]);
    }),
  );

  it.effect("never lists or removes secrets other than CodeTinder's key", () =>
    Effect.gen(function* () {
      const unmanagedSecretNames = [
        'OPENAI_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'CODETINDER_CUSTOM_TOKEN',
        'CODETINDER_CODEX_AUTH_JSON',
      ];
      const outcome = yield* runAuth(['--agent', 'grok', '--mode', 'api-key', '--yes'], {
        repoAgent: 'codex',
        repoSecrets: [...unmanagedSecretNames, KEY_SECRET],
        env: { CODETINDER_XAI_API_KEY: 'api-key-secret' },
      });
      for (const name of unmanagedSecretNames) assert.notInclude(outcome.output, name);
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('grok')]);
    }),
  );

  it.effect('changes nothing when the new login fails partway through a switch', () =>
    Effect.gen(function* () {
      const flags = [...CODEX_FLAGS, '--session', 'fresh', '--yes'];
      for (const failure of [{ isLoginFileWritten: false }, { failing: 'codex login' }]) {
        const outcome = yield* runAuth(flags, { ...ON_CLAUDE, ...failure });
        assert.strictEqual(outcome.exit._tag, 'Failure');
        assert.isTrue(outcome.ran.some(({ line }) => line === 'codex login'));
        assert.deepStrictEqual(outcome.ghWrites, []);
        assert.deepStrictEqual(outcome.requests, []);
      }
    }),
  );

  it.effect('notes when secrets or variables cannot be listed and keeps the other inventory', () =>
    Effect.gen(function* () {
      const flags = ['--agent', 'grok', '--mode', 'api-key', '--yes'];
      const env = { CODETINDER_XAI_API_KEY: 'api-key-secret' };
      const noSecrets = yield* runAuth(flags, {
        ...ON_CODEX,
        failing: 'gh secret list',
        env,
      });
      assert.strictEqual(noSecrets.exit._tag, 'Success');
      assert.include(noSecrets.output, "Couldn't read existing secrets on ada/engine");
      assert.include(noSecrets.output, 'existing secrets unreadable');
      assert.deepStrictEqual(noSecrets.ghWrites, [SET_KEY_LINE, setAgentLine('grok')]);

      const noVariables = yield* runAuth(flags, {
        ...ON_CODEX,
        failing: 'gh variable list',
        env,
      });
      assert.strictEqual(noVariables.exit._tag, 'Success');
      assert.include(noVariables.output, "Couldn't read existing variables on ada/engine");
      assert.include(noVariables.output, 'active agent unknown');
      assert.deepStrictEqual(noVariables.ghWrites, [SET_KEY_LINE, setAgentLine('grok')]);
    }),
  );

  it.effect('skips the switch prompt on a dry run', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--dry-run'], {
        ...ON_CODEX,
        typed: [],
      });
      assert.notInclude(outcome.output, 'What would you like to do?');
      assert.deepStrictEqual(outcome.ghWrites, []);
    }),
  );

  it.effect('shows a chosen agent that has no secret yet', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--dry-run'], { repoAgent: 'codex' });
      assert.include(
        outcome.output,
        `ada/engine already has CodeTinder: active agent Codex; no ${KEY_SECRET} yet.`,
      );
      assert.notInclude(outcome.output, 'This removes');
    }),
  );

  it.effect('asks for the agent as usual when the key is set and no agent is chosen', () =>
    Effect.gen(function* () {
      // Claude, its subscription, yes.
      const outcome = yield* runAuth([], {
        repoSecrets: [KEY_SECRET],
        typed: ['', '', 'y'],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.include(outcome.output, 'CODETINDER_AGENT names no agent');
      assert.notInclude(outcome.output, 'What would you like to do?');
      assert.deepStrictEqual(outcome.ghWrites, [SET_KEY_LINE, setAgentLine('claude')]);
    }),
  );
});

describe('summarizeExistingSetup', () => {
  it('offers the active agent only when CODETINDER_AGENT names a known agent', () => {
    const active = summarizeExistingSetup(
      [KEY_SECRET],
      [{ name: 'CODETINDER_AGENT', value: 'claude' }],
    );
    assert.strictEqual(active.activeAgent, 'claude');

    const unknown = summarizeExistingSetup(
      [KEY_SECRET],
      [{ name: 'CODETINDER_AGENT', value: 'unknown' }],
    );
    assert.strictEqual(unknown.activeAgent, undefined);
    assert.strictEqual(summarizeExistingSetup([KEY_SECRET], []).activeAgent, undefined);
  });

  it('counts only CODETINDER_AUTH_KEY among repository secrets', () => {
    const summary = summarizeExistingSetup(
      ['CODETINDER_CUSTOM_TOKEN', 'OPENAI_API_KEY', PAT_SECRET, KEY_SECRET],
      [],
    );
    assert.isTrue(summary.hasAuthKey);
    assert.deepStrictEqual(summary.managedSecretNames, [KEY_SECRET]);
    assert.isFalse(summarizeExistingSetup([PAT_SECRET], []).hasAuthKey);
  });
});

describe('parseRemoteUrl', () => {
  it('reads the repository from every form of GitHub remote', () => {
    for (const remote of [
      'git@github.com:ada/engine.git',
      'https://github.com/ada/engine.git',
      'https://github.com/ada/engine',
      ['https://', 'x-access-token', ':tok@github.com/ada/engine.git'].join(''),
      'ssh://git@github.com/ada/engine.git',
      'ssh://git@ssh.github.com:443/ada/engine.git',
    ]) {
      assert.deepStrictEqual(parseRemoteUrl(remote), Option.some('ada/engine'), remote);
    }
  });

  it('finds none in another host or a malformed one', () => {
    for (const remote of [
      'git@gitlab.com:ada/engine.git',
      'https://github.com.evil.example/ada/engine.git',
      'https://evil.example/github.com/ada/engine',
      '/srv/git/engine.git',
      'https://github.com/ada',
    ]) {
      assert.deepStrictEqual(parseRemoteUrl(remote), Option.none(), remote);
    }
  });
});

describe('extractClaudeToken', () => {
  const sample =
    'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789_xyz';

  it('extracts a single-line token and deduplicates repeated export lines', () => {
    const raw = `Your OAuth token:\n\n${sample}\n\nUse: export CLAUDE_CODE_OAUTH_TOKEN=${sample}\n`;
    assert.deepStrictEqual(extractClaudeToken(raw), Option.some(sample));
  });

  it('strips ANSI escapes and rejoins soft-wrapped lines inside the token paragraph', () => {
    const raw = [
      'spinner...\u001b[2K✓ Long-lived authentication token created\r\r\n',
      '\r\r\n',
      `\u001b[33m${sample.slice(0, 34)}  \r\r\n`,
      `${sample.slice(34, 68)}\r\r\n`,
      `${sample.slice(68)}\u001b[39m\r\r\n`,
      '\r\r\n',
      'Store this token securely.\r\r\n',
    ].join('');
    assert.deepStrictEqual(extractClaudeToken(raw), Option.some(sample));
  });

  it('handles wrapped quoted export lines', () => {
    const raw = `export CLAUDE_CODE_OAUTH_TOKEN="${sample.slice(0, 48)}\r\n${sample.slice(48)}"\r\n`;
    assert.deepStrictEqual(extractClaudeToken(raw), Option.some(sample));
  });

  it('returns none for short, truncated, overwritten, or conflicting tokens', () => {
    const other = `${sample}diff`;
    assert.deepStrictEqual(extractClaudeToken('sk-ant-oat01-short'), Option.none());
    assert.deepStrictEqual(extractClaudeToken(sample.slice(0, 50)), Option.none());
    assert.deepStrictEqual(extractClaudeToken(`${sample}...`), Option.none());
    assert.deepStrictEqual(extractClaudeToken(`${sample}\r${other}\n`), Option.none());
    assert.deepStrictEqual(extractClaudeToken(`${sample}\n${other}\n`), Option.none());
    assert.deepStrictEqual(extractClaudeToken(`${sample}\n\n${other}\n`), Option.none());
  });
});

describe('parseRepo', () => {
  it('takes owner/repo and nothing else', () => {
    assert.deepStrictEqual(parseRepo('ada/engine'), Option.some('ada/engine'));
    for (const text of ['ada', 'ada/engine/tree', 'ada/', 'ada/en gine', 'ada/$(id)']) {
      assert.deepStrictEqual(parseRepo(text), Option.none(), text);
    }
  });
});
