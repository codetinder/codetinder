import { tmpdir } from 'node:os';
import { CREDENTIAL_ENV_NAMES, deriveRepoPublicKey } from '@codetinder/cli-core';
import {
  consoleText,
  endedProcess,
  REPO_PRIVATE_KEY,
  testLayer,
  typingTerminal,
  withEnv,
} from '@codetinder/cli-core/testing';
import {
  AGENT_NAMES,
  AGENT_PROVIDERS,
  type AgentName,
  REPO_PRIVATE_KEY_SECRET_NAME,
  WIZARD_COMMAND,
} from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as DateTime from 'effect/DateTime';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import type * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as TestClock from 'effect/testing/TestClock';
import {
  ApprovalPollInterval,
  ApprovalPollTimeout,
  CliAuthBrowserOpener,
  CliAuthClient,
} from './approval';
import { connectAgent, extractClaudeToken } from './auth';
import {
  APPROVE_URL,
  CREATE_ROUTE,
  fakeCodeTinder,
  openedPages,
  POLL_TOKEN,
  type Ran,
  readStored,
  recordCommand,
  STATUS_ROUTE,
  USER_CODE,
} from './test-support';
import { VENDOR_LOGINS } from './vendor-cli';

const CLAUDE_TOKEN =
  'sk-ant-oat01-secret-token-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const FRESH_SESSION = '{"refresh_token":"fresh-secret"}';
const CLAUDE_SECRET = 'CODETINDER_CLAUDE_CODE_OAUTH_TOKEN';

type World = Parameters<typeof fakeCodeTinder>[0] & {
  /** What is typed at the prompts in turn, then Ctrl+C (see `typingTerminal`). */
  readonly typed: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Whether `PATH` starts with a project's `node_modules/.bin`, as under `npx`. */
  readonly isPathDirty?: boolean;
  /** The agent CLIs on `PATH`: all of them unless said. */
  readonly installedClis?: readonly AgentName[];
  /** The agent CLIs only in `~/.local/bin`, where vendor installers put them. */
  readonly vendorInstalledClis?: readonly AgentName[];
  /** The start of a command that fails. */
  readonly failing?: string;
  /** Whether a vendor's login writes its file, as one that uses the keychain doesn't. */
  readonly isLoginFileWritten?: boolean;
  /** Whether an installer leaves the program it installs. */
  readonly isInstallerWritingBinary?: boolean;
  /** Raw PTY transcript text written when `script` runs `claude setup-token`. */
  readonly claudeTranscript?: string;
  readonly pollTimeout?: Duration.Duration;
};

/**
 * Connects an agent to `ada/engine` with no real process: each command is only recorded. `HOME` and
 * `PATH` are directories of the test's own, so no CLI installed on this machine is ever found.
 */
