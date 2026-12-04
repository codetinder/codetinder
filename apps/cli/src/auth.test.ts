import { tmpdir } from 'node:os';
import { CliAuthCreateRequestPayloadSchema } from '@codetinder/api/github';
import {
  AGENT_PROVIDERS,
  type AgentAuthRequestStatus,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
} from '@codetinder/core';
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
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import { decryptAgentAuth, deriveRepoPublicKey, generateRepoKeyPair } from './agent-auth-crypto';
import { CliLayer, cli } from './app';
import { ApprovalPollInterval, ApprovalPollTimeout } from './approval';
import { extractClaudeToken } from './auth';
import { CREDENTIAL_ENV_NAMES } from './shell';
import {
  consoleText,
  endedProcess,
  REPO_PRIVATE_KEY,
  type RecordedRequest,
  type ScriptedAnswer,
  testLayer,
  typingTerminal,
} from './test-support';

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
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
};

type World = {
  /** What is typed at the prompts in turn (see `typingTerminal`). None: no terminal. */
  readonly typed?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly failing?: string;
  /** The git remotes here, by name. */
  readonly remotes?: Readonly<Record<string, string>>;
  /** What the current branch tracks. */
  readonly upstream?: string;
  /** Whether a vendor's login writes its file, as one that uses the keychain doesn't. */
  readonly isLoginFileWritten?: boolean;
  /** The remote default branch's `.codetinder/config.json`; null for none. By default it has the repository's key. */
  readonly config?: string | null;
  /** Optional per-remote overrides for `.codetinder/config.json` on `<remote>/main`. */
  readonly remoteConfigs?: Readonly<Record<string, string | null>>;
  /** Optional working-tree `.codetinder/config.json` to prove `auth` never reads it. */
  readonly workingTreeConfig?: string | null;
  /** Whether remote default-branch tracking refs exist locally. */
  readonly hasRemoteRef?: boolean;
  /** Git tree mode reported by `ls-tree` for `.codetinder/config.json`. */
  readonly remoteConfigMode?: '100644' | '120000';
  /** Raw PTY transcript text written when `script` runs `claude setup-token`. */
  readonly claudeTranscript?: string;
  /** What each look at the approval finds in turn, the last of them from then on. */
  readonly statuses?: readonly (AgentAuthRequestStatus | 'down' | 'gone')[];
  /** What codetinder.dev answers an upload with, instead of taking it. */
  readonly uploadAnswer?: ScriptedAnswer;
  readonly expiresAt?: string;
  readonly pollTimeout?: Duration.Duration;
};

const configWith = (fields: Readonly<Record<string, unknown>>) =>
  JSON.stringify({
    version: 1,
    install: 'npm ci',
    test: 'npm test',
    proposal: 'pull-request',
    tone: 'plain',
    ...fields,
  });

