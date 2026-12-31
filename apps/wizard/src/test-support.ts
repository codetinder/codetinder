import { CliAuthCreateRequestPayloadSchema } from '@codetinder/api/github';
import { decryptAgentAuth, deriveRepoPublicKey, git } from '@codetinder/cli-core';
import {
  commitFiles,
  endedProcess,
  REPO_PRIVATE_KEY,
  type RecordedRequest,
  type RepoFiles,
  type ScriptedAnswer,
  typingTerminal,
} from '@codetinder/cli-core/testing';
import {
  AGENT_PROVIDERS,
  type AgentAuthRequestStatus,
  CODETINDER_WORKFLOW_PATH,
  PROJECT_CONFIG_PATH,
  ProjectConfigSchema,
  REPO_PRIVATE_KEY_SECRET_NAME,
} from '@codetinder/core';
import { assert } from '@effect/vitest';
import type * as Cause from 'effect/Cause';
import * as Command from 'effect/cli/Command';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Queue from 'effect/Queue';
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as Terminal from 'effect/Terminal';
import * as TestConsole from 'effect/testing/TestConsole';
import { WizardLayer, wizard } from './app';
import { ApprovalPollInterval } from './approval';

const ESC = String.fromCodePoint(0x1b);
const ERASE_LINE_TOKENS = new RegExp(`(\\n|\\r${ESC}\\[2K|${ESC}\\[2K\\r)`);

/** Applies CR + erase-line escapes so assertions check what remains visible on exit. */
export const renderVisibleScreen = (raw: string): string => {
  const lines = [''];
  for (const token of raw.split(ERASE_LINE_TOKENS)) {
    if (token === '\n') {
      lines.push('');
    } else if (token === `\r${ESC}[2K` || token === `${ESC}[2K\r`) {
      lines[lines.length - 1] = '';
    } else {
      lines[lines.length - 1] = `${lines.at(-1) ?? ''}${token}`;
    }
  }
  return lines.join('\n');
};

const CTRL_U: Terminal.UserInput = {
  input: Option.none(),
  key: { name: 'u', ctrl: true, meta: false, shift: false },
};

const wizardTerminal = Effect.fn(function* (typed: readonly string[]) {
  if (!typed.includes('ctrl+u')) return yield* typingTerminal(typed);
  const key = (input: string, name: string): Terminal.UserInput => ({
    input: Option.some(input),
    key: { name, ctrl: false, meta: false, shift: false },
  });
  const inputs = typed.flatMap((token): readonly Terminal.UserInput[] => {
    if (token === 'ctrl+u') return [CTRL_U];
    if (token === 'down') return [key('', 'down')];
    if (token === 'y' || token === 'n') return [key(token, token)];
    return [...[...token].map(letter => key(letter, letter)), key('', 'return')];
  });
  const keys = yield* Queue.make<Terminal.UserInput, Cause.Done>();
  yield* Queue.offerAll(keys, inputs);
  yield* Queue.end(keys);
  const screen: string[] = [];
  const terminal = Terminal.make({
    columns: Effect.succeed(200),
    rows: Effect.succeed(50),
    size: Effect.gen(function* () {
      const sizes = yield* Queue.make<Terminal.Size, Cause.Done>();
      yield* Queue.offer(sizes, { columns: 200, rows: 50 });
      yield* Effect.addFinalizer(() => Queue.end(sizes));
      return sizes;
    }),
    readInput: Effect.succeed(keys),
    readLine: Effect.fail(new Terminal.QuitError({})),
    display: text => Effect.sync(() => void screen.push(text)),
  });
  return { layer: Layer.succeed(Terminal.Terminal, terminal), screen };
});
export const ORIGIN_URL = 'git@github.com:ada/engine.git';
export const SECRETS_URL = 'https://github.com/ada/engine/settings/secrets/actions';
export const SAVE_KEY_LINE = `gh secret set ${REPO_PRIVATE_KEY_SECRET_NAME} --repo github.com/ada/engine`;
export const PR_URL = 'https://github.com/ada/engine/pull/7';

export const POLL_TOKEN = 'poll-token-'.padEnd(43, 'A');
export const USER_CODE = 'ABCD-2345';
const REQUEST_ID = 'request-id-'.padEnd(22, 'A');
export const CREATE_ROUTE = 'POST /api/cli/agent-auth/requests';
export const STATUS_ROUTE = `GET /api/cli/agent-auth/requests/${REQUEST_ID}/status`;
export const APPROVE_URL = `https://codetinder.dev/cli/auth/${REQUEST_ID}`;

