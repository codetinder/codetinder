import type { AskId, RoundId } from '@codetinder/api';
import { CiLearnStartPayloadSchema } from '@codetinder/api/github';
import { git, readWrittenRules } from '@codetinder/cli-core';
import { PRINCIPLES_PATH, renderPrinciplesDoc } from '@codetinder/core';
import { assert, describe, it } from '@effect/vitest';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';
import * as Schema from 'effect/Schema';
import type { AgentPrompt } from './agent';
import { learn } from './learn';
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

const { roundId, askId }: { readonly roundId: RoundId; readonly askId: AskId } = Schema.decodeSync(
  CiLearnStartPayloadSchema,
)({ roundId: 'abcDEF123456', askId: '11111111-2222-3333-4444-555555555555' });

const FUNCTION = `export function grade(score) {
  if (score > 90) {
    return 'A';
  } else {
    return 'B';
  }
}
`;
const REWRITTEN = `export function grade(score) {
  if (score > 90) return 'A';
  return 'B';
}
`;

const ROUND = {
  version: 2,
  target: { file: 'src/grade.js', text: FUNCTION.trimEnd(), symbol: 'grade' },
  reason: 'It branches',
  context: [],
  imports: [],
  cards: [
    {
      id: 'c1',
      operation: 'Replace Nested Conditional with Guard Clauses',
      change: 'Returns early',
      principle: { id: 'guard-clauses', statement: 'Return early.' },
      stance: 'supports',
      kind: 'explore',
      after: REWRITTEN.trimEnd(),
    },
  ],
};

const SWIPES = [
  { userId: 'gh:1', username: 'ada', verdicts: { c1: 'like' }, updatedAt: '2026-01-01T00:00:00Z' },
  { userId: 'gh:2', username: 'lin', verdicts: { c1: 'like' }, updatedAt: '2026-01-01T00:00:00Z' },
];

const LEARNED = {
  operations: [{ op: 'add', id: 'guard-clauses', section: 'General', statement: 'Return early.' }],
  writtenRuleEdits: [
    {
      path: 'AGENTS.md',
      rule: 'Always write an else branch.',
      replacement: 'Return early instead of an else branch.',
      principleId: 'guard-clauses',
    },
  ],
};

const PRINCIPLES_DOC = renderPrinciplesDoc([
  { id: 'guard-clauses', section: 'General', strength: 'tentative', statement: 'Return early.' },
]);

const CONFIG = {
  version: 1,
  // `$LOG` becomes the path of the test's log.
  install: 'echo install >> "$LOG"',
  test: `printf "test %s %s\\n" "\${CODETINDER_TARGET_FILE-unset}" "\${CODETINDER_TARGET_FILES-unset}" >> "$LOG"; if grep -q BROKEN src/grade.js; then echo "grade is broken"; exit 1; fi`,
  proposal: 'pull-request',
  tone: 'plain',
};

type Scenario = {
  readonly base?: RepoFiles;
  readonly change?: RepoFiles;
  readonly config?: object;
  readonly learned?: string;
  /** Extra read-only agent replies after `learnPrinciples` (e.g. baseline test-command retry). */
  readonly readOnlyReplies?: readonly string[];
  /** What the agent does to its copy in each try at the rewrite, by path. */
  readonly rewrites?: readonly RepoFiles[];
  /** Optional reply JSON per rewrite attempt (`$LOG` is expanded to the log file path). */
  readonly rewriteReplies?: readonly string[];
  readonly start?: (headSha: string) => object;
  readonly respond?: (route: string) => ScriptedAnswer | undefined;
};

