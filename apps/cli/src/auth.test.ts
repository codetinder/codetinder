import { assert, describe, it } from '@effect/vitest';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Command from 'effect/cli/Command';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import type * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Queue from 'effect/Queue';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as Terminal from 'effect/Terminal';
import { CliLayer, cli } from './app';
import { extractClaudeToken, parseRemoteUrl, parseRepo } from './auth';
import { consoleText, testLayer } from './test-support';

const CLAUDE_TOKEN =
  'sk-ant-oat01-secret-token-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PAT = 'github_pat_secret';
const LOCAL_SESSION = '{"refresh_token":"local-secret"}';
const FRESH_SESSION = '{"refresh_token":"fresh-secret"}';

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
  /** Raw PTY transcript text written when `script` runs `claude setup-token`. */
  readonly claudeTranscript?: string;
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
    claudeTranscript,
  }: World,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-home-' });
    yield* fs.makeDirectory(path.join(home, '.codex'));
    yield* fs.writeFileString(path.join(home, '.codex/auth.json'), LOCAL_SESSION);

    const ran: Ran[] = [];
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
        const stdout = line.includes('remote get-url') ? `${remote}\n` : '';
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
    return { exit, ran, ghLines, output, home };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

type Outcome = Effect.Success<ReturnType<typeof runAuth>>;

/** No secret in anything printed, in any command's arguments, or in what `gh` inherits. */
const assertNothingLeaked = ({ output, ran }: Outcome) => {
  for (const secret of [CLAUDE_TOKEN, PAT, 'local-secret', 'fresh-secret']) {
    assert.notInclude(output, secret);
    for (const { line, env } of ran) {
      assert.notInclude(line, secret);
      assert.notInclude(JSON.stringify(env), secret);
    }
  }
};

const CLAUDE_FLAGS = ['--agent', 'claude', '--mode', 'subscription'];
const CODEX_FLAGS = ['--agent', 'codex', '--mode', 'subscription'];

