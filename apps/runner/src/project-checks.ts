import {
  type CommandResult,
  makeProjectSandbox,
  projectCommands,
  runProjectCommand,
} from '@codetinder/cli-core';
import { diagnoseFailure, type EnvironmentFailure, type ProjectConfig } from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';

/** What to tell the developer when a stage fails before any change: the job's setup, not the code. */
export const STAGE_FAILURE: Readonly<Record<EnvironmentFailure['stage'], string>> = {
  install: 'the install command fails in this job before any change',
  tests: 'the tests fail in this job before any change',
};

export const formatInstallSkippedNotice = ({ exitCode, diagnosis }: EnvironmentFailure): string => {
  if (exitCode !== undefined) {
    return `Install failed (exit ${exitCode}); continuing without targeted tests`;
  }
  const outcome = diagnosis._tag === 'TimedOut' ? 'timed out' : 'failed';
  return `Install ${outcome}; continuing without targeted tests`;
};

/** A check stopped at its deadline. Mostly the tests running long; close enough to say so. */
export const PAST_DEADLINE: EnvironmentFailure = {
  stage: 'tests',
  diagnosis: { _tag: 'TimedOut' },
  outputTail: '',
};

/** Caps a single formatter invocation so a hung formatter drops the rewrite without eating the job. */
export const FORMAT_TIMEOUT = Duration.minutes(5);

/** Caps each agent-suggested test invocation to guard against watch mode or hanging runners. */
export const AGENT_TEST_TIMEOUT = Duration.minutes(5);

export type TestRunResult = CommandResult & { readonly timedOut: boolean };

/**
 * The project's install, optional test, and optional format commands over one sandbox. `install`
 * runs once however often it is asked for, and yields how it failed, if it did.
 */
export const makeProjectChecks = Effect.fn('projectChecks.make')(function* (
  root: string,
  config: ProjectConfig,
) {
  const sandbox = yield* makeProjectSandbox(root);
  const commands = yield* projectCommands(root, config);
  const configuredTest = config.test;
  const pinnedConfiguredTest = commands.test;

  const failureOf = (
    stage: EnvironmentFailure['stage'],
    command: string,
    { exitCode, outputTail, timedOut }: TestRunResult,
  ): EnvironmentFailure | undefined => {
    if (!timedOut && exitCode === 0) return undefined;
    return {
      stage,
      diagnosis: timedOut ? { _tag: 'TimedOut' } : diagnoseFailure(outputTail),
      outputTail,
      command,
      ...(!timedOut && { exitCode }),
    };
  };

  const runTests = (agentCommand?: string) => {
    if (pinnedConfiguredTest !== undefined) {
      return runProjectCommand({ sandbox, command: pinnedConfiguredTest }).pipe(
        Effect.map((commandResult): TestRunResult => ({ ...commandResult, timedOut: false })),
      );
    }
    if (agentCommand === undefined) {
      return Effect.die(
        new Error('runTests called without a configured or agent-suggested test command'),
      );
    }
    return runProjectCommand({ sandbox, command: commands.pin(agentCommand) }).pipe(
      Effect.map((commandResult): TestRunResult => ({ ...commandResult, timedOut: false })),
      Effect.timeoutOrElse({
        duration: AGENT_TEST_TIMEOUT,
        orElse: (): Effect.Effect<TestRunResult> =>
          Effect.succeed({ exitCode: 124, outputTail: '', timedOut: true }),
      }),
    );
  };

  const formatCommand = commands.format;
  const runFormat =
    formatCommand === undefined
      ? undefined
      : (targetFiles: readonly string[]) =>
          runProjectCommand({ sandbox, command: formatCommand, targetFiles }).pipe(
            Effect.timeout(FORMAT_TIMEOUT),
            Effect.option,
          );

  const install = yield* Effect.cached(
    Console.log(`Installing: ${config.install}`).pipe(
      Effect.andThen(runProjectCommand({ sandbox, command: commands.install })),
      Effect.map(commandResult =>
        failureOf('install', config.install, { ...commandResult, timedOut: false }),
      ),
    ),
  );

  const testBaseline = (agentCommand?: string) => {
    const displayCommand = configuredTest ?? agentCommand;
    if (displayCommand === undefined) {
      return Effect.die(
        new Error('testBaseline called without a configured or agent-suggested test command'),
      );
    }
    return Console.log(`Testing the code as it is: ${displayCommand}`).pipe(
      Effect.andThen(runTests(agentCommand)),
      Effect.map(testResult => failureOf('tests', displayCommand, testResult)),
    );
  };

  return {
    sandbox,
    hasConfiguredTest: configuredTest !== undefined,
    install,
    runTests,
    runFormat,
    /** The tests on the code as it is now, no change made: how they failed, if they did. */
    testBaseline,
  };
});

export type ProjectChecks = Effect.Success<ReturnType<typeof makeProjectChecks>>;