/** Runs `learn` in a real checkout of `main`, over a scripted server and agent. */
const runLearn = ({
  base = {},
  change = { 'src/grade.js': FUNCTION, 'src/grade.test.js': '// tests\n' },
  config = {},
  learned = JSON.stringify(LEARNED),
  readOnlyReplies = [],
  rewrites = [{ 'src/grade.js': REWRITTEN }],
  rewriteReplies,
  start = () => ({}),
  respond = () => undefined,
}: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const log = path.join(yield* fs.makeTempDirectoryScoped(), 'log');
    yield* fs.writeFileString(log, '');
    const { root, headSha } = yield* makeCheckout({
      base: {
        '.codetinder/config.json': JSON.stringify({ ...CONFIG, ...config }).replaceAll('$LOG', log),
        'AGENTS.md': '# Rules\n\nAlways write an else branch.\n',
        'src/other.js': 'export const other = 1;\n',
        ...base,
      },
      change,
    });
    const server = scriptedServer(({ route }) => {
      const custom = respond(route);
      if (custom !== undefined) return custom;
      if (route === 'POST /api/ci/learn/start') {
        return {
          body: {
            round: ROUND,
            prNumber: 7,
            baseBranch: 'main',
            headBranch: 'feature',
            headSha,
            roundHeadSha: headSha,
            changedFiles: Object.keys(change),
            swipes: SWIPES,
            evidence: [],
            ...start(headSha),
          },
        };
      }
      if (route === 'POST /api/ci/learn/propose') {
        return {
          body: {
            delivery: { _tag: 'PullRequest', number: 8, url: 'https://github.com/o/r/pull/8' },
          },
        };
      }
      return {};
    });
    const copiesSeen: string[] = [];
    let readOnlyTurn = 0;
    const agent = fakeAgent((prompt: AgentPrompt) =>
      Effect.gen(function* () {
        if (prompt.mode === 'read-only') {
          const reply =
            readOnlyTurn === 0 ? learned : (readOnlyReplies[readOnlyTurn - 1] ?? learned);
          readOnlyTurn += 1;
          return reply.replaceAll('$LOG', log);
        }
        const agentFs = yield* FileSystem.FileSystem;
        const turn = copiesSeen.length;
        const observedFile = Object.keys(change)[0] ?? 'src/grade.js';
        copiesSeen.push(yield* agentFs.readFileString(path.join(prompt.cwd, observedFile)));
        yield* Effect.forEach(Object.entries(rewrites[turn] ?? {}), ([file, text]) =>
          agentFs.writeFileString(path.join(prompt.cwd, file), text),
        );
        const customReply = rewriteReplies?.[turn];
        if (customReply !== undefined) return customReply.replaceAll('$LOG', log);
        return `Done.\n{"summary":"Try ${turn + 1}","appliedPrincipleIds":["guard-clauses"]}`;
      }).pipe(Effect.orDie),
    );
    const result = yield* learn({ root, roundId, askId }).pipe(
      Effect.provide(server.layer),
      Effect.provide(agent.layer),
      Effect.result,
    );
    const [proposal] = server.bodiesOf('POST /api/ci/learn/propose');
    return {
      result,
      headSha,
      logPath: log,
      server,
      copiesSeen,
      proposal: Object(proposal),
      hasProposed: proposal !== undefined,
      reports: server.bodiesOf('POST /api/ci/learn/report'),
      prompts: agent.prompts,
      log: (yield* fs.readFileString(log)).trim().split('\n'),
      output: yield* consoleText,
      fileAfter: yield* fs
        .readFileString(path.join(root, 'src/grade.js'))
        .pipe(Effect.orElseSucceed(() => undefined)),
    };
  }).pipe(Effect.scoped, Effect.provide(testLayer()));

/**
 * Squashes the pull request into `main` on `origin`, after a change of someone else's, and deletes
 * its branch. The run's own checkout has none of it.
 */
const mergeOnOrigin = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const origin = (yield* git(root, ['remote', 'get-url', 'origin'])).trim();
  const clone = yield* fs.makeTempDirectoryScoped();
  yield* git(clone, ['clone', '--quiet', origin, '.']);
  const baseSha = (yield* git(clone, ['rev-parse', 'HEAD'])).trim();
  yield* commitFiles(clone, { 'src/theirs.js': 'export const theirs = 1;\n' });
  const commitSha = yield* commitFiles(clone, { 'src/grade.js': FUNCTION });
  yield* git(clone, ['push', '--quiet', 'origin', 'main', ':feature']);
  return { baseSha, commitSha };
});