describe('codetinder auth', () => {
  it.effect('shows every name and command first, and runs none of them when declined', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['n'],
        env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      });
      const { output, ghLines, exit } = outcome;
      assert.strictEqual(exit._tag, 'Success');
      assert.include(output, 'ada/engine');
      assert.include(output, 'gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo ada/engine');
      assert.include(output, 'gh variable set CODETINDER_AGENT --body claude --repo ada/engine');
      assert.include(output, '(y/N)');
      assert.deepStrictEqual(ghLines, []);
      // Declined, it says how to do it by hand.
      assert.include(output, 'https://github.com/ada/engine/settings/secrets/actions');
      assert.include(output, 'https://github.com/ada/engine/settings/variables/actions');
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('treats Enter alone as no', () =>
    Effect.gen(function* () {
      const { ghLines } = yield* runAuth(CLAUDE_FLAGS, { typed: [''] });
      assert.deepStrictEqual(ghLines, []);
    }),
  );

  it.effect('pipes the secret to gh over stdin once confirmed, and needs no GitHub token', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(CLAUDE_FLAGS, {
        typed: ['y'],
        env: { CLAUDE_CODE_OAUTH_TOKEN: `${CLAUDE_TOKEN}\n` },
      });
      assert.deepStrictEqual(outcome.ghLines, [
        'gh auth status --hostname github.com',
        'gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo ada/engine',
        'gh variable set CODETINDER_AGENT --body claude --repo ada/engine',
      ]);
      const [secret] = outcome.ran.filter(({ line }) => line.startsWith('gh secret set'));
      assert.strictEqual(secret?.stdin, CLAUDE_TOKEN);
      // gh inherits our environment, less every credential a value may have come from.
      assert.property(secret?.env, 'CLAUDE_CODE_OAUTH_TOKEN');
      assert.isUndefined(secret?.env.CLAUDE_CODE_OAUTH_TOKEN);
      assert.notInclude(outcome.output, 'CODETINDER_SECRETS_PAT');
      assertNothingLeaked(outcome);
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
      assert.include(outcome.output, 'Captured CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`.');
      const [secret] = outcome.ran.filter(({ line }) => line.startsWith('gh secret set'));
      assert.strictEqual(secret?.stdin, CLAUDE_TOKEN);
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
      const [secret] = outcome.ran.filter(({ line }) => line.startsWith('gh secret set'));
      assert.strictEqual(secret?.stdin, CLAUDE_TOKEN);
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
        const [secret] = outcome.ran.filter(({ line }) => line.startsWith('gh secret set'));
        assert.strictEqual(secret?.stdin, CLAUDE_TOKEN);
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
    }),
  );

  it.effect('sets an API key alone for any agent', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth(
        ['--agent', 'grok', '--mode', 'api-key', '--repo', 'lin/kernel', '--yes'],
        { env: { XAI_API_KEY: 'xai-key' } },
      );
      assert.deepStrictEqual(outcome.ghLines.slice(1), [
        'gh secret set XAI_API_KEY --repo lin/kernel',
        'gh variable set CODETINDER_AGENT --body grok --repo lin/kernel',
      ]);
      assert.notInclude(outcome.output, 'xai-key');
      assert.include(outcome.output, 'already has the secret GROK_AUTH_JSON, delete it');
    }),
  );

  it.effect("signs in afresh for a rotating login, leaving this computer's alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Yes, a fresh login, the GitHub token.
      const outcome = yield* runAuth(CODEX_FLAGS, { typed: ['y', '', PAT] });
      const { output, ran, home } = outcome;
      assert.include(output, 'GitHub Actions and your computer need a login each');
      assert.include(output, 'Secrets: Read and write');

      const [login] = ran.filter(({ line }) => line === 'codex login');
      const loginHome = login?.env.HOME ?? home;
      assert.notStrictEqual(loginHome, home);
      assert.strictEqual(login?.env.CODEX_HOME, `${loginHome}/.codex`);
      assert.isFalse(yield* fs.exists(loginHome));

      const secrets = ran.filter(({ line }) => line.startsWith('gh secret set'));
      assert.deepStrictEqual(
        secrets.map(({ line, stdin }) => [line, stdin]),
        [
          ['gh secret set CODETINDER_SECRETS_PAT --repo ada/engine', PAT],
          ['gh secret set CODEX_AUTH_JSON --repo ada/engine', FRESH_SESSION],
        ],
      );
      assertNothingLeaked(outcome);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect('sets up an Antigravity subscription with forced file-based token storage', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const outcome = yield* runAuth(['--agent', 'agy', '--mode', 'subscription'], {
        typed: ['y', '', PAT],
      });
      const { ran, home } = outcome;
      const [login] = ran.filter(({ line }) => line === 'agy acp --login');
      const loginHome = login?.env.HOME ?? home;
      assert.notStrictEqual(loginHome, home);
      assert.strictEqual(login?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.strictEqual(login?.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.isFalse(yield* fs.exists(loginHome));

      const secrets = ran.filter(({ line }) => line.startsWith('gh secret set'));
      assert.deepStrictEqual(
        secrets.map(({ line, stdin }) => [line, stdin]),
        [
          ['gh secret set CODETINDER_SECRETS_PAT --repo ada/engine', PAT],
          ['gh secret set AGY_AUTH_JSON --repo ada/engine', FRESH_SESSION],
        ],
      );
      assertNothingLeaked(outcome);
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect("hands over this computer's login only with a new one here straight after", () =>
    Effect.gen(function* () {
      // Yes, the existing login, the GitHub token, then run the login again.
      const outcome = yield* runAuth(CODEX_FLAGS, { typed: ['y', 'down', '', PAT, 'y'] });
      const { output, ran } = outcome;
      assert.include(output, "That login is GitHub Actions' now. Sign in again on this computer");
      const lines = ran.map(({ line }) => line);
      const upload = lines.indexOf('gh secret set CODEX_AUTH_JSON --repo ada/engine');
      const login = lines.indexOf('codex login');
      assert.isAbove(upload, -1);
      assert.isAbove(login, upload);
      assert.strictEqual(ran[upload]?.stdin, LOCAL_SESSION);
      // The new login is this computer's own.
      assert.deepStrictEqual(ran[login]?.env, {});
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('says the login must be renewed here, when run without a terminal', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--session', 'existing', '--yes'], {
        env: { CODETINDER_SECRETS_PAT: PAT },
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.include(outcome.output, 'Sign in again on this computer');
      assert.isFalse(outcome.ran.some(({ line }) => line === 'codex login'));
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('uploads nothing when a fresh login leaves no file, as with a keychain', () =>
    Effect.gen(function* () {
      const { exit, ran } = yield* runAuth([...CODEX_FLAGS, '--session', 'fresh', '--yes'], {
        env: { CODETINDER_SECRETS_PAT: PAT },
        isLoginFileWritten: false,
      });
      assert.strictEqual(exit._tag, 'Failure');
      assert.isFalse(ran.some(({ line }) => line.includes('CODEX_AUTH_JSON')));
      assert.isFalse(ran.some(({ line }) => line.startsWith('gh variable')));
    }),
  );

  it.effect('explains the manual way on a dry run, without a secret or gh', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CODEX_FLAGS, '--dry-run'], {});
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.deepStrictEqual(outcome.ghLines, []);
      assert.include(outcome.output, 'CODEX_AUTH_JSON: the text of ~/.codex/auth.json');
      assert.include(outcome.output, 'CODETINDER_SECRETS_PAT: a fine-grained token');
    }),
  );

  it.effect('explains the manual way when gh is missing or signed out, asking for no secret', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--yes'], {
        isGhReady: false,
        env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      });
      assert.strictEqual(outcome.exit._tag, 'Success');
      assert.deepStrictEqual(outcome.ghLines, ['gh auth status --hostname github.com']);
      assert.include(outcome.output, 'gh auth login');
      assert.include(outcome.output, '/settings/secrets/actions');
      assertNothingLeaked(outcome);
    }),
  );

  it.effect('sets nothing without a terminal to confirm in, unless told --yes', () =>
    Effect.gen(function* () {
      const { exit, ghLines, output } = yield* runAuth(CLAUDE_FLAGS, {});
      assert.strictEqual(exit._tag, 'Success');
      assert.deepStrictEqual(ghLines, []);
      assert.include(output, 'pass --yes');
    }),
  );

  it.effect('fails with what gh said when a secret is refused, and sets no variable', () =>
    Effect.gen(function* () {
      const outcome = yield* runAuth([...CLAUDE_FLAGS, '--yes'], {
        failing: 'gh secret set',
        env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      });
      assert.strictEqual(outcome.exit._tag, 'Failure');
      assert.include(JSON.stringify(outcome.exit), 'HTTP 403: not allowed');
      assert.isFalse(outcome.ghLines.some(line => line.startsWith('gh variable')));
      assertNothingLeaked(outcome);
    }),
  );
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
