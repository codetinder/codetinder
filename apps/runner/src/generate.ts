import type { RunIdSchema } from '@codetinder/api';
import type { CiClaimPayload, CiClaimSuccess } from '@codetinder/api/github';
import {
  checkoutPullRequest,
  messageOfCause,
  readPlainFile,
  readPrinciplesDoc,
  readProjectConfig,
  readPullRequestChanges,
  userError,
} from '@codetinder/cli-core';
import {
  type AcpxConfig,
  assignCardIds,
  countEligible,
  decodeGenerateAnswer,
  type EnvironmentFailure,
  freshnessShortfall,
  generateTask,
  isTypeScriptFile,
  locateSnippet,
  MAX_AGENT_TEST_COMMAND_LENGTH,
  MIN_ROUND_CARDS,
  normalizeAgentTestCommand,
  oneLine,
  type ProjectConfig,
  type Question,
  REST_ROUNDS,
  type Round,
  type RoundAnswer,
  type Snippet,
  swapSnippet,
  withinFreshnessBudget,
} from '@codetinder/core';
import * as Cause from 'effect/Cause';
import * as Console from 'effect/Console';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Result from 'effect/Result';
import { AgentDriver } from './agent';
import { resolveAgentTestCommand } from './agent-test-command';
import { accepted, askWithCorrection, type Checked, rejected } from './answer';
import {
  formatInstallSkippedNotice,
  makeProjectChecks,
  PAST_DEADLINE,
  type ProjectChecks,
  STAGE_FAILURE,
} from './project-checks';
import { cardLabel, type FailedCard, type NumberedCard, numberCards, typecheck } from './typecheck';
import { WorkerClient } from './worker-client';
import { makeAgentWorkspace } from './workspace';

/** What the run ends in: a round, none (with why, for the pull request), or a fault of the run's. */
type RoundOutcome =
  | {
      readonly _tag: 'Verified';
      readonly round: Round;
      readonly eligibleCards?: number;
      readonly testCommand?: string;
    }
  | {
      readonly _tag: 'Skipped';
      readonly reason: string;
      readonly environment?: EnvironmentFailure;
    }
  | { readonly _tag: 'Failed'; readonly reason: string };

type Skipped = Extract<RoundOutcome, { readonly _tag: 'Skipped' }>;

const skipped = (reason: string): Skipped => ({ _tag: 'Skipped', reason });

const skippedForEnvironment = (environment: EnvironmentFailure): Skipped => ({
  _tag: 'Skipped',
  reason: STAGE_FAILURE[environment.stage],
  environment,
});

/** How much of the agent's reason for declining a comment keeps. */
const MAX_DECLINE_REASON = 300;

const clip = (text: string, limit = MAX_DECLINE_REASON): string =>
  text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;

const locateInFile = Effect.fn('generate.locateInFile')(function* (root: string, snippet: Snippet) {
  const read = yield* readPlainFile(root, snippet.file);
  if (Option.isNone(read) || read.value._tag === 'NotUtf8') {
    return Result.fail(`not in ${snippet.file}, which is not a text file of this repository`);
  }
  return Result.mapError(locateSnippet(read.value.content, snippet), ({ message }) => message);
});

/** Why the pick fails, if it does: the function and each context snippet, once in its file. */
const checkPick = Effect.fn('generate.checkPick')(function* (root: string, answer: RoundAnswer) {
  const snippets = [
    { label: 'the function', snippet: answer.target },
    ...answer.context.map(snippet => ({ label: snippet.symbol, snippet })),
  ];
  const failures = yield* Effect.forEach(snippets, ({ label, snippet }) =>
    locateInFile(root, snippet).pipe(
      Effect.map(located => (Result.isFailure(located) ? [`${label} is ${located.failure}`] : [])),
    ),
  );
  return failures.flat().at(0);
});

const describeFailedCards = (failedCards: readonly FailedCard[]): string =>
  failedCards
    .map(({ numbered, errors }) => `${cardLabel(numbered)}:\n${errors.join('\n')}`)
    .join('\n\n');

/** An answer whose cards are ready for the tests. */
type Candidate = {
  readonly _tag: 'Candidate';
  readonly answer: RoundAnswer;
  readonly cards: readonly NumberedCard[];
};

