import { fileURLToPath } from 'node:url';
import { checkoutPullRequest, git, readPlainFile } from '@codetinder/cli-core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import { generate } from './generate';
import type { RoundRequest } from './github-event';
import {
  commitFiles,
  consoleText,
  fakeAgent,
  makeCheckout,
  type RepoFiles,
  type ScriptedAnswer,
  scriptedServer,
  testLayer,
} from './test-support';

const FUNCTION = `export function grade(score) {
  if (score > 90) {
    return 'A';
  } else {
    return 'B';
  }
}`;
const FILE = `// Grades.\n${FUNCTION}\n`;

const CONFIG = {
  version: 1,
  // `$LOG` becomes the path of the test's log.
  install: 'echo install >> "$LOG"',
  // Fails on a card that says BROKEN; verifies target-file env vars stay unset for tests.
  test: `printf "test %s %s\\n" "\${CODETINDER_TARGET_FILE-unset}" "\${CODETINDER_TARGET_FILES-unset}" >> "$LOG"; ! grep -q BROKEN src/grade.js`,
  proposal: 'pull-request',
  tone: 'mischievous',
} as const;

const card = (id: string, after: string) => ({
  operation: `Operation ${id}`,
  change: `Changes ${id}`,
  principle: { id, statement: `Follow ${id}.` },
  stance: 'supports',
  kind: 'explore',
  after,
});

const variant = (id: string, text: string) => card(id, FUNCTION.replace("return 'B'", text));

const CARDS = [
  variant('first', "return 'B' /* 1 */"),
  variant('second', "return 'B' /* 2 */"),
  variant('third', "return 'B' /* 3 */"),
  variant('broken', "return 'BROKEN'"),
];

const answer = (
  cards: readonly unknown[] = CARDS,
  target: object = {},
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    target: { file: 'src/grade.js', text: FUNCTION, symbol: 'grade', ...target },
    reason: 'It branches',
    context: [],
    imports: [],
    cards,
    ...extra,
  });

const TYPED_FUNCTION = FUNCTION.replace('(score)', '(score: number)');
const TYPED_TARGET = { file: 'src/grade.ts', text: TYPED_FUNCTION };
const TYPED_CARDS = CARDS.map(typed => ({
  ...typed,
  after: typed.after.replace('(score)', '(score: number)').replace('BROKEN', 'TYPE_ERROR'),
}));

/** A compiler that finds an error on each line with a marker, and logs a secret it can see. */
const STUB_TSC = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (JSON.stringify(process.env).includes('secret-')) fs.appendFileSync('$LOG', 'leaked\\n');
const config = process.argv[process.argv.indexOf('-p') + 1];
if (process.argv.includes('--showConfig')) { console.log('{}'); process.exit(); }
if (process.argv.includes('--listFilesOnly')) process.exit();
const errors = JSON.parse(fs.readFileSync(config, 'utf8')).files.flatMap(name => {
  const file = path.resolve(path.dirname(config), name);
  return fs.readFileSync(file, 'utf8').split('\\n').flatMap((line, index) => {
    const at = path.relative('.', file) + '(' + (index + 1) + ',1): error ';
    if (line.includes('MISSING')) return [at + 'TS2307: Cannot find it.'];
    return line.includes('TYPE_ERROR') ? [at + 'TS2322: Wrong type.'] : [];
  });
});
console.log(errors.join('\\n'));
process.exitCode = errors.length === 0 ? 0 : 2;
`;

/** The project in TypeScript, its compiler put in place by the install, as a real one is. */
const typescriptScenario = (replies: readonly string[]): Scenario => ({
  base: { 'tools/tsc.js': STUB_TSC, 'tsconfig.json': '{}' },
  change: { 'src/grade.ts': `// Grades.\n${TYPED_FUNCTION}\n` },
  config: {
    install:
      'echo install >> "$LOG"; mkdir -p node_modules/.bin; sed "s#[$]LOG#$LOG#" tools/tsc.js > node_modules/.bin/tsc; chmod +x node_modules/.bin/tsc',
    test: `echo "test \${CODETINDER_TARGET_FILE-unset}" >> "$LOG"`,
  },
  replies,
});