export type Ran = {
  readonly line: string;
  readonly stdin: string;
  readonly cwd: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
};

/** A command as a spawner's test records it; what it would have run isn't run. */
export const recordCommand = Effect.fn(function* (command: ChildProcess.StandardCommand) {
  const { cwd, env = {}, stdin } = command.options;
  return {
    line: [command.command, ...command.args.map(String)].join(' '),
    stdin: Stream.isStream(stdin)
      ? yield* Stream.mkString(Stream.decodeText(stdin)).pipe(Effect.orDie)
      : '',
    cwd,
    env: Object.fromEntries(
      Object.entries(env).map(([key, value]) => [
        key,
        value === undefined ? undefined : String(value),
      ]),
    ),
  } satisfies Ran;
});

/** The pages a browser was opened on. */
export const openedPages = (ran: readonly Ran[]): readonly string[] =>
  ran
    .filter(({ line }) => /^(?:open|xdg-open|rundll32) /.test(line))
    .map(({ line }) => line.split(' ').at(-1) ?? '');

/** codetinder.dev, as a `fetch` that keeps every request. */
export const fakeCodeTinder = ({
  statuses = ['approved'],
  uploadAnswer,
  expiresAt = '1970-01-01T00:10:00Z',
}: {
  /** What each look at the approval finds in turn, the last of them from then on. */
  readonly statuses?: readonly (AgentAuthRequestStatus | 'down' | 'gone')[];
  /** What it answers an upload with, instead of taking it. */
  readonly uploadAnswer?: ScriptedAnswer;
  readonly expiresAt?: string;
} = {}) => {
  const requests: (RecordedRequest & { readonly origin: string })[] = [];
  const answerFor = (route: string, origin: string): ScriptedAnswer => {
    if (route === CREATE_ROUTE) {
      const approveUrl = `${origin}/cli/auth/${REQUEST_ID}`;
      return (
        uploadAnswer ?? {
          body: {
            id: REQUEST_ID,
            approveUrl,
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
  };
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
    });
    const { status = 200, body } = answerFor(route, origin);
    return Response.json(body, { status });
  };
  return { requests, layer: Layer.succeed(FetchHttpClient.Fetch, fetch) };
};

/** The credential a job would read: the upload opened with the repository's private key. */
export const readStored = Effect.fn(function* (
  requests: readonly RecordedRequest[],
  privateKey: string,
) {
  const upload = requests.find(({ route }) => route === CREATE_ROUTE);
  const { repoFullName, agent, mode, epoch, ciphertext } = yield* Schema.decodeUnknownEffect(
    CliAuthCreateRequestPayloadSchema,
  )(upload?.body);
  const payload = yield* decryptAgentAuth({ privateKey, agent, epoch, generation: 1, ciphertext });
  assert.strictEqual(payload.mode, mode);
  return { repoFullName, agent, mode, secret: payload.secret };
});

export type World = {
  /** The repository's files on GitHub; none for one without a commit. */
  readonly files?: RepoFiles | undefined;
  /** Symlinks there, by path. */
  readonly symlinks?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
  /** The branches GitHub has besides. */
  readonly branches?: readonly string[];
  /** What GitHub's default branch has got since the checkout fetched it. */
  readonly mergedSince?: RepoFiles;
  /** What it has lost since then. */
  readonly removedSince?: readonly string[];
  /** Whether the checkout has its remotes' default branches. */
  readonly isFetched?: boolean;
  /** The checkout's remotes; every one leads to the same repository here. */
  readonly remotes?: Readonly<Record<string, string>>;
  readonly pushUrls?: Readonly<Record<string, string>>;
  /** The remote the checkout's branch tracks. */
  readonly trackedRemote?: string;
  /** The checkout's own git configuration. */
  readonly config?: Readonly<Record<string, string>>;
  /** What the branch that is checked out has committed. */
  readonly checkedOut?: RepoFiles;
  /** What the working tree has besides. */
  readonly uncommitted?: RepoFiles;
  /** Where in the checkout the wizard runs. */
  readonly directory?: string;
  /** What is typed at the prompts in turn, then Ctrl+C (see `typingTerminal`). */
  readonly typed: readonly string[];
  readonly isGhReady?: boolean;
  readonly existingSecrets?: readonly string[];
  readonly openPullRequests?: readonly string[];
  /** The start of a command that fails. */
  readonly failing?: string;
  /** The command line after `codetinder-wizard`. */
  readonly args?: readonly string[];
  /** Whether stdin and stdout are a terminal, as they are for a person and not for an agent. */
  readonly isTerminal?: boolean;
};

const writeFiles = Effect.fn(function* (root: string, files: RepoFiles) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.forEach(Object.entries(files), ([name, content]) =>
    fs
      .makeDirectory(path.dirname(path.join(root, name)), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(root, name), content))),
  );
});