const connect = Effect.fn(function* ({
  typed,
  env = {},
  isPathDirty = false,
  installedClis = AGENT_NAMES,
  vendorInstalledClis = [],
  failing,
  isLoginFileWritten = true,
  isInstallerWritingBinary = true,
  claudeTranscript,
  pollTimeout,
  ...answers
}: World) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ran: Ran[] = [];
  /** An executable that does nothing, where a CLI would be. */
  const writeProgram = (directory: string, name: string) =>
    fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.andThen(
          fs.writeFileString(path.join(directory, name), '#!/bin/sh\n', { mode: 0o755 }),
        ),
      );
  const machine = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-machine-' });
  const home = path.join(machine, 'home');
  const bin = path.join(machine, 'bin');
  const vendorBin = path.join(home, '.local', 'bin');
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* Effect.forEach(installedClis, agent => writeProgram(bin, VENDOR_LOGINS[agent].command));
  yield* Effect.forEach(vendorInstalledClis, agent =>
    writeProgram(vendorBin, VENDOR_LOGINS[agent].command),
  );

  /** The file a vendor's login leaves, where the isolation given to it says. */
  const loginFileOf = Effect.fn(function* ({ line, env: childEnv }: Ran) {
    // A temporary copy runs through `npx`, as the same login.
    const login = line.replace(/^npx .*? -- /, '');
    if (login === 'codex login') {
      const codexHome = childEnv.CODEX_HOME ?? '/nowhere';
      const settings = yield* fs
        .readFileString(path.join(codexHome, 'config.toml'))
        .pipe(Effect.orElseSucceed(() => ''));
      // It would go to the keychain otherwise.
      return settings.includes('cli_auth_credentials_store = "file"')
        ? path.join(codexHome, 'auth.json')
        : undefined;
    }
    if (login.startsWith('grok login')) return childEnv.GROK_AUTH_PATH;
    // As the real one does: wherever GEMINI_HOME is, it writes to the flag's directory.
    const geminiDir = /(?:^|\/)agy acp --login --gemini-dir=(.+)$/.exec(login)?.[1];
    return geminiDir && path.join(geminiDir, 'antigravity-cli/antigravity-oauth-token');
  });
  /** What an installer leaves, as the real ones do. */
  const installedBy = ({ command, args }: ChildProcess.StandardCommand) => {
    const plainArgs = args.map(String);
    if (command === 'bash' && plainArgs.join(' ').includes('https://claude.ai/install.sh')) {
      return { directory: vendorBin, name: 'claude' };
    }
    const [, flag, directory] = plainArgs;
    if (command === 'bash' && flag === '--dir' && directory !== undefined) {
      return { directory, name: 'agy' };
    }
    return undefined;
  };
  const spawn = Effect.fn(function* (command: ChildProcess.Command) {
    if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
    const recorded = yield* recordCommand(command);
    ran.push(recorded);
    const isFailing = failing !== undefined && recorded.line.startsWith(failing);
    if (command.command === 'script' && claudeTranscript !== undefined) {
      const transcript = process.platform === 'linux' ? command.args.at(-1) : command.args[1];
      yield* fs.writeFileString(String(transcript ?? ''), claudeTranscript).pipe(Effect.orDie);
    }
    const installed = installedBy(command);
    if (installed !== undefined && isInstallerWritingBinary && !isFailing) {
      yield* writeProgram(installed.directory, installed.name).pipe(Effect.orDie);
    }
    if (command.command === 'npx' && recorded.cwd !== undefined) {
      // Stop npm from walking up into a shared parent dir (like /tmp/node_modules).
      assert.strictEqual(
        yield* fs.readFileString(path.join(recorded.cwd, 'package.json')).pipe(Effect.orDie),
        '{}\n',
      );
    }
    const loginFile = yield* loginFileOf(recorded);
    if (loginFile !== undefined && isLoginFileWritten) {
      yield* fs
        .makeDirectory(path.dirname(loginFile), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(loginFile, FRESH_SESSION)), Effect.orDie);
    }
    return endedProcess(isFailing ? { exitCode: 1, stderr: 'HTTP 403: not allowed\n' } : {});
  });

  const { layer: terminalLayer, screen } = yield* typingTerminal(typed);
  const { requests, layer: codeTinderLayer } = fakeCodeTinder(answers);
  const exit = yield* connectAgent({
    repo: 'ada/engine',
    publicKey: yield* deriveRepoPublicKey(REPO_PRIVATE_KEY),
    publicKeySource: 'origin/main',
  }).pipe(
    Effect.provide(
      Layer.mergeAll(CliAuthClient.layer, CliAuthBrowserOpener.layer).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            codeTinderLayer,
            Layer.succeed(ApprovalPollInterval, Duration.zero),
            ...(pollTimeout === undefined ? [] : [Layer.succeed(ApprovalPollTimeout, pollTimeout)]),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
            terminalLayer,
            withEnv({
              PATH: isPathDirty ? `/repo/node_modules/.bin:${bin}` : bin,
              HOME: home,
              ...env,
            }),
          ),
        ),
      ),
    ),
    Effect.exit,
  );
  const output = `${yield* consoleText}\n${screen.join('')}`;
  assertNothingLeaked({ exit, output, ran, requests });
  return {
    exit,
    failure: JSON.stringify(exit),
    ran,
    requests,
    opened: openedPages(ran),
    output,
    home,
    /** `PATH` as a vendor's tool gets it: ours, with no project's bins, then vendor install dirs. */
    toolPath: `${bin}:${vendorBin}:${path.join(home, '.grok', 'bin')}`,
    bin,
  };
}, Effect.provide(testLayer()));

