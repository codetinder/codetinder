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

/** A check stopped at its deadline. Mostly the tests running long; close enough to say so. */
export const PAST_DEADLINE: EnvironmentFailure = {
  stage: 'tests',
  diagnosis: { _tag: 'TimedOut' },
  outputTail: '',
};

/** Caps a single formatter invocation so a hung formatter drops the rewrite without eating the job. */
export const FORMAT_TIMEOUT = Duration.minutes(5);

/**
 * The project's install, test, and optional format commands, as its config names them, over one
 * sandbox. `install` runs once however often it is asked for, and yields how it failed, if it did.
 */
export const makeProjectChecks = Effect.fn('projectChecks.make')(function* (
  root: string,
  config: ProjectConfig,
) {
  const sandbox = yield* makeProjectSandbox(root);
  const commands = yield* projectCommands(root, config);

  const failureOf = (
    stage: EnvironmentFailure['stage'],
    { exitCode, outputTail }: CommandResult,
  ): EnvironmentFailure | undefined =>
    exitCode === 0
      ? undefined
      : {
          stage,
          diagnosis: diagnoseFailure(outputTail),
          outputTail,
          command: config[stage === 'install' ? 'install' : 'test'],
          exitCode,
        };

  const runTests = (targetFiles: readonly string[]) =>
    runProjectCommand({ sandbox, command: commands.test, targetFiles });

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
      Effect.map(result => failureOf('install', result)),
    ),
  );

  return {
    sandbox,
    install,
    runTests,
    runFormat,
    /** The tests on the code as it is now, no change made: how they failed, if they did. */
    testBaseline: (targetFiles: readonly string[]) =>
      Console.log(`Testing the code as it is: ${config.test}`).pipe(
        Effect.andThen(runTests(targetFiles)),
        Effect.map(result => failureOf('tests', result)),
      ),
  };
});

export type ProjectChecks = Effect.Success<ReturnType<typeof makeProjectChecks>>;