describe('learn', () => {
  it.live('proposes the principles, the written rule and the tested rewrite of the swipes', () =>
    Effect.gen(function* () {
      const { result, proposal, headSha, log, fileAfter, prompts, reports } = yield* runLearn({});
      assert.strictEqual(result._tag, 'Success');
      assert.deepStrictEqual(proposal, {
        roundId,
        askId,
        headSha,
        tone: 'plain',
        proposalMode: 'pull-request',
        principlesDoc: PRINCIPLES_DOC,
        principles: {
          _tag: 'Learned',
          changes: [
            {
              _tag: 'Added',
              principle: {
                id: 'guard-clauses',
                section: 'General',
                strength: 'tentative',
                statement: 'Return early.',
              },
            },
          ],
        },
        skipped: [],
        writtenRuleUpdates: [{ _tag: 'Updated', edit: LEARNED.writtenRuleEdits[0] }],
        writtenRuleFiles: [
          { path: 'AGENTS.md', content: '# Rules\n\nReturn early instead of an else branch.\n' },
        ],
        rewrite: {
          _tag: 'Applied',
          summary: 'Try 1',
          files: ['src/grade.js'],
          testCommand: proposal.rewrite.testCommand,
        },
        rewrittenFiles: [{ path: 'src/grade.js', content: REWRITTEN }],
      });
      assert.deepStrictEqual(log, ['install', 'test unset unset']);
      assert.strictEqual(fileAfter, FUNCTION);
      assert.deepStrictEqual(reports, []);

      assert.deepStrictEqual(
        prompts.map(({ mode }) => mode),
        ['read-only', 'edit'],
      );
      const [learnPrompt, rewritePrompt] = prompts;
      assert.include(learnPrompt?.prompt ?? '', '### c1: 2 like, 0 dislike');
      // The written rules are in the prompt as text, so the agent never has to open them.
      assert.include(learnPrompt?.prompt ?? '', '```\n# Rules\n\nAlways write an else branch.\n');
      assert.include(rewritePrompt?.prompt ?? '', 'pull request #7');
      assert.notInclude((rewritePrompt?.prompt ?? '').toLowerCase(), 'merge request');
      assert.include(rewritePrompt?.prompt ?? '', 'guard-clauses (tentative): Return early.');
    }),
  );

  it.live('runs optional format before tests and proposes the formatted rewrite', () =>
    Effect.gen(function* () {
      const { result, proposal, log, fileAfter } = yield* runLearn({
        config: {
          format:
            'printf "format %s %s\\n" "$CODETINDER_TARGET_FILE" "$CODETINDER_TARGET_FILES" >> "$LOG"; printf "// formatted\\n" >> src/grade.js',
          test: `printf "test %s\\n" "\${CODETINDER_TARGET_FILES-unset}" >> "$LOG"; grep -q "// formatted" src/grade.js`,
        },
      });
      assert.strictEqual(result._tag, 'Success');
      assert.deepStrictEqual(log, [
        'install',
        'format src/grade.js ["src/grade.js"]',
        'test unset',
      ]);
      assert.deepStrictEqual(proposal.rewrittenFiles, [
        { path: 'src/grade.js', content: `${REWRITTEN}// formatted\n` },
      ]);
      assert.strictEqual(proposal.rewrite._tag, 'Applied');
      assert.strictEqual(fileAfter, FUNCTION);
    }),
  );

  it.live('drops the rewrite cleanly when format fails or times out, keeping principles', () =>
    Effect.gen(function* () {
      const failed = yield* runLearn({
        config: { format: 'echo format >> "$LOG"; exit 2' },
      });
      assert.strictEqual(failed.result._tag, 'Success');
      assert.deepStrictEqual(failed.log, ['install', 'format']);
      assert.deepStrictEqual(failed.proposal.rewrite, {
        _tag: 'Dropped',
        reason: 'the format command failed with exit code 2',
      });
      assert.deepStrictEqual(failed.proposal.rewrittenFiles, []);
      assert.strictEqual(failed.proposal.principlesDoc, PRINCIPLES_DOC);
      assert.strictEqual(failed.fileAfter, FUNCTION);

      const timedOut = yield* runLearn({
        config: { format: 'echo "format timed out" >&2; exit 124' },
      });
      assert.strictEqual(timedOut.result._tag, 'Success');
      assert.deepStrictEqual(timedOut.proposal.rewrite, {
        _tag: 'Dropped',
        reason: 'the format command timed out',
      });
      assert.deepStrictEqual(timedOut.proposal.rewrittenFiles, []);
      assert.strictEqual(timedOut.fileAfter, FUNCTION);
    }),
  );

  it.live('hands a rewrite that fails the tests back once, in the copy it left', () =>
    Effect.gen(function* () {
      const { proposal, copiesSeen, prompts, log } = yield* runLearn({
        rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': REWRITTEN }],
      });
      assert.deepStrictEqual(copiesSeen, [FUNCTION, '// BROKEN\n']);
      assert.include(prompts[2]?.prompt ?? '', 'grade is broken');
      assert.include(proposal.rewrite, { _tag: 'Applied', summary: 'Try 2' });
      assert.deepStrictEqual(proposal.rewrittenFiles, [
        { path: 'src/grade.js', content: REWRITTEN },
      ]);
      assert.strictEqual(log.filter(line => line === 'install').length, 1);
    }),
  );

  it.live('drops a rewrite that fails twice, and still proposes the principles', () =>
    Effect.gen(function* () {
      const { result, proposal, fileAfter } = yield* runLearn({
        rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': '// BROKEN 2\n' }],
      });
      assert.strictEqual(result._tag, 'Success');
      assert.deepStrictEqual(proposal.rewrite, {
        _tag: 'Dropped',
        reason: 'the tests failed on it, twice',
      });
      assert.deepStrictEqual(proposal.rewrittenFiles, []);
      assert.strictEqual(proposal.principlesDoc, PRINCIPLES_DOC);
      assert.strictEqual(fileAfter, FUNCTION);
    }),
  );

  it.live("blames the job's setup when the tests fail without the rewrite too", () =>
    Effect.gen(function* () {
      const { proposal } = yield* runLearn({ config: { test: 'echo "no database"; exit 1' } });
      assert.deepInclude(proposal.rewrite, {
        _tag: 'Dropped',
        reason: 'the tests fail in this job before any change',
      });
      assert.include(proposal.rewrite.environment, { stage: 'tests', outputTail: 'no database' });
    }),
  );

  it.live('proposes only the edits a rewrite may make', () =>
    Effect.gen(function* () {
      const { proposal, output, log } = yield* runLearn({
        rewrites: [
          {
            'src/grade.js': REWRITTEN,
            'src/grade.test.js': '// weakened\n',
            'src/other.js': 'export const other = 2;\n',
            '.codetinder/config.json': JSON.stringify({ ...CONFIG, test: 'true' }),
            'src/new.js': '// new\n',
          },
        ],
      });
      assert.deepStrictEqual(proposal.rewrittenFiles, [
        { path: 'src/grade.js', content: REWRITTEN },
      ]);
      assert.include(output, 'Left out src/grade.test.js: a rewrite may not change it');
      assert.include(output, 'Left out src/new.js: it is a new file');
      assert.deepStrictEqual(log, ['install', 'test unset unset']);
    }),
  );

  it.live('proposes the principles alone when the pull request moved after the round', () =>
    Effect.gen(function* () {
      const { proposal, prompts, log } = yield* runLearn({
        start: () => ({ roundHeadSha: 'b'.repeat(40) }),
      });
      assert.strictEqual(proposal.rewrite.reason, 'new commits were pushed after this round');
      assert.strictEqual(proposal.principlesDoc, PRINCIPLES_DOC);
      assert.strictEqual(prompts.length, 1);
      assert.deepStrictEqual(log, ['']);
    }),
  );

  it.live('finishes without a proposal when the swipes change nothing', () =>
    Effect.gen(function* () {
      const { result, hasProposed, reports } = yield* runLearn({
        base: { [PRINCIPLES_PATH]: PRINCIPLES_DOC },
        learned: '{"operations":[],"writtenRuleEdits":[]}',
        rewrites: [{}],
      });
      assert.strictEqual(result._tag, 'Success');
      assert.isFalse(hasProposed);
      assert.strictEqual(reports.length, 1);
      assert.include(reports[0], { roundId, askId, outcome: 'Finished' });
    }),
  );

  it.live('never puts a symlinked written rule in the prompt, or edits it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const secret = path.join(yield* fs.makeTempDirectoryScoped(), 'secret');
      yield* fs.writeFileString(secret, 'machine secret. Always write an else branch.');
      const { root } = yield* makeCheckout({ base: { 'AGENTS.md': '# Rules\n' }, change: {} });
      yield* fs.symlink(secret, path.join(root, 'CLAUDE.md'));
      assert.deepStrictEqual([...(yield* readWrittenRules(root)).keys()], ['AGENTS.md']);
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live('reports a failure and fails the job when the agent gives no usable answer', () =>
    Effect.gen(function* () {
      const { result, hasProposed, reports, prompts } = yield* runLearn({ learned: 'sorry' });
      assert.strictEqual(result._tag, 'Failure');
      assert.isFalse(hasProposed);
      assert.strictEqual(prompts.length, 2);
      assert.include(reports[0], { roundId, askId, outcome: 'Failed' });
    }),
  );

  it.live('learns again from the merged code when the pull request is merged under it', () =>
    Effect.gen(function* () {
      const { root, headSha } = yield* makeCheckout({
        base: {
          '.codetinder/config.json': JSON.stringify({ ...CONFIG, install: 'true', test: 'true' }),
          'AGENTS.md': '# Rules\n\nAlways write an else branch.\n',
        },
        change: { 'src/grade.js': FUNCTION },
      });
      const { baseSha, commitSha } = yield* mergeOnOrigin(root);
      const open = { headBranch: 'feature', headSha, roundHeadSha: headSha };
      const merged = {
        headBranch: 'main',
        headSha: commitSha,
        roundHeadSha: commitSha,
        baseSha,
      };
      const server = scriptedServer(({ route, body }) => {
        if (route === 'POST /api/ci/learn/start') {
          return {
            body: {
              round: ROUND,
              prNumber: 7,
              baseBranch: 'main',
              changedFiles: ['src/grade.js'],
              swipes: SWIPES,
              evidence: [],
              ...(server.bodiesOf(route).length === 1 ? open : merged),
            },
          };
        }
        if (Object(body).headSha === headSha) {
          return {
            status: 409,
            body: { code: 'ConflictError', reason: 'PullRequestMerged', message: 'Merged.' },
          };
        }
        return {
          body: {
            delivery: { _tag: 'PullRequest', number: 8, url: 'https://github.com/o/r/pull/8' },
          },
        };
      });
      const agent = fakeAgent(prompt =>
        Effect.gen(function* () {
          if (prompt.mode === 'read-only') return JSON.stringify(LEARNED);
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${prompt.cwd}/src/grade.js`, REWRITTEN);
          return '{"summary":"Returns early","appliedPrincipleIds":["guard-clauses"]}';
        }).pipe(Effect.orDie),
      );
      yield* learn({ root, roundId, askId }).pipe(
        Effect.provide(server.layer),
        Effect.provide(agent.layer),
      );

      const proposals = server.bodiesOf('POST /api/ci/learn/propose').map(body => Object(body));
      assert.deepStrictEqual(
        proposals.map(proposal => proposal.headSha),
        [headSha, commitSha],
      );
      assert.deepStrictEqual(proposals[1].rewrittenFiles, [
        { path: 'src/grade.js', content: REWRITTEN },
      ]);
      assert.deepStrictEqual(server.bodiesOf('POST /api/ci/learn/report'), []);
      // The change is in `main` by then, so the agent is shown it against what `main` was before.
      const rewritePrompt = agent.prompts.at(-1)?.prompt ?? '';
      assert.include(rewritePrompt, '+export function grade(score)');
      assert.notInclude(rewritePrompt, 'theirs');
    }).pipe(Effect.scoped, Effect.provide(testLayer())),
  );

  it.live("reports nothing about an ask that isn't this run's", () =>
    Effect.gen(function* () {
      const { result, reports, prompts } = yield* runLearn({
        respond: route =>
          route === 'POST /api/ci/learn/start'
            ? { status: 409, body: { code: 'ConflictError', message: 'a newer ask replaced it' } }
            : undefined,
      });
      assert.strictEqual(result._tag, 'Failure');
      assert.deepStrictEqual(reports, []);
      assert.strictEqual(prompts.length, 0);
    }),
  );

  it.live(
    'runs agent-suggested testCommand on rewrite when config.test is omitted and skips target-file env vars',
    () =>
      Effect.gen(function* () {
        const command = `printf "agent %s %s\\n" "\${CODETINDER_TARGET_FILE-unset}" "\${CODETINDER_TARGET_FILES-unset}" >> "$LOG"; ! grep -q BROKEN src/grade.js`;
        const { result, proposal, log, logPath, prompts } = yield* runLearn({
          config: { test: undefined },
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: command,
            }),
          ],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.include(prompts[1]?.prompt ?? '', 'Targeted test command');
        assert.deepStrictEqual(log, ['install', 'agent unset unset', 'agent unset unset']);
        assert.deepStrictEqual(proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Returns early',
          files: ['src/grade.js'],
          testCommand: command.replaceAll('$LOG', logPath),
        });
      }),
  );

  it.live(
    'skips install when config.test is omitted, no format is configured, and agent returns null',
    () =>
      Effect.gen(function* () {
        const withoutFormat = yield* runLearn({
          config: { test: undefined },
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: null,
            }),
          ],
        });
        assert.strictEqual(withoutFormat.result._tag, 'Success');
        assert.deepStrictEqual(withoutFormat.log, ['']);
        assert.deepStrictEqual(withoutFormat.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Returns early',
          files: ['src/grade.js'],
        });
        assert.isFalse(Object.hasOwn(withoutFormat.proposal.rewrite, 'testCommand'));

        const withFormat = yield* runLearn({
          config: {
            test: undefined,
            format:
              'printf "format %s\\n" "$CODETINDER_TARGET_FILE" >> "$LOG"; printf "// formatted\\n" >> src/grade.js',
          },
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: null,
            }),
          ],
        });
        assert.strictEqual(withFormat.result._tag, 'Success');
        assert.deepStrictEqual(withFormat.log, ['install', 'format src/grade.js']);
        assert.isFalse(Object.hasOwn(withFormat.proposal.rewrite, 'testCommand'));
        assert.deepStrictEqual(withFormat.proposal.rewrittenFiles, [
          { path: 'src/grade.js', content: `${REWRITTEN}// formatted\n` },
        ]);
      }),
  );

  it.live(
    'retries rewrite once when agent testCommand fails on rewrite but passes on baseline, carrying the command forward',
    () =>
      Effect.gen(function* () {
        const command =
          'echo "check" >> "$LOG"; if grep -q BROKEN src/grade.js; then echo "broke grade"; exit 1; fi';
        const fixed = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Try 1',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: command,
            }),
            // Omitting/nulling testCommand on retry must still verify against the working command.
            JSON.stringify({
              summary: 'Try 2',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: null,
            }),
          ],
        });
        assert.strictEqual(fixed.result._tag, 'Success');
        assert.deepStrictEqual(fixed.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Try 2',
          files: ['src/grade.js'],
          testCommand: command.replaceAll('$LOG', fixed.logPath),
        });
        assert.include(fixed.prompts[2]?.prompt ?? '', 'broke grade');

        const stillBroken = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': '// BROKEN 2\n' }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Try 1',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: command,
            }),
            JSON.stringify({
              summary: 'Try 2',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: null,
            }),
          ],
        });
        assert.strictEqual(stillBroken.result._tag, 'Success');
        assert.deepStrictEqual(stillBroken.proposal.rewrite, {
          _tag: 'Dropped',
          reason: 'the tests failed on it, twice',
        });
        assert.deepStrictEqual(stillBroken.proposal.rewrittenFiles, []);
        assert.strictEqual(stillBroken.fileAfter, FUNCTION);
      }),
  );

  it.live(
    'retries a broken baseline testCommand once on rewrite, validating with the fix or accepting without testCommand',
    () =>
      Effect.gen(function* () {
        const badCommand = 'echo "bad" >> "$LOG"; echo "unknown flag"; exit 2';
        const goodCommand = 'echo "good" >> "$LOG"; ! grep -q BROKEN src/grade.js';

        const validated = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: badCommand,
            }),
          ],
          readOnlyReplies: [JSON.stringify({ testCommand: goodCommand })],
        });
        assert.strictEqual(validated.result._tag, 'Success');
        assert.deepStrictEqual(
          validated.prompts.map(({ mode }) => mode),
          ['read-only', 'edit', 'read-only'],
        );
        assert.deepStrictEqual(validated.log, ['install', 'bad', 'good', 'good']);
        assert.deepStrictEqual(validated.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Returns early',
          files: ['src/grade.js'],
          testCommand: goodCommand.replaceAll('$LOG', validated.logPath),
        });

        const acceptedWithoutTests = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: badCommand,
            }),
          ],
          readOnlyReplies: [JSON.stringify({ testCommand: null })],
        });
        assert.strictEqual(acceptedWithoutTests.result._tag, 'Success');
        assert.deepStrictEqual(acceptedWithoutTests.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Returns early',
          files: ['src/grade.js'],
        });
        assert.isFalse(Object.hasOwn(acceptedWithoutTests.proposal.rewrite, 'testCommand'));
        assert.deepStrictEqual(acceptedWithoutTests.proposal.rewrittenFiles, [
          { path: 'src/grade.js', content: REWRITTEN },
        ]);

        // Corrected command passes baseline but catches a real bug in the rewrite -> 1 rewrite retry.
        const correctedCatchesBug = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Try 1',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: badCommand,
            }),
            JSON.stringify({
              summary: 'Try 2',
              appliedPrincipleIds: ['guard-clauses'],
            }),
          ],
          readOnlyReplies: [JSON.stringify({ testCommand: goodCommand })],
        });
        assert.strictEqual(correctedCatchesBug.result._tag, 'Success');
        assert.deepStrictEqual(correctedCatchesBug.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Try 2',
          files: ['src/grade.js'],
          testCommand: goodCommand.replaceAll('$LOG', correctedCatchesBug.logPath),
        });
      }),
  );

  it.live(
    'keeps verifying the rewrite retry against the baseline-verified command even if the retry proposes another',
    () =>
      Effect.gen(function* () {
        const workingCommand = 'echo "ok" >> "$LOG"; ! grep -q BROKEN src/grade.js';
        const weakerRetryCommand = 'echo "bypass" >> "$LOG"; true';
        const { result, proposal, log } = yield* runLearn({
          config: { test: undefined },
          rewrites: [{ 'src/grade.js': '// BROKEN\n' }, { 'src/grade.js': '// STILL BROKEN\n' }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Try 1',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: workingCommand,
            }),
            JSON.stringify({
              summary: 'Try 2',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: weakerRetryCommand,
            }),
          ],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.deepStrictEqual(proposal.rewrite, {
          _tag: 'Dropped',
          reason: 'the tests failed on it, twice',
        });
        assert.notInclude(log, 'bypass');
      }),
  );

  it.live('rejects a rewrite-only command that fails on the clean unmodified baseline', () =>
    Effect.gen(function* () {
      const rewriteOnlyCommand = 'grep -q "REWRITE_MARKER" src/grade.js';
      const { result, proposal } = yield* runLearn({
        config: { test: undefined },
        rewrites: [{ 'src/grade.js': `${REWRITTEN}// REWRITE_MARKER\n` }],
        rewriteReplies: [
          JSON.stringify({
            summary: 'Adds marker',
            appliedPrincipleIds: ['guard-clauses'],
            testCommand: rewriteOnlyCommand,
          }),
        ],
        readOnlyReplies: [JSON.stringify({ testCommand: null })],
      });
      assert.strictEqual(result._tag, 'Success');
      assert.deepStrictEqual(proposal.rewrite, {
        _tag: 'Applied',
        summary: 'Adds marker',
        files: ['src/grade.js'],
      });
      assert.isFalse(Object.hasOwn(proposal.rewrite, 'testCommand'));
    }),
  );

  it.live(
    'forwards configured acpx settings to learn, rewrite, and test-command retry prompts',
    () =>
      Effect.gen(function* () {
        const acpx = { model: 'gemini-helium', configOptions: { thought_level: 'xhigh' } };
        const badCommand = 'echo "bad" >> "$LOG"; exit 2';
        const goodCommand = 'echo "good" >> "$LOG"; ! grep -q BROKEN src/grade.js';
        const { result, prompts, output } = yield* runLearn({
          config: { test: undefined, acpx },
          rewrites: [{ 'src/grade.js': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: badCommand,
            }),
          ],
          readOnlyReplies: [JSON.stringify({ testCommand: goodCommand })],
        });
        assert.strictEqual(result._tag, 'Success');
        assert.strictEqual(prompts.length, 3);
        assert.deepStrictEqual(
          prompts.map(prompt => prompt.acpx),
          [acpx, acpx, acpx],
        );
        assert.include(output, 'Asking claude (gemini-helium) what 2 developer(s) swiped for');
      }),
  );

  it.live(
    'continues untested when install fails for an agent-suggested test without format on non-TS files, and drops for format or TypeScript',
    () =>
      Effect.gen(function* () {
        const withoutFormat = yield* runLearn({
          config: { test: undefined, install: 'echo install >> "$LOG"; exit 4' },
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: 'npm test',
            }),
          ],
        });
        assert.strictEqual(withoutFormat.result._tag, 'Success');
        assert.strictEqual(withoutFormat.prompts.length, 2);
        assert.deepStrictEqual(withoutFormat.log, ['install']);
        assert.include(
          withoutFormat.output,
          'Install failed (exit 4); continuing without targeted tests',
        );
        assert.deepStrictEqual(withoutFormat.proposal.rewrite, {
          _tag: 'Applied',
          summary: 'Returns early',
          files: ['src/grade.js'],
        });
        assert.isFalse(Object.hasOwn(withoutFormat.proposal.rewrite, 'testCommand'));

        const withFormat = yield* runLearn({
          config: {
            test: undefined,
            format: 'echo format >> "$LOG"',
            install: 'echo install >> "$LOG"; exit 4',
          },
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: 'npm test',
            }),
          ],
        });
        assert.strictEqual(withFormat.result._tag, 'Success');
        assert.deepStrictEqual(withFormat.log, ['install']);
        assert.deepInclude(withFormat.proposal.rewrite, {
          _tag: 'Dropped',
          reason: 'the install command fails in this job before any change',
        });
        assert.deepInclude(withFormat.proposal.rewrite.environment, {
          stage: 'install',
          exitCode: 4,
        });
        assert.deepStrictEqual(withFormat.proposal.rewrittenFiles, []);

        const withTypeScript = yield* runLearn({
          change: { 'src/grade.ts': FUNCTION, 'src/grade.test.ts': '// tests\n' },
          config: { test: undefined, install: 'echo install >> "$LOG"; exit 4' },
          rewrites: [{ 'src/grade.ts': REWRITTEN }],
          rewriteReplies: [
            JSON.stringify({
              summary: 'Returns early',
              appliedPrincipleIds: ['guard-clauses'],
              testCommand: 'npm test',
            }),
          ],
        });
        assert.strictEqual(withTypeScript.result._tag, 'Success');
        assert.deepStrictEqual(withTypeScript.log, ['install']);
        assert.deepInclude(withTypeScript.proposal.rewrite, {
          _tag: 'Dropped',
          reason: 'the install command fails in this job before any change',
        });
        assert.deepInclude(withTypeScript.proposal.rewrite.environment, {
          stage: 'install',
          exitCode: 4,
        });
        assert.deepStrictEqual(withTypeScript.proposal.rewrittenFiles, []);
      }),
  );
});