/** No credential in anything printed or sent, in any command's arguments, or in what it inherits. */
const assertNothingLeaked = ({
  exit,
  output,
  ran,
  requests,
}: {
  readonly exit: unknown;
  readonly output: string;
  readonly ran: readonly Ran[];
  readonly requests: readonly unknown[];
}) => {
  for (const secret of [CLAUDE_TOKEN, 'fresh-secret', 'api-key-secret', REPO_PRIVATE_KEY]) {
    for (const seen of [output, JSON.stringify([exit, requests, ran])]) {
      assert.notInclude(seen, secret);
    }
  }
  assert.notInclude(output, POLL_TOKEN);
  assert.notInclude(output, '—');
  // Neither GitHub nor the checkout has a part in it.
  assert.isFalse(ran.some(({ line }) => /^(?:gh|git) /.test(line)));
};

/** Picks an agent and how it signs in. */
const pick = (agent: AgentName, mode: 'subscription' | 'api-key') => [
  ...AGENT_NAMES.slice(0, AGENT_NAMES.indexOf(agent)).map(() => 'down'),
  '',
  ...(mode === 'api-key' ? ['down', ''] : ['']),
];

const CLAUDE = pick('claude', 'subscription');
const CODEX = pick('codex', 'subscription');
/** Yes, then "Open in browser". */
const YES_AND_OPEN = ['y', ''];