type Scenario = {
  readonly base?: RepoFiles;
  readonly change?: RepoFiles;
  readonly config?: object;
  readonly replies?: readonly string[];
  readonly respond?: (route: string, headSha: string) => ScriptedAnswer | undefined;
  readonly request?: Partial<RoundRequest>;
};

const ROUND_ID = 'abcDEF123456';

/** Runs `generate` in a real checkout of `main`, over a scripted server and agent. */
const runGenerate = ({
  base = {},
  change = { 'src/grade.js': FILE },
  config = {},
  replies = [answer()],
  respond = () => undefined,
  request = {},
}: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), 'log');
    yield* fs.writeFileString(log, '');
    const { root, headSha } = yield* makeCheckout({
      base: { 'README.md': '# Project\n', ...base },
      change: {
        '.codetinder/config.json': JSON.stringify({ ...CONFIG, ...config }).replaceAll('$LOG', log),
        ...change,
      },
    });
    const server = scriptedServer(({ route }) => {
      const custom = respond(route, headSha);
      if (custom !== undefined) return custom;
      if (route === 'POST /api/ci/claims') {
        return {
          body: {
            _tag: 'Claimed',
            prNumber: 7,
            headSha,
            baseBranch: 'main',
            headBranch: 'feature',
            isFresh: false,
          },
        };
      }
      if (route === 'GET /api/ci/questions') return { body: { questions: [] } };
      if (route === 'POST /api/ci/rounds') {
        return { body: { id: ROUND_ID, url: `https://codetinder.dev/rounds/${ROUND_ID}` } };
      }
      return {};
    });
    const agent = fakeAgent((_prompt, turn) =>
      Effect.succeed((replies[turn - 1] ?? 'no reply').replaceAll('$LOG', log)),
    );
    const result = yield* generate({
      root,
      request: { event: 'pull_request', prNumber: 7, headSha, ...request },
    }).pipe(Effect.provide(server.layer), Effect.provide(agent.layer), Effect.result);
    return {
      result,
      root,
      headSha,
      logPath: log,
      server,
      prompts: agent.prompts,
      log: (yield* fs.readFileString(log)).trim().split('\n'),
      output: yield* consoleText,
      fileAfter: yield* fs
        .readFileString(path.join(root, 'src/grade.js'))
        .pipe(Effect.orElseSucceed(() => undefined)),
    };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

