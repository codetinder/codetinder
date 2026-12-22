import {
  type AcpxConfig,
  type EnvironmentFailure,
  normalizeAgentTestCommand,
  oneLine,
  renderTask,
  TestCommandAnswerSchema,
  testCommandRetryTask,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { AgentDriver } from './agent';
import { AGENT_TIMEOUT, extractJson, promptFor } from './answer';
import type { ProjectChecks } from './project-checks';

const isBaselineTimedOut = ({ diagnosis, exitCode }: EnvironmentFailure): boolean =>
  diagnosis._tag === 'TimedOut' && exitCode === undefined;

/**
 * Given a suggested test command that failed on the unmodified baseline, asks the agent once for a
 * replacement and checks it on the baseline. Returns `undefined` when no passing command is found
 * so the caller can continue without targeted tests.
 */
const retryAgentTestCommand = Effect.fn('agentTestCommand.retry')(function* ({
  cwd,
  checks,
  failedCommand,
  baselineFailure,
  targetFiles,
  acpx,
}: {
  readonly cwd: string;
  readonly checks: ProjectChecks;
  readonly failedCommand: string;
  readonly baselineFailure: EnvironmentFailure;
  readonly targetFiles: readonly string[];
  readonly acpx?: AcpxConfig;
}): Effect.fn.Return<
  string | undefined,
  never,
  AgentDriver | Effect.Services<ReturnType<ProjectChecks['testBaseline']>>
> {
  const timedOut = isBaselineTimedOut(baselineFailure);
  const exitCode = baselineFailure.exitCode ?? 124;
  yield* Console.log(
    `Suggested test command failed on baseline (${timedOut ? 'timed out' : `exit ${exitCode}`}): ${oneLine(failedCommand)}; asking the agent once for a fix`,
  );
  const driver = yield* AgentDriver;
  const task = testCommandRetryTask({
    failedCommand,
    exitCode,
    timedOut,
    outputTail: baselineFailure.outputTail,
    targetFiles,
    platform: 'github',
  });
  const reply = yield* driver
    .runPrompt({
      cwd,
      prompt: promptFor(renderTask(task)),
      mode: 'read-only',
      timeout: AGENT_TIMEOUT,
      ...(acpx !== undefined && { acpx }),
    })
    .pipe(Effect.result);
  if (Result.isFailure(reply)) {
    yield* Console.log(
      `Couldn't get a replacement test command (${oneLine(reply.failure.message)}); continuing without targeted tests`,
    );
    return undefined;
  }
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(TestCommandAnswerSchema))(
    extractJson(reply.success),
  );
  if (Option.isNone(decoded)) {
    yield* Console.log(
      "Agent's replacement test command was not valid JSON matching the schema; continuing without targeted tests",
    );
    return undefined;
  }
  const normalized = normalizeAgentTestCommand(decoded.value.testCommand);
  if (normalized._tag === 'None') {
    yield* Console.log(
      'Agent returned no replacement test command; continuing without targeted tests',
    );
    return undefined;
  }
  if (normalized._tag === 'Invalid') {
    yield* Console.log(
      `Ignoring invalid replacement test command (${normalized.reason}); continuing without targeted tests`,
    );
    return undefined;
  }
  if (normalized.command === failedCommand) {
    yield* Console.log(
      'Agent repeated the same failing test command; continuing without targeted tests',
    );
    return undefined;
  }
  const retryFailure = yield* checks.testBaseline(normalized.command);
  if (retryFailure !== undefined) {
    const label = isBaselineTimedOut(retryFailure)
      ? 'timed out'
      : `exit ${retryFailure.exitCode ?? 1}`;
    yield* Console.log(
      `Replacement test command also failed on baseline (${label}); continuing without targeted tests`,
    );
    return undefined;
  }
  return normalized.command;
});

/** Runs `initialCommand` on the unmodified baseline and retries once via the agent if it fails. */
export const resolveAgentTestCommand = Effect.fn('agentTestCommand.resolve')(function* ({
  cwd,
  checks,
  initialCommand,
  targetFiles,
  acpx,
}: {
  readonly cwd: string;
  readonly checks: ProjectChecks;
  readonly initialCommand: string;
  readonly targetFiles: readonly string[];
  readonly acpx?: AcpxConfig;
}) {
  const baselineFailure = yield* checks.testBaseline(initialCommand);
  if (baselineFailure === undefined) return initialCommand;
  return yield* retryAgentTestCommand({
    cwd,
    checks,
    failedCommand: initialCommand,
    baselineFailure,
    targetFiles,
    ...(acpx !== undefined && { acpx }),
  });
});