describe('connecting an agent', () => {
  it.effect('shows the whole plan first, defaults to yes, and does none of it when declined', () =>
    Effect.gen(function* () {
      const publicKey = yield* deriveRepoPublicKey(REPO_PRIVATE_KEY);
      const declined = yield* connect({
        typed: [...CLAUDE, 'n'],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.deepStrictEqual(declined.exit, Exit.succeed(false));
      for (const text of [
        'Repository:  ada/engine',
        `Agent:       ${AGENT_PROVIDERS.claude.label}, by subscription`,
        `Public key:  ${publicKey} (origin/main)`,
        "encrypted on this computer with the repository's public key",
        'Only the ciphertext is uploaded to https://codetinder.dev',
        `${REPO_PRIVATE_KEY_SECRET_NAME} in GitHub Secrets stays unchanged.`,
        '(Y/n)',
        'Nothing was set.',
      ]) {
        assert.include(declined.output, text);
      }
      assert.deepStrictEqual(declined.requests, []);
      assert.deepStrictEqual(declined.ran, []);

      // Enter accepts the default confirmation and proceeds to approval.
      const accepted = yield* connect({
        typed: [...CLAUDE, '', ''],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.deepStrictEqual(accepted.exit, Exit.succeed(true));
      assert.include(accepted.output, '(Y/n)');
      assert.strictEqual(accepted.requests.length, 2);
      assert.deepStrictEqual(accepted.opened, [APPROVE_URL]);
    }),
  );

  it.effect('uploads what only the private key opens, approved in the browser', () =>
    Effect.gen(function* () {
      const { exit, output, opened, requests } = yield* connect({
        typed: [...CLAUDE, ...YES_AND_OPEN],
        env: { [CLAUDE_SECRET]: `${CLAUDE_TOKEN}\n` },
      });
      assert.deepStrictEqual(exit, Exit.succeed(true));
      assert.deepStrictEqual(yield* readStored(requests, REPO_PRIVATE_KEY), {
        repoFullName: 'ada/engine',
        agent: 'claude',
        mode: 'subscription',
        secret: CLAUDE_TOKEN,
      });
      assert.deepStrictEqual(
        requests.map(({ route, authorization }) => [route, authorization]),
        [
          [CREATE_ROUTE, null],
          [STATUS_ROUTE, `Bearer ${POLL_TOKEN}`],
        ],
      );
      assert.include(output, `Using ${CLAUDE_SECRET} from your environment.`);
      assert.include(output, `Confirmation code:  ${USER_CODE}`);
      assert.include(output, `Approve in browser: ${APPROVE_URL}`);
      assert.include(output, '(Expires in 10 minutes. Confirm the code matches');
      assert.include(output, 'Waiting for approval...');
      assert.include(
        output,
        "Approved: encrypted Claude credential saved for ada/engine. Merge your setup PR if it's still open, then open a pull request or comment `@codetinder round`.",
      );
      assert.deepStrictEqual(opened, [APPROVE_URL]);
    }),
  );

  it.effect('opens no browser for someone who has approved already, or before they choose', () =>
    Effect.gen(function* () {
      const env = { [CLAUDE_SECRET]: CLAUDE_TOKEN };
      const approved = yield* connect({
        typed: [...CLAUDE, 'y', 'down', ''],
        env,
        statuses: ['pending', 'approved'],
      });
      assert.strictEqual(approved.exit._tag, 'Success');
      assert.include(approved.output, "I've already approved it");
      assert.include(approved.output, 'Approved: ');
      assert.deepStrictEqual(approved.opened, []);

      const stopped = yield* connect({ typed: [...CLAUDE, 'y'], env });
      assert.include(stopped.output, `Confirmation code:  ${USER_CODE}`);
      assert.include(stopped.failure, 'QuitError');
      assert.deepStrictEqual(stopped.opened, []);
      assert.deepStrictEqual(
        stopped.requests.map(({ route }) => route),
        [CREATE_ROUTE],
      );
    }),
  );

  it.effect('opens the browser from a neutral directory, without credentials or project bins', () =>
    Effect.gen(function* () {
      const { ran, bin } = yield* connect({
        typed: [...CLAUDE, ...YES_AND_OPEN],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
        isPathDirty: true,
      });
      const [opener, ...others] = ran;
      assert.deepStrictEqual(others, []);
      assert.strictEqual(opener?.cwd, tmpdir());
      assert.strictEqual(opener?.env.PATH, bin);
      for (const name of [...CREDENTIAL_ENV_NAMES, 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
        assert.property(opener?.env, name);
        assert.isUndefined(opener?.env[name]);
      }
    }),
  );

  it.effect('captures a wrapped Claude token automatically', () =>
    Effect.gen(function* () {
      const half = Math.floor(CLAUDE_TOKEN.length / 2);
      const { output, ran, requests, toolPath } = yield* connect({
        // Yes, run `claude setup-token`, open the browser: nothing is pasted.
        typed: [...CLAUDE, 'y', '', ''],
        env: { OPENAI_API_KEY: 'api-key-secret' },
        isPathDirty: true,
        claudeTranscript: [
          '✓ Long-lived authentication token created',
          '',
          'Your OAuth token (valid for 1 year):',
          '',
          `\u001b[33m${CLAUDE_TOKEN.slice(0, half)}\r\r`,
          `${CLAUDE_TOKEN.slice(half)}\u001b[39m\r`,
          '',
          'Store this token securely.',
        ].join('\n'),
      });
      const script = ran.find(({ line }) => line.startsWith('script '));
      assert.include(script?.line, 'claude setup-token');
      assert.strictEqual(script?.env.PATH, toolPath);
      assert.property(script?.env, 'OPENAI_API_KEY');
      assert.isUndefined(script?.env.OPENAI_API_KEY);
      assert.include(script?.cwd, 'codetinder-claude-');
      assert.include(output, 'Captured the token from `claude setup-token`.');
      assert.strictEqual((yield* readStored(requests, REPO_PRIVATE_KEY)).secret, CLAUDE_TOKEN);
    }),
  );

  it.effect('takes a Claude token that is there already, hidden as it is pasted', () =>
    Effect.gen(function* () {
      const { ran, requests } = yield* connect({
        typed: [...CLAUDE, 'y', 'down', '', CLAUDE_TOKEN, ''],
      });
      assert.isFalse(ran.some(({ line }) => line.includes('claude')));
      assert.strictEqual((yield* readStored(requests, REPO_PRIVATE_KEY)).secret, CLAUDE_TOKEN);
    }),
  );

  for (const [name, world, isRunPlainly] of [
    ['has no parseable token', { claudeTranscript: 'Done! Check your browser.\n' }, false],
    ["can't be recorded, by running it plainly", { failing: 'script' }, true],
  ] as const) {
    it.effect(`asks for the Claude token when \`claude setup-token\` ${name}`, () =>
      Effect.gen(function* () {
        const { output, ran, requests } = yield* connect({
          typed: [...CLAUDE, 'y', '', CLAUDE_TOKEN, ''],
          ...world,
        });
        assert.include(output, "Couldn't read the token automatically");
        assert.strictEqual(
          ran.some(({ line }) => line === 'claude setup-token'),
          isRunPlainly,
        );
        assert.strictEqual((yield* readStored(requests, REPO_PRIVATE_KEY)).secret, CLAUDE_TOKEN);
      }),
    );
  }

  it.effect('does not run `claude setup-token` again when it was aborted', () =>
    Effect.gen(function* () {
      const { failure, ran, requests } = yield* connect({
        typed: [...CLAUDE, 'y', ''],
        failing: 'script',
        claudeTranscript: 'Opening browser to sign in...\n',
      });
      assert.include(failure, "didn't finish.");
      assert.isFalse(ran.some(({ line }) => line === 'claude setup-token'));
      assert.deepStrictEqual(requests, []);
    }),
  );

  for (const agent of AGENT_NAMES) {
    it.effect(`stores an API key for ${agent}, pasted or from the environment`, () =>
      Effect.gen(function* () {
        const typed = [...pick(agent, 'api-key'), 'y'];
        for (const world of [
          { typed: [...typed, 'api-key-secret', ''] },
          {
            typed: [...typed, ''],
            env: { [AGENT_PROVIDERS[agent].apiKeySecretName]: 'api-key-secret' },
          },
        ]) {
          const { requests } = yield* connect(world);
          assert.deepStrictEqual(yield* readStored(requests, REPO_PRIVATE_KEY), {
            repoFullName: 'ada/engine',
            agent,
            mode: 'api-key',
            secret: 'api-key-secret',
          });
        }
      }),
    );
  }

  for (const { agent, loginCommand, loginLine, envOf } of [
    {
      agent: 'codex',
      loginCommand: 'codex login',
      loginLine: () => 'codex login',
      envOf: (root: string) => ({ CODEX_HOME: `${root}/.codex` }),
    },
    {
      agent: 'grok',
      loginCommand: 'grok login',
      loginLine: (root: string) => `grok login --leader-socket ${root}/.grok/leader.sock`,
      envOf: (root: string) => ({
        GROK_HOME: `${root}/.grok`,
        GROK_AUTH_PATH: `${root}/.grok/auth.json`,
      }),
    },
    {
      agent: 'agy',
      loginCommand: 'agy acp --login',
      loginLine: (root: string) => `agy acp --login --gemini-dir=${root}/.gemini`,
      envOf: (root: string) => ({
        GEMINI_HOME: `${root}/.gemini`,
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      }),
    },
  ] as const) {
    it.effect(`signs in to ${agent} in a home of its own, our HOME untouched`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // Yes, start the login, open the browser.
        const { output, ran, requests, toolPath } = yield* connect({
          typed: [...pick(agent, 'subscription'), 'y', 'y', ''],
          isPathDirty: true,
        });
        const { shortName } = AGENT_PROVIDERS[agent];
        assert.include(
          output,
          `Sign in to ${shortName} in your browser for GitHub Actions. Your local login stays untouched.`,
        );
        assert.include(output, `Start \`${loginCommand}\` now?`);

        const login = ran.find(({ line }) => line.startsWith(loginCommand));
        const root = login?.cwd ?? '';
        assert.include(root, 'codetinder-login-');
        assert.strictEqual(login?.line, loginLine(root));
        assert.include(login?.env, envOf(root));
        // `HOME` stays the developer's, for the browser the login opens.
        assert.notProperty(login?.env, 'HOME');
        assert.strictEqual(login?.env.PATH, toolPath);
        for (const name of CREDENTIAL_ENV_NAMES) {
          assert.property(login?.env, name);
          assert.isUndefined(login?.env[name]);
        }
        assert.isFalse(yield* fs.exists(root));
        assert.deepStrictEqual(yield* readStored(requests, REPO_PRIVATE_KEY), {
          repoFullName: 'ada/engine',
          agent,
          mode: 'subscription',
          secret: FRESH_SESSION,
        });
      }).pipe(Effect.provide(testLayer())),
    );
  }

  it.effect('uploads nothing when a login fails, or leaves no file, as with a keychain', () =>
    Effect.gen(function* () {
      for (const [world, says] of [
        [{ isLoginFileWritten: false }, 'finished without writing its login file'],
        [{ failing: 'codex login' }, "didn't finish."],
      ] as const) {
        const { failure, ran, requests } = yield* connect({
          typed: [...CODEX, 'y', 'y'],
          ...world,
        });
        assert.include(failure, says);
        assert.isTrue(ran.some(({ line }) => line === 'codex login'));
        assert.deepStrictEqual(requests, []);
      }
    }),
  );

  it.effect('uploads to CODETINDER_URL, and names it throughout', () =>
    Effect.gen(function* () {
      const { output, requests } = yield* connect({
        typed: [...CLAUDE, ...YES_AND_OPEN],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN, CODETINDER_URL: 'http://localhost:8791/' },
      });
      assert.deepStrictEqual(
        [...new Set(requests.map(({ origin }) => origin))],
        ['http://localhost:8791'],
      );
      assert.include(output, 'uploaded to http://localhost:8791,');
      assert.notInclude(output, 'https://codetinder.dev');

      const malformed = yield* connect({ typed: [], env: { CODETINDER_URL: 'not a url' } });
      assert.include(malformed.failure, 'CODETINDER_URL is not a URL.');
    }),
  );
});

describe('an agent CLI that is not on this computer', () => {
  const CLAUDE_TRANSCRIPT = `Your OAuth token (valid for 1 year):\n\n${CLAUDE_TOKEN}\n\nStore this token securely.\n`;
  /** What ran besides opening the browser to approve. */
  const ranBeforeApproval = (ran: readonly Ran[]) =>
    ran.filter(({ line }) => !/^(?:open|xdg-open|rundll32) /.test(line));
  const assertScrubbed = (env: Readonly<Record<string, string | undefined>> | undefined) => {
    for (const name of CREDENTIAL_ENV_NAMES) {
      assert.property(env, name);
      assert.isUndefined(env?.[name]);
    }
  };

  it.effect('is found in ~/.local/bin when PATH lacks it, and its login gets that PATH', () =>
    Effect.gen(function* () {
      const claude = yield* connect({
        typed: [...CLAUDE, 'y', '', ''],
        installedClis: [],
        vendorInstalledClis: ['claude'],
        claudeTranscript: CLAUDE_TRANSCRIPT,
      });
      assert.notInclude(claude.output, "isn't installed");
      const script = claude.ran.find(({ line }) => line.startsWith('script '));
      assert.strictEqual(script?.env.PATH, claude.toolPath);
      assert.strictEqual(
        (yield* readStored(claude.requests, REPO_PRIVATE_KEY)).secret,
        CLAUDE_TOKEN,
      );

      const codex = yield* connect({
        typed: [...CODEX, 'y', 'y', ''],
        installedClis: [],
        vendorInstalledClis: ['codex'],
      });
      assert.notInclude(codex.output, "isn't installed");
      const login = codex.ran.find(({ line }) => line === 'codex login');
      assert.strictEqual(login?.env.PATH, codex.toolPath);
      assert.strictEqual(
        (yield* readStored(codex.requests, REPO_PRIVATE_KEY)).secret,
        FRESH_SESSION,
      );
    }),
  );

  for (const { agent, linesOf } of [
    {
      agent: 'codex',
      linesOf: (root: string) => [
        `npx --yes --cache=${root}/npm-cache --package=@openai/codex -- codex login`,
      ],
    },
    {
      agent: 'grok',
      linesOf: (root: string) => [
        `npx --yes --cache=${root}/npm-cache --package=@xai-official/grok@1.0.100 -- grok login --leader-socket ${root}/.grok/leader.sock`,
      ],
    },
    {
      agent: 'agy',
      linesOf: (root: string) => [
        `curl --proto =https -fsSL https://antigravity.google/cli/install.sh -o ${root}/agy-install/agy-install.sh`,
        `bash ${root}/agy-install/agy-install.sh --dir ${root}/agy-install/bin`,
        `${root}/agy-install/bin/agy acp --login --gemini-dir=${root}/.gemini`,
      ],
    },
  ] as const) {
    it.effect(`signs in to ${agent} with a temporary copy it deletes after`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // Continue, connect, open the browser.
        const { output, ran, requests, toolPath } = yield* connect({
          typed: [...pick(agent, 'subscription'), '', 'y', ''],
          installedClis: [],
          isPathDirty: true,
        });
        const { shortName } = AGENT_PROVIDERS[agent];
        assert.include(
          output,
          `${shortName} isn't installed on this computer. CodeTinder can run a temporary copy just for this sign-in and delete it afterwards.`,
        );
        // Plain words first: the commands only on request, and no second "start it?".
        for (const unasked of ['npx ', 'curl ', 'Start `']) assert.notInclude(output, unasked);
        assert.include(output, `Sign in to ${shortName} in your browser for GitHub Actions.`);

        const commands = ranBeforeApproval(ran);
        const login = commands.at(-1);
        const root = login?.cwd ?? '';
        assert.include(root, 'codetinder-login-');
        assert.deepStrictEqual(
          commands.map(({ line }) => line),
          linesOf(root),
        );
        for (const installStep of commands.slice(0, -1)) {
          // Google's installer gets a home inside the temporary folder.
          assert.strictEqual(installStep.env.HOME, `${root}/agy-install/home`);
          assertScrubbed(installStep.env);
        }
        assert.notProperty(login?.env, 'HOME');
        assert.strictEqual(login?.env.PATH, toolPath);
        if (agent !== 'agy') assert.strictEqual(login?.env.NPM_CONFIG_LOGS_DIR, `${root}/npm-logs`);
        assertScrubbed(login?.env);
        assert.isFalse(yield* fs.exists(root));
        assert.deepStrictEqual(yield* readStored(requests, REPO_PRIVATE_KEY), {
          repoFullName: 'ada/engine',
          agent,
          mode: 'subscription',
          secret: FRESH_SESSION,
        });
      }).pipe(Effect.provide(testLayer())),
    );
  }

  it.effect('installs Claude Code and captures its token, without asking again', () =>
    Effect.gen(function* () {
      for (const [claudeTranscript, pasted] of [
        [CLAUDE_TRANSCRIPT, []],
        ['Done! Check your browser.\n', [CLAUDE_TOKEN, '']],
      ] as const) {
        // Install, connect, (paste,) open the browser.
        const { output, ran, requests, toolPath } = yield* connect({
          typed: [...CLAUDE, '', 'y', ...pasted, ''],
          installedClis: [],
          env: { OPENAI_API_KEY: 'api-key-secret' },
          claudeTranscript,
        });
        assert.include(
          output,
          "Claude Code isn't installed on this computer yet. CodeTinder can install it using Anthropic's official installer and sign you in.",
        );
        assert.notInclude(output, 'curl ');
        assert.notInclude(output, 'Run `claude setup-token` now');
        const [installer, script, ...others] = ranBeforeApproval(ran);
        assert.deepStrictEqual(others, []);
        assert.strictEqual(
          installer?.line,
          'bash -o pipefail -c curl -fsSL https://claude.ai/install.sh | bash',
        );
        // Into the developer's own ~/.local/bin, reading nothing from the keyboard.
        assert.notProperty(installer?.env, 'HOME');
        assert.strictEqual(installer?.stdin, '');
        assertScrubbed(installer?.env);
        assert.include(script?.line, 'claude setup-token');
        assert.strictEqual(script?.env.PATH, toolPath);
        assert.strictEqual((yield* readStored(requests, REPO_PRIVATE_KEY)).secret, CLAUDE_TOKEN);
      }
    }),
  );

  it.effect('shows the commands on request, then asks again without that choice', () =>
    Effect.gen(function* () {
      // Details, then the second choice of those left: paste a token.
      const claude = yield* connect({
        typed: [...CLAUDE, 'down', '', 'down', '', 'y', CLAUDE_TOKEN, ''],
        installedClis: [],
      });
      assert.include(
        claude.output,
        'bash -o pipefail -c "curl -fsSL https://claude.ai/install.sh | bash"',
      );
      assert.include(claude.output, '~/.local/bin');
      assert.deepStrictEqual(ranBeforeApproval(claude.ran), []);
      assert.deepStrictEqual(yield* readStored(claude.requests, REPO_PRIVATE_KEY), {
        repoFullName: 'ada/engine',
        agent: 'claude',
        mode: 'subscription',
        secret: CLAUDE_TOKEN,
      });

      // Details, then the second choice of those left: an API key.
      const codex = yield* connect({
        typed: [...CODEX, 'down', '', 'down', '', 'y', 'api-key-secret', ''],
        installedClis: [],
      });
      assert.include(
        codex.output,
        'npx --yes --cache=<temp-dir>/npm-cache --package=@openai/codex -- codex login',
      );
      assert.deepStrictEqual(ranBeforeApproval(codex.ran), []);
      assert.strictEqual((yield* readStored(codex.requests, REPO_PRIVATE_KEY)).mode, 'api-key');
    }),
  );

  it.effect('plans, encrypts and asks approval for an API key chosen instead', () =>
    Effect.gen(function* () {
      const { output, ran, requests } = yield* connect({
        typed: [...CLAUDE, 'down', 'down', 'down', '', 'y', 'api-key-secret', ''],
        installedClis: [],
      });
      assert.include(output, `Agent:       ${AGENT_PROVIDERS.claude.label}, by API key`);
      assert.deepStrictEqual(ranBeforeApproval(ran), []);
      // The approval request's mode and the encrypted payload's, which `readStored` checks agree.
      assert.deepStrictEqual(yield* readStored(requests, REPO_PRIVATE_KEY), {
        repoFullName: 'ada/engine',
        agent: 'claude',
        mode: 'api-key',
        secret: 'api-key-secret',
      });
    }),
  );

  it.effect('is not asked about for Claude when its token is in the environment', () =>
    Effect.gen(function* () {
      const { output, ran, requests } = yield* connect({
        typed: [...CLAUDE, ...YES_AND_OPEN],
        installedClis: [],
        env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
      });
      assert.notInclude(output, "isn't installed");
      assert.deepStrictEqual(ranBeforeApproval(ran), []);
      assert.strictEqual((yield* readStored(requests, REPO_PRIVATE_KEY)).secret, CLAUDE_TOKEN);
    }),
  );

  it.effect('installs and downloads nothing when Connect is declined', () =>
    Effect.gen(function* () {
      for (const agent of AGENT_NAMES) {
        const { output, ran, requests } = yield* connect({
          typed: [...pick(agent, 'subscription'), '', 'n'],
          installedClis: [],
        });
        assert.include(output, 'Nothing was set.');
        assert.deepStrictEqual(ran, []);
        assert.deepStrictEqual(requests, []);
      }
    }),
  );

  for (const { name, agent, world, says } of [
    {
      name: "Claude Code's installer fails",
      agent: 'claude',
      world: { failing: 'bash -o pipefail' },
      says: "Couldn't install Claude Code: `bash` exited with 1 (HTTP 403: not allowed). Nothing was set.",
    },
    {
      name: "Claude Code's installer leaves no `claude`",
      agent: 'claude',
      world: { isInstallerWritingBinary: false },
      says: "Claude Code's installer finished, but `claude` wasn't found in ~/.local/bin or your PATH. Nothing was set.",
    },
    {
      name: "Antigravity's download fails",
      agent: 'agy',
      world: { failing: 'curl' },
      says: "Couldn't download a temporary copy of Antigravity: `curl` exited with 1 (HTTP 403: not allowed). Nothing was set.",
    },
    {
      name: "Antigravity's installer leaves no `agy`",
      agent: 'agy',
      world: { isInstallerWritingBinary: false },
      says: "Couldn't download a temporary copy of Antigravity: its installer didn't create `agy`. Nothing was set.",
    },
    {
      name: 'a temporary copy fails to sign in',
      agent: 'codex',
      world: { failing: 'npx' },
      says: "`codex login` didn't finish.",
    },
  ] as const) {
    it.effect(`uploads nothing when ${name}`, () =>
      Effect.gen(function* () {
        const { failure, output, ran, requests } = yield* connect({
          typed: [...pick(agent, 'subscription'), '', 'y'],
          installedClis: [],
          ...world,
        });
        assert.include(failure, says);
        if (agent === 'agy') assert.notInclude(output, 'Sign in to Antigravity in your browser');
        assert.isFalse(ran.some(({ line }) => /setup-token|acp --login/.test(line)));
        assert.deepStrictEqual(requests, []);
      }),
    );
  }
});

