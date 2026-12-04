import {
  CiClaimPayloadSchema,
  CiEventSchema,
  CiLearnStartPayloadSchema,
} from '@codetinder/api/github';
import { AGENT_NAMES } from '@codetinder/core';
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
import { CliAuthBrowserOpener, CliAuthClient } from './approval';
import { AUTH_MODES, auth } from './auth';
import { findRoot } from './checkout';
import { Clipboard } from './clipboard';
import { generate } from './generate';
import { readRoundRequest } from './github-event';
import { learn } from './learn';
import { prepare } from './prepare';
import { setup } from './setup';
import { messageOf, userError } from './user-error';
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

/** What connecting an agent needs of the developer's computer. */
const DeveloperLayer = Layer.mergeAll(
  CliAuthClient.layer,
  CliAuthBrowserOpener.layer,
  Clipboard.layer,
);

const repoFlag = Flag.String('repo').pipe(
  Flag.withMetavar('owner/repo'),
  Flag.withDescription(
    "The GitHub repository; this directory's git remote on GitHub by default, asking which if there are several",
  ),
  Flag.optional,
);

export const setupCommand = Command.make(
  'setup',
  {
    repo: repoFlag,
    remote: Flag.String('remote').pipe(
      Flag.withMetavar('name'),
      Flag.withDescription('The git remote to clone from and push to'),
      Flag.optional,
    ),
    uninstall: Flag.Boolean('uninstall').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Open a pull request that removes CodeTinder instead'),
    ),
    rotateKey: Flag.Boolean('rotate-key').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Replace the repository's key pair instead: publicKey by pull request, CODETINDER_REPO_PRIVATE_KEY in GitHub Secrets",
      ),
    ),
    skipAuth: Flag.Boolean('skip-auth').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Don't offer to connect a coding agent afterwards"),
    ),
    yes: Flag.Boolean('yes').pipe(
      Flag.withAlias('y'),
      Flag.withDefault(false),
      Flag.withDescription(
        'Push, save the private key and open the pull request without asking first; saving a new key this way needs `gh`',
      ),
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Show what the pull request would change, then stop'),
    ),
  },
  flags => setup(flags).pipe(Effect.provide(DeveloperLayer), reportFailure),
).pipe(
  Command.withDescription(
    "Add CodeTinder to a GitHub repository. It opens a pull request with the GitHub Actions workflow, CodeTinder's settings and an empty principles document, and saves the repository's new private key in GitHub Secrets as CODETINDER_REPO_PRIVATE_KEY. Then it offers to connect your coding agent. The branch is made in a temporary clone and pushed with your own git, so your working tree stays as it is. It shows everything first and asks before it pushes. With --uninstall, the pull request removes the workflow and the settings, and keeps your principles. With --rotate-key, it replaces only the key pair.",
  ),
  Command.withShortDescription('Add CodeTinder to a GitHub repository, or remove it'),
);

export const authCommand = Command.make(
  'auth',
  {
    repo: repoFlag,
    agent: Flag.Literals('agent', AGENT_NAMES).pipe(
      Flag.withDescription('The coding agent CodeTinder runs in GitHub Actions'),
      Flag.optional,
    ),
    mode: Flag.Literals('mode', AUTH_MODES).pipe(
      Flag.withDescription('How the agent signs in: with your subscription, or an API key'),
      Flag.optional,
    ),
    publicKey: Flag.String('public-key').pipe(
      Flag.withMetavar('v1.<key>'),
      Flag.withDescription(
        "The repository's public key to encrypt with; publicKey in this checkout's .codetinder/config.json by default",
      ),
      Flag.optional,
    ),
    yes: Flag.Boolean('yes').pipe(
      Flag.withAlias('y'),
      Flag.withDefault(false),
      Flag.withDescription(
        'Encrypt and upload without asking first; you still approve in your browser',
      ),
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Show what would be uploaded, then stop'),
    ),
  },
  flags => auth(flags).pipe(Effect.provide(DeveloperLayer), reportFailure),
).pipe(
  Command.withDescription(
    "Connect your coding agent to a GitHub repository. Your credential is encrypted on this computer, and codetinder.dev stores only the ciphertext, once you approve it in your browser. It is encrypted with the repository's public key, so only the private key that `setup` saved in GitHub Secrets, CODETINDER_REPO_PRIVATE_KEY, opens it. A subscription signs in again in a temporary home, so your local login stays untouched. An API key comes from stdin, a hidden prompt, or an environment variable such as CODETINDER_ANTHROPIC_API_KEY.",
  ),
  Command.withShortDescription('Connect your coding agent to a GitHub repository'),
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

export const cli = Command.make('codetinder').pipe(
  Command.withDescription(
    'CodeTinder eases the review bottleneck of agent-written code by sampling it: swipe on small changes to one function of a pull request, and your coding agents learn your taste. https://codetinder.dev',
  ),
  Command.withSubcommands([
    setupCommand,
    authCommand,
    prepareCommand,
    generateCommand,
    learnCommand,
  ]),
);

/**
 * Only `--help` and `--version` as global flags. No request carries trace headers: the CLI exports
 * no traces, so they would only leak to GitHub and codetinder.dev.
 */
export const CliLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
);