describe('generate', () => {
  it.live('makes a round of the cards that pass the tests, and uploads it under its claim', () =>
    Effect.gen(function* () {
      const { result, server, headSha, logPath, log, fileAfter, prompts, output } =
        yield* runGenerate({});
      assert.strictEqual(result._tag, 'Success');

      const [claim] = server.bodiesOf('POST /api/ci/claims');
      const { runId } = Object(claim);
      assert.deepStrictEqual(claim, { event: 'pull_request', prNumber: 7, headSha, runId });
      assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds'), [
        {
          prNumber: 7,
          headSha,
          runId,
          tone: 'mischievous',
          eligibleCards: 3,
          testCommand: CONFIG.test.replaceAll('$LOG', logPath),
          round: {
            version: 2,
            target: { file: 'src/grade.js', text: FUNCTION, symbol: 'grade' },
            reason: 'It branches',
            context: [],
            imports: [],
            cards: CARDS.slice(0, 3).map((passing, index) => ({ id: `c${index + 1}`, ...passing })),
          },
        },
      ]);
      assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds/skip'), []);

      // The install once, the tests on the code as it is, then once per card (no target-file env vars).
      const testRun = 'test unset unset';
      assert.deepStrictEqual(log, ['install', testRun, testRun, testRun, testRun, testRun]);
      assert.strictEqual(fileAfter, FILE);

      assert.strictEqual(prompts.length, 1);
      assert.include(prompts[0], { mode: 'read-only' });
      assert.include(prompts[0]?.prompt ?? '', 'pull request #7');
      assert.notInclude((prompts[0]?.prompt ?? '').toLowerCase(), 'merge request');
      assert.include(prompts[0]?.prompt ?? '', '+export function grade(score) {');
      assert.include(output, `https://codetinder.dev/rounds/${ROUND_ID}`);

      const firstHeader = output.indexOf('Testing card 1/4 (Operation first)…');
      const firstResult = output.indexOf('card 1 (Operation first): passed');
      const brokenHeader = output.indexOf('Testing card 4/4 (Operation broken)…');
      const brokenResult = output.indexOf('card 4 (Operation broken): exit 1');
      assert.isAtLeast(firstHeader, 0);
      assert.isAbove(firstResult, firstHeader);
      assert.isAbove(brokenHeader, firstResult);
      assert.isAbove(brokenResult, brokenHeader);
    }),
  );

  it.live('gives the agent a copy without the checkout, which is gone after', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, prompts } = yield* runGenerate({});
      const cwd = prompts[0]?.cwd ?? root;
      assert.isFalse(cwd.startsWith(root));
      assert.isFalse(yield* fs.exists(cwd));
    }).pipe(Effect.provide(testLayer())),
  );

  it.live('lets the agent correct an answer once, with why it was rejected', () =>
    Effect.gen(function* () {
      const { server, prompts } = yield* runGenerate({
        replies: [answer(CARDS, { text: 'function grade() {}' }), answer()],
      });
      assert.strictEqual(prompts.length, 2);
      assert.include(prompts[1]?.prompt ?? '', 'the function is not found in src/grade.js');
      assert.strictEqual(server.bodiesOf('POST /api/ci/rounds').length, 1);
    }),
  );

  it.live("drops a card that fails the project's typecheck, which sees no credential", () =>
    Effect.gen(function* () {
      const { server, log } = yield* runGenerate(
        typescriptScenario([answer(TYPED_CARDS, TYPED_TARGET)]),
      );
      const [round] = server.bodiesOf('POST /api/ci/rounds');
      assert.deepStrictEqual(
        Object(round).round.cards.map(({ operation }: { operation: string }) => operation),
        ['Operation first', 'Operation second', 'Operation third'],
      );
      // The card that doesn't typecheck never reaches the tests: the code as it is, then three cards.
      assert.strictEqual(log.filter(line => line.startsWith('test ')).length, 4);
      assert.deepStrictEqual(
        log.filter(line => line.startsWith('leaked')),
        [],
      );
    }),
  );

  it.live('typechecks under a tsconfig that names its own type file, as a Worker has', () =>
    Effect.gen(function* () {
      // The real compiler: only it resolves `types` as it does.
      const tsc = fileURLToPath(new URL('bin/tsc', import.meta.resolve('typescript/package.json')));
      const worker = (text: string) =>
        text
          .replace('(score: number)', '(score: Env["SCORE"])')
          .replace('TYPE_ERROR', "' + score.gone + '");
      const { server } = yield* runGenerate({
        base: {
          'worker/tsconfig.json':
            '{ "files": [], "references": [{ "path": "./tsconfig.worker.json" }] }',
          'worker/tsconfig.worker.json': JSON.stringify({
            compilerOptions: {
              composite: true,
              strict: true,
              types: ['./worker-configuration.d.ts'],
            },
            include: ['src', 'worker-configuration.d.ts'],
          }),
          'worker/worker-configuration.d.ts': 'interface Env { SCORE: number }\n',
        },
        change: { 'worker/src/grade.ts': `// Grades.\n${worker(TYPED_FUNCTION)}\n` },
        config: {
          install: `mkdir -p node_modules/.bin && printf '#!/bin/sh\\nexec node "${tsc}" "$@"\\n' > node_modules/.bin/tsc && chmod +x node_modules/.bin/tsc`,
          test: 'true',
        },
        replies: [
          answer(
            TYPED_CARDS.map(typed => ({ ...typed, after: worker(typed.after) })),
            { file: 'worker/src/grade.ts', text: worker(TYPED_FUNCTION) },
          ),
        ],
      });
      assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds/skip'), []);
      const [round] = server.bodiesOf('POST /api/ci/rounds');
      assert.deepStrictEqual(
        Object(round).round.cards.map(({ operation }: { operation: string }) => operation),
        ['Operation first', 'Operation second', 'Operation third'],
      );
    }),
  );

  it.live("hands the compiler's errors back when the function doesn't typecheck on its own", () =>
    Effect.gen(function* () {
      const incomplete = answer(TYPED_CARDS, TYPED_TARGET).replace(
        '"imports":[]',
        '"imports":["import MISSING from \'./nowhere\';"]',
      );
      const { server, prompts, log } = yield* runGenerate(
        typescriptScenario([incomplete, answer(TYPED_CARDS, TYPED_TARGET)]),
      );
      assert.include(prompts[1]?.prompt ?? '', 'error TS2307: Cannot find it.');
      assert.include(prompts[1]?.prompt ?? '', "at: import MISSING from './nowhere';");
      assert.strictEqual(server.bodiesOf('POST /api/ci/rounds').length, 1);
      assert.strictEqual(log.filter(line => line === 'install').length, 1);
    }),
  );

  it.live('skips the round when the corrected answer is rejected too', () =>
    Effect.gen(function* () {
      const { result, server, prompts, log } = yield* runGenerate({
        replies: ['not json', answer(CARDS, { file: 'README.md' }), answer()],
      });
      assert.strictEqual(result._tag, 'Success');
      assert.strictEqual(prompts.length, 2);
      const [skip] = server.bodiesOf('POST /api/ci/rounds/skip');
      assert.include(Object(skip).reason, "README.md, which the pull request doesn't change");
      assert.deepStrictEqual(log, ['']);
    }),
  );

  it.live('never reads a snippet through a symlink, or from outside the repository', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const badPath of ['../outside-secret.txt', '/etc/hosts']) {
        const outside = yield* runGenerate({
          replies: [answer(), 'x'].map(() =>
            answer(CARDS, {}).replace(
              '"context":[]',
              `"context":[{"file":${JSON.stringify(badPath)},"text":"SECRET_VALUE","symbol":"hosts"}]`,
            ),
          ),
        });
        const [skip] = outside.server.bodiesOf('POST /api/ci/rounds/skip');
        assert.include(Object(skip).reason, 'which is not a text file of this repository');
      }

      // Direct verification on a real sibling file (not a symlink on any OS) and a symlink inside root.
      const dir = yield* fs.makeTempDirectoryScoped();
      const root = path.join(dir, 'repo');
      yield* fs.makeDirectory(root);
      const sibling = path.join(dir, 'outside.txt');
      yield* fs.writeFileString(sibling, 'SECRET_VALUE\n');
      yield* fs.symlink(sibling, path.join(root, 'link.txt'));
      assert.strictEqual((yield* readPlainFile(root, '../outside.txt'))._tag, 'None');
      assert.strictEqual((yield* readPlainFile(root, sibling))._tag, 'None');
      assert.strictEqual((yield* readPlainFile(root, 'link.txt'))._tag, 'None');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('skips a pull request without code before asking the agent', () =>
    Effect.gen(function* () {
      const { server, prompts } = yield* runGenerate({
        base: { '.codetinder/config.json': JSON.stringify(CONFIG) },
        change: {
          '.codetinder/config.json': JSON.stringify(CONFIG),
          'docs/guide.md': '# Guide\n',
        },
      });
      assert.strictEqual(prompts.length, 0);
      const [skip] = server.bodiesOf('POST /api/ci/rounds/skip');
      assert.include(skip, { reason: 'this pull request changes no code' });
    }),
  );

  it.live("blames the job's setup when the install or the untouched tests fail", () =>
    Effect.gen(function* () {
      const install = yield* runGenerate({
        config: { install: 'echo "getaddrinfo ENOTFOUND registry.example.com"; exit 4' },
      });
      const [installSkip] = install.server.bodiesOf('POST /api/ci/rounds/skip');
      assert.deepInclude(Object(installSkip).environment, {
        stage: 'install',
        exitCode: 4,
        diagnosis: { _tag: 'BlockedHosts', hosts: ['registry.example.com'] },
      });

      const tests = yield* runGenerate({ config: { test: 'echo "no database"; exit 1' } });
      const [testsSkip] = tests.server.bodiesOf('POST /api/ci/rounds/skip');
      assert.deepInclude(Object(testsSkip).environment, {
        stage: 'tests',
        outputTail: 'no database',
        command: 'echo "no database"; exit 1',
      });
    }),
  );

  it.live('skips when too few cards pass, with the file put back', () =>
    Effect.gen(function* () {
      const { server, fileAfter } = yield* runGenerate({
        replies: [answer([...CARDS.slice(0, 2), ...CARDS.slice(3), variant('worse', "'BROKEN'")])],
      });
      const [skip] = server.bodiesOf('POST /api/ci/rounds/skip');
      assert.include(Object(skip).reason, 'only 2 card(s) passed');
      assert.strictEqual(fileAfter, FILE);
    }),
  );

  it.live('spends no tokens when codetinder.dev refuses the claim', () =>
    Effect.gen(function* () {
      const refusals = [
        [{ _tag: 'Skip', reason: 'forks get no rounds' }, 'forks get no'],
        [{ _tag: 'Busy' }, 'another run is making'],
        [{ _tag: 'Tried' }, '@codetinder round'],
        [{ _tag: 'HasRound', roundId: ROUND_ID }, ROUND_ID],
        [{ _tag: 'QuotaExceeded', message: 'ten rounds a day' }, 'ten rounds a day'],
      ] as const;
      yield* Effect.forEach(refusals, ([body, expected]) =>
        Effect.gen(function* () {
          const { result, prompts, server, output } = yield* runGenerate({
            respond: route => (route === 'POST /api/ci/claims' ? { body } : undefined),
          });
          assert.strictEqual(result._tag, 'Success');
          assert.strictEqual(prompts.length, 0);
          assert.strictEqual(server.requests.length, 1);
          assert.include(output, expected);
        }),
      );
    }),
  );

  it.live("ends quietly when another run took the claim, which isn't this one's to end", () =>
    Effect.gen(function* () {
      const { result, server } = yield* runGenerate({
        respond: route =>
          route === 'POST /api/ci/rounds'
            ? { status: 409, body: { code: 'ConflictError', message: 'not your claim' } }
            : undefined,
      });
      assert.strictEqual(result._tag, 'Success');
      assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds/skip'), []);
    }),
  );

  it.live('tells the pull request, ends the claim and fails the job when the run breaks', () =>
    Effect.gen(function* () {
      const { result, server } = yield* runGenerate({
        respond: (route, headSha) =>
          route === 'POST /api/ci/claims'
            ? {
                body: {
                  _tag: 'Claimed',
                  prNumber: 7,
                  headSha: headSha.replace(/^.{8}/, '00000000'),
                  baseBranch: 'main',
                  headBranch: 'gone',
                  isFresh: false,
                },
              }
            : undefined,
      });
      assert.strictEqual(result._tag, 'Failure');
      const [skip] = server.bodiesOf('POST /api/ci/rounds/skip');
      assert.include(Object(skip).reason, 'git fetch failed');
    }),
  );

  it.live('fetches a head commit the job did not check out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* makeCheckout({ base: { 'a.js': '1\n' }, change: { 'a.js': '2\n' } });
      // Someone else's clone pushes a commit this checkout has never seen.
      const clone = path.join(path.dirname(root), 'clone');
      const origin = path.join(path.dirname(root), 'origin.git');
      yield* git(path.dirname(root), ['clone', '--quiet', '--branch=feature', origin, clone]);
      const headSha = yield* commitFiles(clone, { 'a.js': '3\n' });
      yield* git(clone, ['push', '--quiet', 'origin', 'feature']);

      yield* checkoutPullRequest({ root, headBranch: 'feature', baseBranch: 'main', headSha });
      assert.strictEqual(yield* fs.readFileString(path.join(root, 'a.js')), '3\n');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live(
    'runs agent-suggested testCommand when config.test is omitted and requires explicit correction when missing or invalid',
    () =>
      Effect.gen(function* () {
        const suggested = `printf "agent %s %s\\n" "\${CODETINDER_TARGET_FILE-unset}" "\${CODETINDER_TARGET_FILES-unset}" >> "$LOG"; ! grep -q BROKEN src/grade.js`;
        const missingFirst = yield* runGenerate({
          config: { test: undefined },
          replies: [answer(), answer(CARDS, {}, { testCommand: suggested })],
        });
        assert.strictEqual(missingFirst.result._tag, 'Success');
        assert.strictEqual(missingFirst.prompts.length, 2);
        assert.include(missingFirst.prompts[0]?.prompt ?? '', 'Targeted test command');
        assert.include(missingFirst.prompts[1]?.prompt ?? '', 'testCommand is required');
        const [created] = missingFirst.server.bodiesOf('POST /api/ci/rounds');
        assert.strictEqual(
          Object(created).testCommand,
          suggested.replaceAll('$LOG', missingFirst.logPath),
        );
        assert.deepStrictEqual(
          Object(created).round.cards.map(({ operation }: { operation: string }) => operation),
          ['Operation first', 'Operation second', 'Operation third'],
        );
        assert.deepStrictEqual(missingFirst.log, [
          'install',
          'agent unset unset',
          'agent unset unset',
          'agent unset unset',
          'agent unset unset',
          'agent unset unset',
        ]);

        const multilineFirst = yield* runGenerate({
          config: { test: undefined },
          replies: [
            answer(CARDS, {}, { testCommand: 'true\necho second' }),
            answer(CARDS, {}, { testCommand: null }),
          ],
        });
        assert.strictEqual(multilineFirst.prompts.length, 2);
        assert.include(multilineFirst.prompts[1]?.prompt ?? '', 'single line');
        const [nullRound] = multilineFirst.server.bodiesOf('POST /api/ci/rounds');
        assert.isFalse(Object.hasOwn(Object(nullRound), 'testCommand'));
        assert.strictEqual(Object(nullRound).round.cards.length, 4);
        assert.deepStrictEqual(multilineFirst.log, ['']);
      }),
  );

  it.live(
    'skips install for a non-TypeScript file when testCommand is null, even if install fails',
    () =>
      Effect.gen(function* () {
        const { result, server, log } = yield* runGenerate({
          config: { install: 'echo install >> "$LOG"; exit 4', test: undefined },
          replies: [answer(CARDS, {}, { testCommand: null })],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds/skip'), []);
        const [created] = server.bodiesOf('POST /api/ci/rounds');
        assert.isFalse(Object.hasOwn(Object(created), 'testCommand'));
        assert.strictEqual(Object(created).round.cards.length, 4);
        assert.deepStrictEqual(log, ['']);
      }),
  );

  it.live(
    'continues untested for a non-TypeScript file when install fails for an agent-suggested testCommand',
    () =>
      Effect.gen(function* () {
        const { result, server, prompts, log, output } = yield* runGenerate({
          config: { install: 'echo install >> "$LOG"; exit 4', test: undefined },
          replies: [answer(CARDS, {}, { testCommand: 'npm test' })],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.strictEqual(prompts.length, 1);
        assert.deepStrictEqual(server.bodiesOf('POST /api/ci/rounds/skip'), []);
        const [created] = server.bodiesOf('POST /api/ci/rounds');
        assert.isFalse(Object.hasOwn(Object(created), 'testCommand'));
        assert.strictEqual(Object(created).round.cards.length, 4);
        assert.deepStrictEqual(log, ['install']);
        assert.include(output, 'Install failed (exit 4); continuing without targeted tests');
      }),
  );

  it.live(
    'retries a failing agent-suggested baseline command once and uses the replacement when it passes',
    () =>
      Effect.gen(function* () {
        const broken = 'echo "bad filter" >> "$LOG"; echo "no such test file"; exit 2';
        const fixed = 'echo "fixed" >> "$LOG"; ! grep -q BROKEN src/grade.js';
        const { result, server, prompts, log, logPath } = yield* runGenerate({
          config: { test: undefined },
          replies: [
            answer(CARDS, {}, { testCommand: broken }),
            JSON.stringify({ testCommand: fixed }),
          ],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.strictEqual(prompts.length, 2);
        assert.strictEqual(prompts[1]?.mode, 'read-only');
        assert.include(prompts[1]?.prompt ?? '', 'exited with code 2');
        assert.include(prompts[1]?.prompt ?? '', 'no such test file');
        const [created] = server.bodiesOf('POST /api/ci/rounds');
        assert.strictEqual(Object(created).testCommand, fixed.replaceAll('$LOG', logPath));
        assert.strictEqual(Object(created).round.cards.length, 3);
        assert.deepStrictEqual(log, [
          'install',
          'bad filter',
          'fixed',
          'fixed',
          'fixed',
          'fixed',
          'fixed',
        ]);
      }),
  );

  it.live(
    'keeps typechecked cards without testCommand when baseline retry fails or returns null',
    () =>
      Effect.gen(function* () {
        const broken = 'echo "fail1" >> "$LOG"; exit 1';
        for (const retryReply of [
          JSON.stringify({ testCommand: 'echo "fail2" >> "$LOG"; exit 1' }),
          JSON.stringify({ testCommand: null }),
          JSON.stringify({ testCommand: broken }),
          'not json',
        ]) {
          const scenario = typescriptScenario([
            answer(TYPED_CARDS, TYPED_TARGET, { testCommand: broken }),
            retryReply,
          ]);
          const { result, server, prompts } = yield* runGenerate({
            ...scenario,
            config: { ...scenario.config, test: undefined },
          });
          assert.strictEqual(result._tag, 'Success');
          assert.strictEqual(prompts.length, 2);
          const [created] = server.bodiesOf('POST /api/ci/rounds');
          assert.isFalse(Object.hasOwn(Object(created), 'testCommand'));
          assert.deepStrictEqual(
            Object(created).round.cards.map(({ operation }: { operation: string }) => operation),
            ['Operation first', 'Operation second', 'Operation third'],
          );
        }
      }),
  );

  it.live('forwards configured acpx settings to generate and test-command retry prompts', () =>
    Effect.gen(function* () {
      const acpx = { model: 'gemini-helium', configOptions: { thought_level: 'xhigh' } };
      const broken = 'echo "bad" >> "$LOG"; exit 2';
      const fixed = 'echo "fixed" >> "$LOG"; ! grep -q BROKEN src/grade.js';
      const { result, prompts, output } = yield* runGenerate({
        config: { test: undefined, acpx },
        replies: [
          answer(CARDS, {}, { testCommand: broken }),
          JSON.stringify({ testCommand: fixed }),
        ],
      });
      assert.strictEqual(result._tag, 'Success');
      assert.strictEqual(prompts.length, 2);
      assert.deepStrictEqual(
        prompts.map(prompt => prompt.acpx),
        [acpx, acpx],
      );
      assert.include(output, 'Asking claude (gemini-helium) for a round on #7');
    }),
  );
});