/** Every file under `dir`, with its text. */
const snapshot = Effect.fn(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(dir, { recursive: true });
  const entries = yield* Effect.forEach(names.toSorted(), name =>
    fs.readFileString(path.join(dir, name)).pipe(
      Effect.orElseSucceed(() => 'a directory'),
      Effect.map(text => [name, text] as const),
    ),
  );
  return Object.fromEntries(entries);
});

const withoutGit = (files: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(files).filter(([name]) => !name.startsWith('.git/')));

/**
 * Runs the whole wizard in a checkout with uncommitted work. git is real, over a bare repository in
 * GitHub's place; `gh`, the browser and codetinder.dev are only recorded.
 */
export const runWizardIn = Effect.fn(function* ({
  files,
  symlinks = {},
  defaultBranch = 'main',
  branches = [],
  mergedSince = {},
  removedSince = [],
  isFetched = true,
  remotes = { origin: ORIGIN_URL },
  pushUrls = {},
  trackedRemote,
  config = {},
  checkedOut,
  uncommitted = {},
  directory = '',
  typed,
  isGhReady = true,
  existingSecrets = [],
  openPullRequests = [],
  failing,
  args = [],
  isTerminal = true,
}: World) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
  const bare = path.join(dir, 'github.git');
  const checkout = path.join(dir, 'checkout');
  yield* git(dir, ['init', '--quiet', '--bare', `--initial-branch=${defaultBranch}`, bare]);
  yield* git(dir, ['init', '--quiet', `--initial-branch=${defaultBranch}`, checkout]);
  yield* Effect.forEach(Object.entries(symlinks), ([name, target]) =>
    fs
      .makeDirectory(path.dirname(path.join(checkout, name)), { recursive: true })
      .pipe(Effect.andThen(fs.symlink(target, path.join(checkout, name)))),
  );
  yield* Effect.forEach(Object.entries(remotes), ([name, url]) =>
    git(checkout, ['remote', 'add', name, url]),
  );
  yield* Effect.forEach(Object.entries(pushUrls), ([name, url]) =>
    git(checkout, ['remote', 'set-url', '--push', name, url]),
  );
  if (files !== undefined) {
    yield* commitFiles(checkout, files);
    yield* git(checkout, [
      'push',
      '--quiet',
      bare,
      ...[defaultBranch, ...branches].map(branch => `HEAD:refs/heads/${branch}`),
    ]);
    if (isFetched) {
      yield* Effect.forEach(Object.keys(remotes), name =>
        Effect.all([
          git(checkout, ['update-ref', `refs/remotes/${name}/${defaultBranch}`, 'HEAD']),
          git(checkout, [
            'symbolic-ref',
            `refs/remotes/${name}/HEAD`,
            `refs/remotes/${name}/${defaultBranch}`,
          ]),
        ]),
      );
    }
  }
  if (trackedRemote !== undefined) {
    yield* git(checkout, ['branch', `--set-upstream-to=${trackedRemote}/${defaultBranch}`]);
  }
  const changedSince = {
    ...mergedSince,
    ...Object.fromEntries(removedSince.map(name => [name, null])),
  };
  if (Object.keys(changedSince).length > 0) {
    yield* git(checkout, ['switch', '--quiet', '-c', 'merged']);
    yield* commitFiles(checkout, changedSince);
    yield* git(checkout, ['push', '--quiet', bare, `HEAD:refs/heads/${defaultBranch}`]);
    yield* git(checkout, ['switch', '--quiet', defaultBranch]);
  }
  if (checkedOut !== undefined) {
    yield* git(checkout, ['switch', '--quiet', '-c', 'someones-pull-request']);
    yield* commitFiles(checkout, checkedOut);
  }
  yield* Effect.forEach(Object.entries(config), ([name, value]) =>
    git(checkout, ['config', name, value]),
  );
  yield* writeFiles(checkout, {
    'uncommitted.txt': 'work in progress\n',
    'package.json': '{"dirty":true}\n',
    ...uncommitted,
  });

  const identity = '[user]\n\tname = Global\n\temail = global@example.com\n';
  const plainConfig = path.join(dir, 'gitconfig');
  const redirectedConfig = path.join(dir, 'gitconfig-redirected');
  yield* fs.writeFileString(plainConfig, identity);
  yield* fs.writeFileString(
    redirectedConfig,
    `${identity}[url "file://${bare}"]\n${[...Object.values(remotes), ...Object.values(pushUrls)]
      .map(url => `\tinsteadOf = ${url}\n`)
      .join('')}`,
  );

  const ran: Ran[] = [];
  const spawn = Effect.fn(function* (command: ChildProcess.Command) {
    if (command._tag === 'PipedCommand') return yield* Effect.die('no pipes expected');
    const recorded = yield* recordCommand(command);
    const { line, cwd, env } = recorded;
    ran.push(recorded);
    if (failing !== undefined && line.startsWith(failing)) {
      return endedProcess({ exitCode: 1, stderr: 'the server said no\n' });
    }
    if (command.command === 'git') {
      return yield* realSpawner.spawn(
        ChildProcess.make('git', command.args, {
          ...command.options,
          cwd: cwd === '.' ? path.join(checkout, directory) : cwd,
          env: {
            ...env,
            GIT_CONFIG_NOSYSTEM: '1',
            // `git remote get-url` would show where the redirect leads.
            GIT_CONFIG_GLOBAL: command.args[0] === 'remote' ? plainConfig : redirectedConfig,
          },
        }),
      );
    }
    if (line.startsWith('gh auth status')) return endedProcess({ exitCode: isGhReady ? 0 : 1 });
    if (line.startsWith('gh secret list')) {
      return endedProcess({
        stdout: JSON.stringify(existingSecrets.map(name => ({ name }))),
      });
    }
    if (line.startsWith('gh pr create')) return endedProcess({ stdout: `${PR_URL}\n` });
    if (line.startsWith('gh pr list')) {
      return endedProcess({ stdout: JSON.stringify(openPullRequests.map(url => ({ url }))) });
    }
    return endedProcess({});
  });

  const before = yield* snapshot(checkout);
  // Only this run's lines: a test may run the wizard more than once.
  const earlierLineCount = (yield* TestConsole.logLines).length;
  const { layer: terminalLayer, screen } = yield* wizardTerminal(typed);
  const { requests, layer: codeTinderLayer } = fakeCodeTinder();
  const exit = yield* Command.runWith(wizard, { version: 'test' })(args).pipe(
    Effect.provide(
      Layer.mergeAll(
        WizardLayer,
        codeTinderLayer,
        Layer.succeed(ApprovalPollInterval, Duration.zero),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
        terminalLayer,
        Stdio.layerTest({
          stdinIsTerminal: Effect.succeed(isTerminal),
          stdoutIsTerminal: Effect.succeed(isTerminal),
        }),
      ),
    ),
    Effect.exit,
  );
  const logged = (yield* TestConsole.logLines).slice(earlierLineCount).map(String).join('\n');
  const rawScreen = screen.join('');
  const output = `${logged}\n${rawScreen}`;
  assert.notMatch(logged, /[\u2800-\u28ff]/u);
  assert.notMatch(renderVisibleScreen(rawScreen), /[\u2800-\u28ff]/u);

  // Whatever was asked for, the developer's own checkout is as it was, but for what `init` writes
  // to the working tree. Only a fetch they chose changes its `.git`.
  const after = yield* snapshot(checkout);
  const isInit = args[0] === 'init';
  if (isInit) {
    assert.deepStrictEqual(
      Object.keys(after)
        .filter(name => name.startsWith('.git/'))
        .toSorted(),
      Object.keys(before)
        .filter(name => name.startsWith('.git/'))
        .toSorted(),
    );
  } else if (ran.some(({ line }) => line.startsWith('git fetch'))) {
    assert.deepStrictEqual(withoutGit(after), withoutGit(before));
  } else {
    assert.deepStrictEqual(after, before);
  }
  const workingTreeChanges = Object.fromEntries(
    Object.entries(withoutGit(after)).filter(
      ([name, text]) => text !== 'a directory' && before[name] !== text,
    ),
  );
  const clones = ran.filter(({ line }) => line.startsWith('git clone'));
  for (const { line } of clones) assert.isFalse(yield* fs.exists(line.split(' ').at(-1) ?? ''));
  assert.notInclude(output, '—');

  const bareGit = (...gitArgs: readonly string[]) =>
    git(bare, gitArgs).pipe(Effect.map(text => text.trim()));
  const readConfig = (branch: string) =>
    git(bare, ['show', `${branch}:${PROJECT_CONFIG_PATH}`]).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ProjectConfigSchema))),
    );
  return {
    exit,
    failure: JSON.stringify(exit),
    output,
    /** What this run printed, without the prompts. */
    logged,
    rawScreen,
    ran,
    requests,
    branchNames: (yield* bareGit('for-each-ref', '--format=%(refname:short)')).split('\n'),
    /** What the commit on `branch` changes, as `A path` lines, and who made it. */
    readCommit: (branch: string) =>
      Effect.all({
        changes: bareGit('diff', '--name-status', defaultBranch, branch).pipe(
          Effect.map(text => text.split('\n').map(change => change.replace('\t', ' '))),
        ),
        subject: bareGit('log', '-1', '--format=%s', branch),
        author: bareGit('log', '-1', '--format=%an <%ae>', branch),
        parentCount: bareGit('rev-list', '--count', `${defaultBranch}..${branch}`),
      }),
    readFile: (branch: string, file: string) => git(bare, ['show', `${branch}:${file}`]),
    readConfig,
    /** The private key each `gh secret set` was piped. */
    savedKeys: ran.filter(({ line }) => line === SAVE_KEY_LINE).map(({ stdin }) => stdin),
    pullRequest: ran.find(({ line }) => line.startsWith('gh pr create')),
    opened: openedPages(ran),
    hasCloned: clones.length > 0,
    /** The working tree's files that the run created or changed, with their text. */
    workingTreeChanges,
    hasUsedGh: ran.some(({ line }) => line.startsWith('gh ')),
  };
});