/**
 * Checks an answer as far as the agent could correct it: its shape, its quotes of the code, how many
 * of its questions rest, and its types. The tests run after, once the answer stands.
 */
const checkAnswer = Effect.fn('generate.checkAnswer')(function* ({
  root,
  text,
  changedFiles,
  questions,
  checks,
}: {
  readonly root: string;
  readonly text: string;
  readonly changedFiles: ReadonlySet<string>;
  readonly questions: readonly Question[];
  readonly checks: ProjectChecks;
}): Effect.fn.Return<
  Checked<Candidate | Skipped>,
  never,
  Effect.Services<ProjectChecks['install']> | Effect.Services<ReturnType<typeof typecheck>>
> {
  const decoded = decodeGenerateAnswer(text);
  if (Result.isFailure(decoded)) {
    return rejected(
      `the answer is invalid: ${oneLine(decoded.failure.message)}`,
      decoded.failure.message,
    );
  }
  const answer = decoded.success;
  if ('declined' in answer) return accepted(skipped(clip(oneLine(answer.declined))));
  if (!checks.hasConfiguredTest) {
    if (answer.testCommand === undefined) {
      return rejected(
        'testCommand is required when no fixed test command is configured (set it to null if no existing test covers the picked function)',
      );
    }
    const normalized = normalizeAgentTestCommand(answer.testCommand);
    if (normalized._tag === 'Invalid') {
      return rejected(`invalid testCommand: ${normalized.reason}`);
    }
  }
  if (!changedFiles.has(answer.target.file)) {
    return rejected(
      `the function is in ${answer.target.file}, which the pull request doesn't change`,
    );
  }
  const pickFailure = yield* checkPick(root, answer);
  if (pickFailure !== undefined) return rejected(pickFailure);
  yield* Console.log(
    `The agent picked ${answer.target.symbol} in ${answer.target.file}: ${oneLine(answer.reason)}`,
  );

  const { kept } = withinFreshnessBudget(answer.cards, questions);
  if (kept.length < MIN_ROUND_CARDS) {
    return rejected(
      `only ${kept.length} card(s) are left once the questions judged in the project's last ${REST_ROUNDS} judged rounds rest, and a round needs ${MIN_ROUND_CARDS}`,
      freshnessShortfall({ cards: answer.cards, kept, questions }),
    );
  }

  if (isTypeScriptFile(answer.target.file)) {
    const installFailure = yield* checks.install;
    if (installFailure !== undefined) return accepted(skippedForEnvironment(installFailure));
  }

  const typechecked = yield* typecheck(checks.sandbox, answer);
  if (typechecked._tag === 'Skipped') return accepted(skipped(typechecked.reason));
  if (typechecked._tag === 'Rejected') {
    return rejected(typechecked.reason, typechecked.errors.join('\n'));
  }
  if (typechecked._tag === 'Unchecked') {
    yield* Console.log(`Typecheck skipped: ${typechecked.reason}`);
    return accepted({ _tag: 'Candidate', answer, cards: numberCards(answer.cards) });
  }
  yield* Console.log(
    `Typechecked ${answer.cards.length} cards: ${typechecked.cards.length} passed, ${typechecked.failed.length} dropped`,
  );
  if (typechecked.cards.length < MIN_ROUND_CARDS) {
    return rejected(
      `only ${typechecked.cards.length} card(s) passed the typecheck, and a round needs ${MIN_ROUND_CARDS}`,
      describeFailedCards(typechecked.failed),
    );
  }
  return accepted({ _tag: 'Candidate', answer, cards: typechecked.cards });
});

/** Whether the tests pass with the card in its function's place, put back after. */
const passesTests = Effect.fn('generate.passesTests')(function* ({
  root,
  target,
  originalText,
  numbered,
  index,
  total,
  checks,
  agentCommand,
}: {
  readonly root: string;
  readonly target: Snippet;
  readonly originalText: string;
  readonly numbered: NumberedCard;
  readonly index: number;
  readonly total: number;
  readonly checks: ProjectChecks;
  readonly agentCommand?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, target.file);
  const swapped = yield* Effect.fromResult(
    swapSnippet(originalText, target, numbered.card.after),
  ).pipe(Effect.orDie);
  yield* Console.log(`Testing card ${index + 1}/${total} (${oneLine(numbered.card.operation)})…`);
  const { exitCode, timedOut } = yield* Effect.acquireUseRelease(
    fs.writeFileString(file, swapped).pipe(Effect.orDie),
    () => checks.runTests(agentCommand),
    () => fs.writeFileString(file, originalText).pipe(Effect.orDie),
  );
  const status = (() => {
    if (timedOut) return 'timed out';
    if (exitCode === 0) return 'passed';
    return `exit ${exitCode}`;
  })();
  yield* Console.log(`${cardLabel(numbered)}: ${status}`);
  return !timedOut && exitCode === 0;
});

