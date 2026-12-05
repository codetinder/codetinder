import {
  CiClaimPayloadSchema,
  CiEventSchema,
  CiLearnStartPayloadSchema,
} from '@codetinder/api/github';
import { findRoot, messageOf, userError } from '@codetinder/cli-core';
import * as Console from 'effect/Console';
import * as CliConfig from 'effect/cli/CliConfig';
import * as CliError from 'effect/cli/CliError';
import * as Command from 'effect/cli/Command';
import * as Flag from 'effect/cli/Flag';
import * as GlobalFlag from 'effect/cli/GlobalFlag';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import { AcpxAgentDriver, AgentAuthStore } from './agent';
import { generate } from './generate';
import { readRoundRequest } from './github-event';
import { learn } from './learn';
import { prepare } from './prepare';
import { WorkerClient } from './worker-client';

/** Any failure as the command's one error line. */
const reportFailure = Effect.mapError((error: unknown) =>
  error instanceof CliError.UserError ? error : userError(messageOf(error)),
);

/** A job's agent and its connection to codetinder.dev, where the agent's credential is kept. */
const JobLayer = AcpxAgentDriver.pipe(
  Layer.provide(AgentAuthStore.layerFromWorkerClient),
  Layer.provideMerge(WorkerClient.layer),
);

export const prepareCommand = Command.make('prepare', {}, () =>
  prepare(AgentAuthStore.layerFromWorkerClient.pipe(Layer.provide(WorkerClient.layer))),
).pipe(
  Command.withDescription(
    "Install the connected agent's command-line tool when npm doesn't have it, as for Antigravity. Runs in CodeTinder's GitHub Actions workflow, in a step without CODETINDER_REPO_PRIVATE_KEY. It never fails the job: the step after it reports what is missing.",
  ),
  Command.withShortDescription("Install the connected agent's CLI in a GitHub Actions job"),
);

export const generateCommand = Command.make(
  'generate',
  {
    pr: Flag.Int('pr').pipe(
      Flag.withDescription("The pull request's number; the job's event names it by default"),
      Flag.optional,
    ),
    headSha: Flag.String('head-sha').pipe(
      Flag.withSchema(CiClaimPayloadSchema.fields.headSha.schema),
      Flag.withDescription('The commit to make the round for; the latest by default'),
      Flag.optional,
    ),
    event: Flag.Literals('event', CiEventSchema.literals).pipe(
      Flag.withDescription('What asked for the round; GITHUB_EVENT_NAME by default'),
      Flag.optional,
    ),
    commentId: Flag.Int('comment-id').pipe(
      Flag.withDescription('The comment that asked for the round'),
      Flag.optional,
    ),
  },
  flags =>
    Effect.gen(function* () {
      const request = yield* readRoundRequest(flags);
      if (Option.isNone(request)) {
        return yield* Console.log("No round: the comment isn't an `@codetinder round` command");
      }
      const root = yield* findRoot();
      yield* generate({ root, request: request.value }).pipe(Effect.provide(JobLayer));
    }).pipe(reportFailure),
).pipe(
  Command.withDescription(
    "Make a round of cards for a pull request: your agent picks a function and writes small changes to it, and the ones your project's tests pass on go up to swipe. Runs in CodeTinder's GitHub Actions workflow.",
  ),
  Command.withShortDescription('Make a round of cards for a pull request'),
);

export const learnCommand = Command.make(
  'learn',
  {
    round: Flag.String('round').pipe(
      Flag.withSchema(CiLearnStartPayloadSchema.fields.roundId),
      Flag.withDescription('The id of the round to learn from'),
    ),
    ask: Flag.String('ask').pipe(
      Flag.withSchema(CiLearnStartPayloadSchema.fields.askId),
      Flag.withDescription('The id of the Done press that asked for it'),
    ),
  },
  ({ round: roundId, ask: askId }) =>
    Effect.gen(function* () {
      const root = yield* findRoot();
      yield* learn({ root, roundId, askId }).pipe(Effect.provide(JobLayer));
    }).pipe(reportFailure),
).pipe(
  Command.withDescription(
    "Learn your team's coding principles from a round's swipes, rewrite the pull request's code to follow them, and propose both. Runs in CodeTinder's GitHub Actions workflow when you press Done.",
  ),
  Command.withShortDescription("Learn from a round's swipes and propose the result"),
);

export const cli = Command.make('codetinder-runner').pipe(
  Command.withDescription(
    "CodeTinder's GitHub Actions runner. CodeTinder eases the review bottleneck of agent-written code by sampling it: swipe on small changes to one function of a pull request, and your coding agents learn your taste. https://codetinder.dev",
  ),
  Command.withSubcommands([prepareCommand, generateCommand, learnCommand]),
);

/**
 * Only `--help` and `--version` as global flags. No request carries trace headers: the CLI exports
 * no traces, so they would only leak to GitHub and codetinder.dev.
 */
export const CliLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
);