export const FILES = {
  'package.json': '{}\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  'CLAUDE.md': '# Rules\n',
};

export const SETTINGS = {
  version: 1,
  install: 'make deps',
  test: 'make test',
  proposal: 'pull-request',
  tone: 'plain',
} as const;

export const configWith = (fields: Readonly<Record<string, unknown>>) =>
  `${JSON.stringify({ ...SETTINGS, ...fields }, null, 2)}\n`;

/** Claude, an API key, yes, the key, then "Open in browser". */
export const CONNECT = ['', 'down', '', 'y', 'api-key-secret', ''];

/** A repository that is set up, with the key `REPO_PRIVATE_KEY` opens. */
export const readyFiles = Effect.map(deriveRepoPublicKey(REPO_PRIVATE_KEY), publicKey => ({
  ...FILES,
  [CODETINDER_WORKFLOW_PATH]: 'name: CodeTinder\n',
  [PROJECT_CONFIG_PATH]: configWith({ publicKey }),
}));

type Outcome = Effect.Success<ReturnType<typeof runWizardIn>>;

/** Claude is connected to `repoFullName` by an API key that `privateKey` opens. */
export const assertConnected = Effect.fn(function* (
  { exit, output, opened, requests }: Outcome,
  { privateKey, repoFullName = 'ada/engine' }: { privateKey: string; repoFullName?: string },
) {
  assert.strictEqual(exit._tag, 'Success');
  assert.deepStrictEqual(yield* readStored(requests, privateKey), {
    repoFullName,
    agent: 'claude',
    mode: 'api-key',
    secret: 'api-key-secret',
  });
  assert.include(
    output,
    `Approved: encrypted ${AGENT_PROVIDERS.claude.shortName} credential saved for ${repoFullName}. Merge your setup PR if it's still open, then open a pull request or comment \`@codetinder round\`.`,
  );
  assert.strictEqual(opened.at(-1), APPROVE_URL);
  assert.notInclude(output, 'api-key-secret');
  assert.notInclude(output, privateKey);
});