/** Runs configured or agent-suggested tests on the baseline and each card, and builds the round. */
const testCandidate = Effect.fn('generate.testCandidate')(function* ({
  root,
  workspaceDir,
  configuredTest,
  acpx,
  candidate: { answer, cards },
  questions,
  checks,
}: {
  readonly root: string;
  readonly workspaceDir: string;
  readonly configuredTest: string | undefined;
  readonly acpx: AcpxConfig | undefined;
  readonly candidate: Candidate;
  readonly questions: Option.Option<readonly Question[]>;
  readonly checks: ProjectChecks;
}) {
  const { target } = answer;
  const resolveCommand = Effect.gen(function* () {
    if (configuredTest !== undefined) {
      const installFailure = yield* checks.install;
      if (installFailure !== undefined) return Result.fail(skippedForEnvironment(installFailure));
      const baselineFailure = yield* checks.testBaseline();
      if (baselineFailure !== undefined) return Result.fail(skippedForEnvironment(baselineFailure));
      return Result.succeed({
        agentCommand: undefined as string | undefined,
        usedTestCommand: clip(oneLine(configuredTest), MAX_AGENT_TEST_COMMAND_LENGTH) as
          | string
          | undefined,
      });
    }
    const normalized = normalizeAgentTestCommand(answer.testCommand);
    if (normalized._tag !== 'Command') {
      yield* Console.log('No targeted test command suggested; skipping card tests');
      return Result.succeed({
        agentCommand: undefined as string | undefined,
        usedTestCommand: undefined as string | undefined,
      });
    }
    const installFailure = yield* checks.install;
    if (installFailure !== undefined) {
      if (isTypeScriptFile(target.file)) {
        return Result.fail(skippedForEnvironment(installFailure));
      }
      yield* Console.log(formatInstallSkippedNotice(installFailure));
      return Result.succeed({
        agentCommand: undefined as string | undefined,
        usedTestCommand: undefined as string | undefined,
      });
    }
    const resolved = yield* resolveAgentTestCommand({
      cwd: workspaceDir,
      checks,
      initialCommand: normalized.command,
      targetFiles: [target.file],
      ...(acpx !== undefined && { acpx }),
    });
    return Result.succeed({
      agentCommand: resolved,
      usedTestCommand: resolved === undefined ? undefined : oneLine(resolved),
    });
  });

  const commandChoice = yield* resolveCommand;
  if (Result.isFailure(commandChoice)) return commandChoice.failure;
  const { agentCommand, usedTestCommand } = commandChoice.success;

  const passing = yield* Effect.gen(function* () {
    if (usedTestCommand === undefined) return Result.succeed(cards);
    // The text the answer was checked against: an install may reformat or regenerate a file.
    const original = yield* readPlainFile(root, target.file);
    if (Option.isNone(original) || original.value._tag === 'NotUtf8') {
      return Result.fail(skipped(`the install or the tests removed ${target.file}`));
    }
    const originalText = original.value.content;
    if (Result.isFailure(locateSnippet(originalText, target))) {
      return Result.fail(skipped(`the install or the tests changed ${target.file}`));
    }
    const passedCards = yield* Effect.filter(
      cards,
      (numbered, index) =>
        passesTests({
          root,
          target,
          originalText,
          numbered,
          index,
          total: cards.length,
          checks,
          ...(agentCommand !== undefined && { agentCommand }),
        }),
      // One at a time: they share the checkout.
      { concurrency: 1 },
    );
    if (passedCards.length < MIN_ROUND_CARDS) {
      return Result.fail(
        skipped(
          `only ${passedCards.length} card(s) passed the typecheck and tests, and a round needs ${MIN_ROUND_CARDS}`,
        ),
      );
    }
    return Result.succeed(passedCards);
  });
  if (Result.isFailure(passing)) return passing.failure;

  const knownQuestions = Option.getOrElse(questions, () => []);
  // Trimmed only now: a card the tests drop could leave too few where the whole deck had enough.
  const { kept } = withinFreshnessBudget(
    passing.success.map(({ card }) => card),
    knownQuestions,
  );
  if (kept.length < MIN_ROUND_CARDS) {
    const checkKind = usedTestCommand === undefined ? 'passed the typecheck' : 'passed the tests';
    return skipped(
      `only ${kept.length} card(s) that ${checkKind} ask something this repository wasn't just asked, and a round needs ${MIN_ROUND_CARDS}`,
    );
  }
  return {
    _tag: 'Verified',
    round: {
      version: 2,
      target,
      reason: answer.reason,
      context: answer.context,
      imports: answer.imports,
      cards: assignCardIds(kept),
    },
    ...(Option.isSome(questions) && { eligibleCards: countEligible(kept, knownQuestions) }),
    ...(usedTestCommand !== undefined && { testCommand: usedTestCommand }),
  } satisfies RoundOutcome;
});