/** Runs `codetinder auth` with no real process: each command is recorded with what it was piped. */
const runAuth = (
  args: readonly string[],
  {
    typed,
    env = {},
    failing,
    remotes = { origin: 'git@github.com:ada/engine.git' },
    upstream,
    isLoginFileWritten = true,
    config,
    remoteConfigs,
    workingTreeConfig,
    hasRemoteRef = true,
    remoteConfigMode = '100644',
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
    const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
    const defaultConfig = config === undefined ? configWith({ publicKey }) : config;
    const remoteConfigOf = (remoteName: string): string | null =>
      remoteConfigs !== undefined && Object.hasOwn(remoteConfigs, remoteName)
        ? (remoteConfigs[remoteName] ?? null)
        : defaultConfig;
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-checkout-' });
    const treeConfig = workingTreeConfig === undefined ? defaultConfig : workingTreeConfig;
    if (treeConfig !== null) {
      yield* fs.makeDirectory(path.join(checkout, '.codetinder'));
      yield* fs.writeFileString(path.join(checkout, PROJECT_CONFIG_PATH), treeConfig);
    }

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
        const { cwd, env: childEnv = {}, stdin: input } = command.options;
        const line = [command.command, ...command.args].join(' ');
        const stdin = Stream.isStream(input)
          ? yield* Stream.mkString(Stream.decodeText(input)).pipe(Effect.orDie)
          : '';
        ran.push({ line, stdin, cwd, env: childEnv });
        if (command.command === 'script' && claudeTranscript !== undefined) {
          const transcriptPath =
            process.platform === 'linux' ? command.args.at(-1) : command.args[1];
          if (transcriptPath !== undefined) {
            yield* fs.writeFileString(transcriptPath, claudeTranscript).pipe(Effect.orDie);
          }
        }
        const writeLogin = (dir: string | undefined, file: string) =>
          dir === undefined || !isLoginFileWritten
            ? Effect.void
            : fs
                .makeDirectory(path.dirname(path.join(dir, file)), { recursive: true })
                .pipe(
                  Effect.andThen(fs.writeFileString(path.join(dir, file), FRESH_SESSION)),
                  Effect.orDie,
                );
        if (line === 'codex login' && childEnv.CODEX_HOME !== undefined) {
          const configText = yield* fs
            .readFileString(path.join(childEnv.CODEX_HOME, 'config.toml'))
            .pipe(Effect.orElseSucceed(() => ''));
          if (configText.includes('cli_auth_credentials_store = "file"')) {
            yield* writeLogin(childEnv.CODEX_HOME, 'auth.json');
          }
        }
        if (line.startsWith('agy acp --login')) {
          // As the real one does: wherever GEMINI_HOME is, it writes to the flag's directory.
          const geminiDir = command.args
            .find(arg => arg.startsWith('--gemini-dir='))
            ?.slice('--gemini-dir='.length);
          yield* writeLogin(geminiDir, 'antigravity-cli/antigravity-oauth-token');
        }
        if (line.startsWith('grok login')) yield* writeLogin(childEnv.GROK_HOME, 'auth.json');
        let missingGitObject = false;
        const stdout = (() => {
          if (line.endsWith('rev-parse --show-toplevel')) return checkout;
          if (line === 'git remote') return Object.keys(remotes).join('\n');
          if (line.startsWith('git remote get-url')) {
            return remotes[command.args.at(-1) ?? ''] ?? '';
          }
          if (line.endsWith(' @{upstream}')) return upstream ?? '';
          const symMatch = /^git symbolic-ref --quiet refs\/remotes\/([^/\s]+)\/HEAD$/u.exec(line);
          if (symMatch !== null) {
            const remoteName = symMatch[1] ?? '';
            return hasRemoteRef && Object.hasOwn(remotes, remoteName)
              ? `refs/remotes/${remoteName}/main\n`
              : '';
          }
          const verifyMatch =
            /^git rev-parse --verify --quiet refs\/remotes\/([^/\s]+)\/([^/\s]+)\^\{commit\}$/u.exec(
              line,
            );
          if (verifyMatch !== null) {
            const remoteName = verifyMatch[1] ?? '';
            const branch = verifyMatch[2] ?? '';
            return hasRemoteRef && Object.hasOwn(remotes, remoteName) && branch === 'main'
              ? 'deadbeef\n'
              : '';
          }
          const lsMatch = /^git ls-tree -z refs\/remotes\/([^/\s]+)\/main -- (.+)$/u.exec(line);
          if (lsMatch !== null) {
            const remoteName = lsMatch[1] ?? '';
            const filePath = lsMatch[2] ?? '';
            if (!hasRemoteRef || filePath !== PROJECT_CONFIG_PATH) return '';
            const text = remoteConfigOf(remoteName);
            return text === null ? '' : `${remoteConfigMode} blob ${'a'.repeat(40)}\t${filePath}\0`;
          }
          const showMatch = /^git show refs\/remotes\/([^/\s]+)\/main:(.+)$/u.exec(line);
          if (showMatch !== null) {
            const remoteName = showMatch[1] ?? '';
            const filePath = showMatch[2] ?? '';
            const text =
              hasRemoteRef && filePath === PROJECT_CONFIG_PATH ? remoteConfigOf(remoteName) : null;
            if (text === null) {
              missingGitObject = true;
              return '';
            }
            return text;
          }
          return '';
        })();
        const isFailing =
          missingGitObject ||
          ((line.startsWith('git rev-parse') || line.startsWith('git symbolic-ref')) &&
            stdout === '') ||
          (failing !== undefined && line.startsWith(failing));
        return endedProcess({
          stdout,
          ...(isFailing ? { exitCode: 1, stderr: 'HTTP 403: not allowed\n' } : {}),
        });
      });

    const { layer: terminalLayer, screen } = yield* typingTerminal(typed ?? []);

    const exit = yield* Command.runWith(cli, { version: 'test' })(['auth', ...args]).pipe(
      Effect.provide(
        Layer.mergeAll(
          CliLayer,
          Layer.succeed(FetchHttpClient.Fetch, fetch),
          Layer.succeed(ApprovalPollInterval, Duration.zero),
          ...(pollTimeout === undefined ? [] : [Layer.succeed(ApprovalPollTimeout, pollTimeout)]),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
          terminalLayer,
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
    const upload = requests.find(({ route }) => route === CREATE_ROUTE);
    const opened = ran
      .filter(({ line }) => /^(?:open|xdg-open|rundll32) /.test(line))
      .map(({ line }) => line.split(' ').at(-1));
    return {
      exit,
      ran,
      requests,
      upload,
      opened,
      output,
    };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

type Outcome = Effect.Success<ReturnType<typeof runAuth>>;

/** The credential a job would read: the upload opened with the repository's private key. */
const readStored = ({ upload }: Outcome) =>
  Effect.gen(function* () {
    const { repoFullName, agent, mode, epoch, ciphertext } = yield* Schema.decodeUnknownEffect(
      CliAuthCreateRequestPayloadSchema,
    )(upload?.body);
    const payload = yield* decryptAgentAuth({
      privateKey: REPO_PRIVATE_KEY,
      agent,
      epoch,
      generation: 1,
      ciphertext,
    });
    assert.strictEqual(payload.mode, mode);
    return { repoFullName, agent, mode, secret: payload.secret };
  });

/** No credential in anything printed or sent, in any command's arguments, or in what it inherits. */
const assertNothingLeaked = ({ exit, output, ran, requests }: Outcome) => {
  const secrets = [CLAUDE_TOKEN, 'local-secret', 'fresh-secret', 'api-key-secret'];
  for (const secret of secrets) {
    assert.notInclude(output, secret);
    assert.notInclude(JSON.stringify(exit), secret);
    assert.notInclude(JSON.stringify(requests), secret);
    for (const { line, env } of ran) {
      assert.notInclude(line, secret);
      assert.notInclude(JSON.stringify(env), secret);
    }
  }
  assert.notInclude(output, POLL_TOKEN);
  // GitHub Secrets are `setup`'s to change.
  assert.isFalse(ran.some(({ line }) => line.startsWith('gh ')));
};

/** The line of the failure a developer reads. */
const failureOf = ({ exit }: Outcome): string => {
  assert.strictEqual(exit._tag, 'Failure');
  return JSON.stringify(exit);
};

const CLAUDE_FLAGS = ['--agent', 'claude', '--mode', 'subscription'];
const CODEX_FLAGS = ['--agent', 'codex', '--mode', 'subscription'];

const CLAUDE_SECRET = 'CODETINDER_CLAUDE_CODE_OAUTH_TOKEN';

const APPROVE_URL = `https://codetinder.dev/cli/auth/${REQUEST_ID}`;

describe('codetinder auth', () => {
  it.effect('shows the whole plan first, and does none of it when declined', () =>
    Effect.gen(function* () {
      // Enter alone is a no, too.
      for (const answer of ['n', '']) {
        const outcome = yield* runAuth(CLAUDE_FLAGS, {
          typed: [answer],
          env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
        });
        const expectedKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
        assert.strictEqual(outcome.exit._tag, 'Success');
        for (const text of [
          'Repository:  ada/engine',
          `Agent:       ${AGENT_PROVIDERS.claude.label}, by subscription`,
          `Public key:  ${expectedKey} (origin/main)`,
          "encrypted on this computer with the repository's public key",
          'Only the ciphertext is uploaded to https://codetinder.dev',
          `${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets stays unchanged.`,
          '(y/N)',
          'Nothing was set.',
        ]) {
          assert.include(outcome.output, text);
        }
        assert.deepStrictEqual(outcome.requests, []);
        assertNothingLeaked(outcome);
      }
    }),
  );

  it.effect('uploads what only the private key opens, approved in the browser, without gh', () =>
    Effect.gen(function* () {
      // Yes, then open the browser.
      const outcome = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['y', ''],
        env: { [CLAUDE_SECRET]: `${CLAUDE_TOKEN}\n` },
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.deepStrictEqual(yield* readStored(outcome), {
        repoFullName: 'ada/engine',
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
      assert.include(outcome.output, `Confirmation code:  ${USER_CODE}`);
      assert.include(outcome.output, `Approve in browser: ${APPROVE_URL}`);
      assert.include(outcome.output, '(Expires in 10 minutes. Confirm the code matches');
      assert.include(outcome.output, 'Waiting for approval...');
      assert.include(outcome.output, "Approved: CodeTinder runs Claude on ada/engine's");
      assert.deepStrictEqual(outcome.opened, [APPROVE_URL]);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('opens no browser for someone who has approved already, or before they choose', () =>
    Effect.gen(function* () {
      const env = { [CLAUDE_SECRET]: CLAUDE_TOKEN };
      const approved = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['y', 'down', ''],
        env,
        statuses: ['pending', 'approved'],
      });
      assert.strictEqual(approved.exit._tag, 'Success');
      assert.include(approved.output, "I've already approved it");
      assert.include(approved.output, 'Approved: ');
      assert.deepStrictEqual(approved.opened, []);

      const stopped = yield* runAuth(CLAUDE_FLAGS, { typed: ['y'], env });
      assert.include(stopped.output, `Confirmation code:  ${USER_CODE}`);
      assert.include(stopped.output, 'Stopped.');
      assert.deepStrictEqual(stopped.opened, []);
      assert.deepStrictEqual(
        stopped.requests.map(({ route }) => route),
        [CREATE_ROUTE],
      );
    }),
  );

  it.effect('asks nothing and opens nothing with --yes, even in a terminal', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--yes'], {
        typed: [],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, `Approve in browser: ${APPROVE_URL}`);
      assert.notInclude(outcome.output, 'Open in browser');
      assert.deepStrictEqual(outcome.opened, []);
      assert.strictEqual((yield* readStored(outcome)).secret, CLAUDE_TOKEN);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect(
    'gives the browser opener our environment, less credentials and project PATH bins',
    () =>
      Effect.gen(function* () {
        const { ran } = yield* runAuth(CLAUDE_FLAGS, {
          typed: ['y', ''],
          env: {
            [CLAUDE_SECRET]: CLAUDE_TOKEN,
            PATH: '/repo/node_modules/.bin:/usr/bin:/bin',
          },
        });
        const scrubbedCredentials = [
          REPO_PRIVATE_KEY_SECRET_NAME,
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
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
        const openerRuns = ran.filter(({ line }) => line.startsWith(`${opener} `));
        assert.strictEqual(openerRuns.length, 1);
        for (const { cwd, env } of openerRuns) {
          assert.strictEqual(cwd, tmpdir());
          assert.strictEqual(env.PATH, '/usr/bin:/bin');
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
      // Claude, its subscription, yes, run `claude setup-token` (no manual paste), open the browser.
      const outcome = yield* runAuth([], {
        typed: ['', '', 'y', '', ''],
        env: { PATH: '/repo/node_modules/.bin:/usr/bin:/bin', OPENAI_API_KEY: 'api-key-secret' },
        claudeTranscript: transcript,
      });
      const scriptRun = outcome.ran.find(
        ({ line }) => line.startsWith('script ') && line.includes('claude'),
      );
      assert.isDefined(scriptRun);
      assert.strictEqual(scriptRun?.env.PATH, '/usr/bin:/bin');
      assert.isUndefined(scriptRun?.env.OPENAI_API_KEY);
      assert.isDefined(scriptRun?.cwd);
      assert.notStrictEqual(scriptRun?.cwd, '.');
      assert.include(outcome.output, 'Captured the token from `claude setup-token`.');
      assert.strictEqual((yield* readStored(outcome)).secret, CLAUDE_TOKEN);
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('falls back to a hidden paste prompt when Claude output has no parseable token', () =>
    Effect.gen(function* () {
      // Claude, its subscription, yes, run `claude setup-token`, paste manually, open the browser.
      const outcome = yield* runAuth([], {
        typed: ['', '', 'y', '', CLAUDE_TOKEN, ''],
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
          typed: ['', '', 'y', '', CLAUDE_TOKEN, ''],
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
          [
            '--agent',
            agent,
            '--mode',
            'api-key',
            '--repo',
            'lin/kernel',
            '--public-key',
            yield* deriveRepoPublicKey(REPO_PRIVATE_KEY),
            '--yes',
          ],
          { env: { [AGENT_PROVIDERS[agent].apiKeySecretName]: 'api-key-secret' } },
        );
        assert.deepStrictEqual(yield* readStored(outcome), {
          repoFullName: 'lin/kernel',
          agent,
          mode: 'api-key',
          secret: 'api-key-secret',
        });
        // The link is there to open elsewhere.
        assert.include(outcome.output, `Confirmation code:  ${USER_CODE}`);
        assert.deepStrictEqual(outcome.opened, []);
        // With both named, it needs no checkout.
        assert.isFalse(outcome.ran.some(({ line }) => line.startsWith('git ')));
        assertNothingLeaked(outcome);
      }),
    );
  }

  for (const { agent, homeVar, loginCommand, loginLine, envOf } of [
    {
      agent: 'codex',
      homeVar: 'CODEX_HOME',
      loginCommand: 'codex login',
      loginLine: () => 'codex login',
      envOf: (root: string) => ({ CODEX_HOME: `${root}/.codex` }),
    },
    {
      agent: 'grok',
      homeVar: 'GROK_HOME',
      loginCommand: 'grok login',
      loginLine: (root: string) => `grok login --leader-socket ${root}/.grok/leader.sock`,
      envOf: (root: string) => ({
        GROK_HOME: `${root}/.grok`,
        GROK_AUTH_PATH: `${root}/.grok/auth.json`,
      }),
    },
    {
      agent: 'agy',
      homeVar: 'GEMINI_HOME',
      loginCommand: 'agy acp --login',
      loginLine: (root: string) => `agy acp --login --gemini-dir=${root}/.gemini`,
      envOf: (root: string) => ({
        GEMINI_HOME: `${root}/.gemini`,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      }),
    },
  ] as const) {
    it.effect(`signs in to ${agent} in a home of its own, our HOME and login untouched`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // Yes, start the login, open the browser.
        const outcome = yield* runAuth(['--agent', agent, '--mode', 'subscription'], {
          typed: ['y', 'y', ''],
          env: { PATH: '/repo/node_modules/.bin:/usr/bin:/bin' },
        });
        const { shortName } = AGENT_PROVIDERS[agent];
        assert.include(
          outcome.output,
          `Sign in to ${shortName} in your browser for GitHub Actions. Your local login stays untouched.`,
        );
        assert.include(outcome.output, `Start \`${loginCommand}\` now?`);

        const login = outcome.ran.find(({ line }) => line.startsWith(loginCommand));
        const root = /^(.*)\/\.(?:codex|grok|gemini)$/.exec(login?.env[homeVar] ?? '')?.[1];
        assert.isDefined(root);
        // `HOME` stays the developer's while credentials and project `node_modules/.bin` are stripped.
        assert.notProperty(login?.env ?? {}, 'HOME');
        assert.strictEqual(login?.cwd, root);
        assert.strictEqual(login?.env.PATH, '/usr/bin:/bin');
        for (const name of CREDENTIAL_ENV_NAMES) {
          assert.property(login?.env ?? {}, name);
          assert.isUndefined(login?.env[name]);
        }
        for (const [key, value] of Object.entries(envOf(root ?? ''))) {
          assert.strictEqual(login?.env[key], value);
        }
        assert.strictEqual(login?.line, loginLine(root ?? ''));
        assert.isFalse(yield* fs.exists(root ?? ''));
        assert.deepStrictEqual(yield* readStored(outcome), {
          repoFullName: 'ada/engine',
          agent,
          mode: 'subscription',
          secret: FRESH_SESSION,
        });
        assertNothingLeaked(outcome);
      }).pipe(Effect.provide(testLayer())),
    );
  }

  it.effect(
    'starts no login that is declined, asks about none with --yes, and refuses without a TTY',
    () =>
      Effect.gen(function* () {
        const declined = yield* runAuth(CODEX_FLAGS, { typed: ['y', 'n'] });
        assert.strictEqual(declined.exit._tag, 'Success');
        assert.include(declined.output, 'Nothing was set.');
        assert.isFalse(declined.ran.some(({ line }) => line === 'codex login'));
        assert.deepStrictEqual(declined.requests, []);

        const scripted = yield* runAuth([...CODEX_FLAGS, '--yes'], { typed: [] });
        assert.notInclude(scripted.output, 'now?');
        assert.strictEqual((yield* readStored(scripted)).secret, FRESH_SESSION);
        assertNothingLeaked(scripted);

        const headless = yield* runAuth([...CODEX_FLAGS, '--yes'], {});
        assert.include(failureOf(headless), 'needs an interactive terminal');
        assert.include(failureOf(headless), '--mode api-key');
        assert.isFalse(headless.ran.some(({ line }) => line === 'codex login'));
        assert.deepStrictEqual(headless.requests, []);
      }),
  );

  it.effect('uploads nothing when a login fails, or leaves no file, as with a keychain', () =>
    Effect.gen(function* () {
      for (const [world, says] of [
        [{ typed: [], isLoginFileWritten: false }, 'finished without writing its login file'],
        [{ typed: [], failing: 'codex login' }, "didn't finish."],
      ] as const) {
        const outcome = yield* runAuth([...CODEX_FLAGS, '--yes'], world);
        assert.include(failureOf(outcome), says);
        assert.isTrue(outcome.ran.some(({ line }) => line === 'codex login'));
        assert.deepStrictEqual(outcome.requests, []);
      }
    }),
  );

  it.effect('on a dry run, shows the plan and gathers, uploads and changes nothing', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--dry-run'], {});
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Repository:  ada/engine');
      assert.include(outcome.output, 'Dry run: nothing was set.');
      assert.deepStrictEqual(outcome.requests, []);
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
    }),
  );

  it.effect('sets nothing without a terminal to confirm in, unless told --yes', () =>
    Effect.gen(function* () {
      const { exit, requests, output } = yield* runAuth(CLAUDE_FLAGS, {});
      assert.strictEqual(exit._tag, 'Success');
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
      assert.include(outcome.output, 'uploaded to http://localhost:8791,');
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
      says: 'Upload was rejected in the browser. Nothing was stored.',
    },
    {
      name: 'expires',
      statuses: ['pending', 'expired'],
      says: 'Approval link expired before it was approved. Nothing was stored. Run `npx codetinder auth` again.',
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
      says: "Couldn't upload the encrypted credential to https://codetinder.dev: Too many requests. Nothing was stored.",
    },
  ];
  for (const { name, says, ...world } of refusals) {
    it.effect(`stores nothing when it ${name}`, () =>
      Effect.gen(function* () {
        const outcome = yield* runAuth(FLAGS, { ...WORLD, ...world });
        assert.include(failureOf(outcome), says);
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
        typed: ['y', ''],
        failing: opener,
      });
      assert.strictEqual(exit._tag, 'Success');
      assert.notInclude(output, 'HTTP 403');
    }),
  );
});

describe('the repository codetinder auth is for', () => {
  const FORK = {
    remotes: {
      origin: 'git@github.com:ada/engine.git',
      upstream: 'https://github.com/lin/kernel.git',
      mirror: 'git@gitlab.com:ada/engine.git',
    },
    upstream: 'upstream/main',
    env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
  };

  it.effect('is asked for over several remotes, the tracked one first', () =>
    Effect.gen(function* () {
      // The remote selected, yes, open the browser.
      const outcome = yield* runAuth(CLAUDE_FLAGS, { ...FORK, typed: ['', 'y', ''] });
      assert.include(outcome.output, 'upstream (lin/kernel) (upstream)');
      assert.include(outcome.output, 'origin (ada/engine)');
      assert.notInclude(outcome.output, 'mirror');
      assert.strictEqual((yield* readStored(outcome)).repoFullName, 'lin/kernel');
    }),
  );

  it.effect('is the tracked one when it may not ask', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--yes'], FORK);
      assert.strictEqual((yield* readStored(outcome)).repoFullName, 'lin/kernel');
    }),
  );

  it.effect('has to be named when nothing can choose it', () =>
    Effect.gen(function* () {
      const flags = [...CLAUDE_FLAGS, '--yes'];
      const ambiguous = yield* runAuth(flags, { ...FORK, upstream: 'mirror/main' });
      assert.include(failureOf(ambiguous), 'several GitHub remotes');
      assert.include(failureOf(ambiguous), '--repo owner/repo');
      const none = yield* runAuth(flags, { remotes: { mirror: FORK.remotes.mirror } });
      assert.include(failureOf(none), 'No git remote here is on GitHub.');
      assert.include(failureOf(none), '--repo owner/repo');
      const malformed = yield* runAuth([...flags, '--repo', '../engine'], {});
      assert.include(failureOf(malformed), '--repo takes owner/repo');
    }),
  );
});

describe('the public key codetinder auth encrypts to', () => {
  const FLAGS = [...CLAUDE_FLAGS, '--yes'];
  const WORLD = { env: { [CLAUDE_SECRET]: CLAUDE_TOKEN } } satisfies World;

  it.effect("is the checkout's, for a repository it is a clone of, however it is spelled", () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...FLAGS, '--repo', 'ADA/Engine'], WORLD);
      assert.strictEqual((yield* readStored(outcome)).repoFullName, 'ADA/Engine');
    }),
  );

  it.effect("is never the checkout's for another repository, which has to be given its own", () =>
    Effect.gen(function* () {
      const flags = [...FLAGS, '--repo', 'lin/kernel'];
      const checkouts: readonly Readonly<Record<string, string>>[] = [
        { origin: 'git@github.com:ada/engine.git' },
        {},
      ];
      for (const remotes of checkouts) {
        const refused = yield* runAuth(flags, { ...WORLD, remotes });
        assert.include(
          failureOf(refused),
          "Current directory isn't a clone of lin/kernel. Run from its clone or pass --public-key <v1...>.",
        );
        assert.deepStrictEqual(refused.requests, []);
      }
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const given = yield* runAuth([...flags, '--public-key', publicKey], {
        ...WORLD,
        config: null,
      });
      assert.strictEqual((yield* readStored(given)).repoFullName, 'lin/kernel');
    }),
  );

  it.effect(
    "reads the remote's default branch, ignoring a tampered working tree or fork remote",
    () =>
      Effect.gen(function* () {
        const attacker = yield* generateRepoKeyPair();
        const repoPublicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
        const fromPrTree = yield* runAuth(FLAGS, {
          ...WORLD,
          workingTreeConfig: configWith({ publicKey: attacker.publicKey }),
        });
        assert.strictEqual((yield* readStored(fromPrTree)).secret, CLAUDE_TOKEN);
        assert.include(fromPrTree.output, `Public key:  ${repoPublicKey} (origin/main)`);

        const fromFork = yield* runAuth([...FLAGS, '--repo', 'lin/kernel'], {
          ...WORLD,
          remotes: {
            origin: 'git@github.com:ada/engine.git',
            upstream: 'https://github.com/lin/kernel.git',
          },
          remoteConfigs: {
            origin: configWith({ publicKey: attacker.publicKey }),
            upstream: configWith({ publicKey: repoPublicKey }),
          },
          workingTreeConfig: configWith({ publicKey: attacker.publicKey }),
        });
        assert.strictEqual((yield* readStored(fromFork)).secret, CLAUDE_TOKEN);
        assert.include(fromFork.output, `Public key:  ${repoPublicKey} (upstream/main)`);
      }),
  );

  it.effect('tells the developer to fetch when no remote default branch is tracked locally', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(FLAGS, { ...WORLD, hasRemoteRef: false });
      assert.include(failureOf(outcome), 'git fetch origin');
      assert.deepStrictEqual(outcome.requests, []);
    }),
  );

  for (const [name, overrides, says] of [
    [
      'no configuration',
      { config: null },
      'Run `npx codetinder setup` first, or merge its pull request',
    ],
    [
      'a malformed configuration',
      { config: '{' },
      `${PROJECT_CONFIG_PATH} on origin/main isn't valid.`,
    ],
    ['a symlink configuration', { remoteConfigMode: '120000' as const }, "isn't valid."],
    ['a malformed public key', { config: configWith({ publicKey: 'v1.short' }) }, "isn't valid."],
    ['no public key', { config: configWith({}) }, 'Run `npx codetinder setup --rotate-key`'],
  ] as const) {
    it.effect(`has to be there: says what to do about ${name}`, () =>
      Effect.gen(function* () {
        const outcome = yield* runAuth(FLAGS, { ...WORLD, ...overrides });
        assert.include(failureOf(outcome), says);
        assert.deepStrictEqual(outcome.requests, []);
      }),
    );
  }

  it.effect('has to be well-formed when it is given', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...FLAGS, '--public-key', 'v1.short'], WORLD);
      assert.include(failureOf(outcome), '--public-key takes the publicKey of');
      assert.deepStrictEqual(outcome.requests, []);
    }),
  );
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