describe('the approval of an upload', () => {
  const WORLD = {
    typed: [...CLAUDE, ...YES_AND_OPEN],
    env: { [CLAUDE_SECRET]: CLAUDE_TOKEN },
  } satisfies World;

  it.effect('is waited for, through a server that is down for a while', () =>
    Effect.gen(function* () {
      const { exit, requests } = yield* connect({
        ...WORLD,
        statuses: ['pending', 'down', 'pending', 'approved'],
      });
      assert.strictEqual(exit._tag, 'Success');
      assert.strictEqual(requests.filter(({ route }) => route === STATUS_ROUTE).length, 4);
    }),
  );

  const refusals: readonly (Omit<World, 'typed'> & {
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
      says: `Approval link expired before it was approved. Nothing was stored. Run \`${WIZARD_COMMAND}\` again.`,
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
        const { failure } = yield* connect({ ...WORLD, ...world });
        assert.include(failure, says);
      }),
    );
  }

  it.effect(
    'keeps polling until the server decides expiry, even when the local clock is ahead',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe('2026-06-15T12:00:00Z')),
        );
        const { exit } = yield* connect({
          ...WORLD,
          statuses: ['pending', 'down', 'approved'],
          expiresAt: '1970-01-01T00:00:00Z',
        });
        assert.strictEqual(exit._tag, 'Success');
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