/** How long the round waits for the questions earlier rounds asked before going on without them. */
const QUESTIONS_TIMEOUT = '20 seconds';

const readQuestions = Effect.gen(function* () {
  const { ci } = yield* WorkerClient;
  const { questions } = yield* ci.questions();
  return questions;
}).pipe(
  Effect.timeout(QUESTIONS_TIMEOUT),
  Effect.tapError(() => Console.log("Couldn't read the questions earlier rounds asked; going on.")),
  Effect.option,
);

/** The principles the cards can test: none while the doc is missing or out of format. */
const readPrinciplesToTest = (root: string) =>
  readPrinciplesDoc(root).pipe(
    Effect.map(doc =>
      Result.isSuccess(doc) && doc.success.current._tag === 'Parsed'
        ? doc.success.current.principles
        : [],
    ),
  );

type Claim = Extract<CiClaimSuccess, { readonly _tag: 'Claimed' }>;

const makeRound = Effect.fn('generate.makeRound')(function* ({
  root,
  claim: { prNumber, headSha, baseBranch },
  config,
}: {
  readonly root: string;
  readonly claim: Claim;
  readonly config: Result.Result<ProjectConfig, string>;
}) {
  if (Result.isFailure(config)) return skipped(config.failure);
  const { diff, files, hasCode } = yield* readPullRequestChanges({ root, baseBranch, headSha });
  if (!hasCode) return skipped('this pull request changes no code');

  const { activeAgent } = yield* AgentDriver;
  const agent = yield* activeAgent();
  const questions = yield* readQuestions;
  const knownQuestions = Option.getOrElse(questions, () => []);
  const workspace = yield* makeAgentWorkspace(root);
  const checks = yield* makeProjectChecks(root, config.success);
  const changedFiles = new Set(files);

  const { acpx } = config.success;
  const agentLabel = acpx?.model === undefined ? agent : `${agent} (${acpx.model})`;
  yield* Console.log(`Asking ${agentLabel} for a round on #${prNumber}`);
  const verdict = yield* askWithCorrection({
    cwd: workspace.dir,
    task: generateTask({
      mergeRequestIid: prNumber,
      diff,
      mergeRequestFiles: files,
      principles: yield* readPrinciplesToTest(root),
      questions: knownQuestions,
      platform: 'github',
      hasConfiguredTest: config.success.test !== undefined,
    }),
    check: text => checkAnswer({ root, text, changedFiles, questions: knownQuestions, checks }),
    ...(acpx !== undefined && { acpx }),
  });
  if (verdict._tag === 'Rejected') return skipped(verdict.reason);
  if (verdict.value._tag === 'Skipped') return verdict.value;
  return yield* testCandidate({
    root,
    workspaceDir: workspace.dir,
    configuredTest: config.success.test,
    acpx,
    candidate: verdict.value,
    questions,
    checks,
  });
}, Effect.scoped);

/** Short of the job's 45 minutes, so a round that runs long still ends in a comment. */
const ROUND_DEADLINE = Duration.minutes(40);

