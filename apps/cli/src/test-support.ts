import * as NodeServices from '@effect/platform-node/NodeServices';
import type * as Cause from 'effect/Cause';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Queue from 'effect/Queue';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import * as Terminal from 'effect/Terminal';
import * as TestConsole from 'effect/testing/TestConsole';
import { AgentDriver, type AgentPrompt } from './agent';
import { git } from './shell';
import { WorkerClient } from './worker-client';

/** The machine's own PATH, which the real git and shell of these tests need. */
const hostPath = process.env.PATH ?? '';

/** A key of the right form that is easy to spot where it shouldn't be. */
export const AUTH_KEY = {
  epoch: 'secret-epoch-'.padEnd(22, 'A'),
  keyBase64Url: 'secret-key-'.padEnd(43, 'A'),
} as const;

/** Every secret a job may hold. None of these values may reach a child process that isn't its own. */
export const JOB_SECRETS = {
  CODETINDER_AUTH_KEY: `v1.${AUTH_KEY.epoch}.${AUTH_KEY.keyBase64Url}`,
  GITHUB_TOKEN: 'secret-github-token',
  GH_TOKEN: 'secret-gh-token',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'secret-oidc-request-token',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.test/token?secret-query=1',
  CODETINDER_OIDC_TOKEN: 'secret-oidc-token',
} as const;

export const withEnv = (env: Readonly<Record<string, string>>) =>
  Layer.succeed(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown({ PATH: hostPath, LANG: 'C', ...env }),
  );

export type RecordedRequest = {
  readonly route: string;
  readonly body: unknown;
  readonly authorization: string | null;
};

export type ScriptedAnswer = { readonly status?: number; readonly body?: unknown };

/** codetinder.dev and GitHub's token endpoint as one `fetch`, answering by `METHOD /path`. */
export const scriptedServer = (answer: (request: RecordedRequest) => ScriptedAnswer) => {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const url = new URL(request.url);
    const recorded = {
      route: `${request.method} ${url.pathname}${url.search}`,
      body: text === '' ? undefined : JSON.parse(text),
      authorization: request.headers.get('authorization'),
    };
    requests.push(recorded);
    const { status = 200, body } = answer(recorded);
    return body === undefined
      ? new Response(null, { status: status === 200 ? 204 : status })
      : Response.json(body, { status });
  };
  return {
    requests,
    layer: WorkerClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    /** The bodies sent to one endpoint, in order. */
    bodiesOf: (route: string) =>
      requests.filter(request => request.route === route).map(({ body }) => body),
  };
};

/** An agent that answers as `reply` says, and may edit the copy it is run in. */
export const fakeAgent = (
  reply: (
    prompt: AgentPrompt,
    turn: number,
  ) => Effect.Effect<string, never, FileSystem.FileSystem | Path.Path>,
) => {
  const prompts: AgentPrompt[] = [];
  return {
    prompts,
    layer: Layer.succeed(AgentDriver, {
      activeAgent: () => Effect.succeed('claude' as const),
      runPrompt: prompt =>
        Effect.suspend(() => {
          prompts.push(prompt);
          return reply(prompt, prompts.length);
        }).pipe(Effect.provide(NodeServices.layer)),
    }),
  };
};

export type RepoFiles = Readonly<Record<string, string>>;

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

/** Writes files (a `null` deletes one) and commits everything, returning the commit. */
export const commitFiles = Effect.fn(function* (
  root: string,
  files: Readonly<Record<string, string | null>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* Effect.forEach(Object.entries(files), ([file, content]) =>
    Effect.gen(function* () {
      const location = path.join(root, file);
      if (content === null) return yield* fs.remove(location);
      yield* fs.makeDirectory(path.dirname(location), { recursive: true });
      yield* fs.writeFileString(location, content);
    }),
  );
  yield* git(root, ['add', '--all', '--force']);
  yield* git(root, [...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', 'commit']);
  return (yield* git(root, ['rev-parse', 'HEAD'])).trim();
});

/**
 * A checkout as a job has it: `main` with `base`, the pull request's branch `feature` with
 * `change` on top, both pushed to a local `origin`, and `main` checked out. It goes with the scope.
 */
export const makeCheckout = Effect.fn(function* ({
  base,
  change,
}: {
  readonly base: RepoFiles;
  readonly change: Readonly<Record<string, string | null>>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'codetinder-test-' });
  const origin = path.join(dir, 'origin.git');
  const checkout = path.join(dir, 'checkout');
  yield* git(dir, ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  yield* git(dir, ['init', '--quiet', '--initial-branch=main', checkout]);
  yield* git(checkout, ['remote', 'add', 'origin', origin]);
  yield* commitFiles(checkout, base);
  yield* git(checkout, ['switch', '--quiet', '-c', 'feature']);
  const headSha = yield* commitFiles(checkout, change);
  yield* git(checkout, ['push', '--quiet', 'origin', 'main', 'feature']);
  yield* git(checkout, ['switch', '--quiet', 'main']);
  return { root: yield* fs.realPath(checkout), headSha };
});

/** The platform, a captured console, and an environment that holds every secret a job may. */
export const testLayer = (env: Readonly<Record<string, string>> = {}) =>
  Layer.mergeAll(
    NodeServices.layer,
    // The project's commands stream to stderr, which only a job's log wants.
    Stdio.layerTest({ stderr: () => Sink.drain }),
    Layer.fresh(TestConsole.layer),
    withEnv({ ...JOB_SECRETS, ...env }),
  );

export const consoleText = Effect.map(TestConsole.logLines, lines => lines.map(String).join('\n'));

/** A process that has already ended, for a spawner that runs none. */
export const endedProcess = ({
  exitCode = 0,
  stdout = '',
  stderr = '',
}: {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}) => {
  const bytes = (text: string) =>
    text === '' ? Stream.empty : Stream.make(new TextEncoder().encode(text));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: bytes(stdout),
    stderr: bytes(stderr),
    all: bytes(stdout),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const key = (input: string, name: string): Terminal.UserInput => ({
  input: Option.some(input),
  key: { name, ctrl: false, meta: false, shift: false },
});

const keysOf = (text: string) => {
  if (text === 'down') return [key('', 'down')];
  if (text === 'y' || text === 'n') return [key(text, text)];
  return [...[...text].map(letter => key(letter, letter)), key('', 'return')];
};

/**
 * A terminal where `typed` is typed at the prompts in turn, and then Ctrl+C. A `y`, an `n` or `down`
 * is one key; other text ends in Enter.
 */
export const typingTerminal = Effect.fn(function* (typed: readonly string[]) {
  const keys = yield* Queue.make<Terminal.UserInput, Cause.Done>();
  yield* Queue.offerAll(keys, typed.flatMap(keysOf));
  yield* Queue.end(keys);
  const screen: string[] = [];
  const terminal = Terminal.make({
    columns: Effect.succeed(200),
    rows: Effect.succeed(50),
    readInput: Effect.succeed(keys),
    readLine: Effect.fail(new Terminal.QuitError({})),
    display: text => Effect.sync(() => void screen.push(text)),
  });
  return { layer: Layer.succeed(Terminal.Terminal, terminal), screen };
});