/**
 * Makes the round for the claimed commit and ends the claim, whatever happens: with the round, with
 * why there is none, or, when the job is cancelled, by giving the commit up for another run.
 */
const runClaimed = Effect.fn('generate.runClaimed')(function* ({
  root,
  claim,
  runId,
}: {
  readonly root: string;
  readonly claim: Claim;
  readonly runId: typeof RunIdSchema.Type;
}) {
  const { ci } = yield* WorkerClient;
  const { prNumber, headSha } = claim;
  const claimed = { prNumber, headSha, runId };

  const { config, outcome } = yield* Effect.gen(function* () {
    yield* checkoutPullRequest({ root, ...claim });
    const read = yield* readProjectConfig(root);
    const made: RoundOutcome = yield* makeRound({ root, claim, config: read }).pipe(
      Effect.timeoutOrElse({
        duration: ROUND_DEADLINE,
        orElse: () => Effect.succeed(skippedForEnvironment(PAST_DEADLINE)),
      }),
    );
    return { config: read, outcome: made };
  }).pipe(
    // The run's own boundary: whatever broke it, the pull request hears of it and the claim ends.
    Effect.catchCause(cause => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      const failed: RoundOutcome = { _tag: 'Failed', reason: oneLine(messageOfCause(cause)) };
      return readProjectConfig(root).pipe(Effect.map(read => ({ config: read, outcome: failed })));
    }),
    Effect.onInterrupt(() =>
      ci.endClaim({ payload: claimed }).pipe(Effect.timeout('5 seconds'), Effect.ignore),
    ),
  );
  const tone = Result.match(config, {
    onFailure: () => 'plain' as const,
    onSuccess: ({ tone: configured }) => configured,
  });

  const skip = (reason: string, environment?: EnvironmentFailure) =>
    Console.log(`No round: ${reason}`).pipe(
      Effect.andThen(
        ci.skipRound({
          payload: {
            ...claimed,
            tone,
            reason,
            ...(environment === undefined ? {} : { environment }),
          },
        }),
      ),
    );

  if (outcome._tag === 'Skipped') return yield* skip(outcome.reason, outcome.environment);
  if (outcome._tag === 'Failed') {
    yield* skip(outcome.reason).pipe(Effect.ignore);
    return yield* userError(outcome.reason);
  }

  const { round, eligibleCards, testCommand } = outcome;
  yield* ci
    .createRound({
      payload: {
        ...claimed,
        round,
        tone,
        ...(eligibleCards !== undefined && { eligibleCards }),
        ...(testCommand !== undefined && { testCommand }),
      },
    })
    .pipe(
      Effect.flatMap(({ url }) =>
        Console.log(`Posted a round of ${round.cards.length} cards: ${url}`),
      ),
      Effect.catchTags({
        // Another run took the commit over, so its claim is not this run's to end.
        ConflictError: ({ message }) => Console.log(`The round wasn't stored: ${message}`),
        PayloadTooLargeError: ({ message }) => skip(message),
        RateLimitedError: ({ message }) => skip(message),
      }),
    );
});

/** Why the run has nothing to do, when the claim wasn't given to it. */
const describeRefusal = (refusal: Exclude<CiClaimSuccess, Claim>): string => {
  switch (refusal._tag) {
    case 'Skip':
      return refusal.reason;
    case 'Busy':
      return 'another run is making the round for this commit';
    case 'Tried':
      return 'an earlier run already tried this commit; comment `@codetinder round` to try again';
    case 'HasRound':
      return `this commit already has round ${refusal.roundId}`;
    case 'QuotaExceeded':
      return refusal.message;
  }
};

/** Makes a round for the pull request `request` names, if codetinder.dev gives this run the commit. */
export const generate = Effect.fn('generate.run')(function* ({
  root,
  request,
}: {
  readonly root: string;
  readonly request: Omit<CiClaimPayload, 'runId'>;
}) {
  const { ci } = yield* WorkerClient;
  const runId = crypto.randomUUID();
  const claim = yield* ci.claim({ payload: { ...request, runId } });
  if (claim._tag !== 'Claimed') {
    return yield* Console.log(`No round: ${describeRefusal(claim)}`);
  }
  yield* Console.log(`Claimed #${claim.prNumber} at ${claim.headSha.slice(0, 7)}`);
  yield* runClaimed({ root, claim, runId });
});
