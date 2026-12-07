import { messageOf, userError } from '@codetinder/cli-core';
import {
  CODETINDER_INSTALL_GUIDE_URL,
  RepoPublicKeySchema,
  WIZARD_COMMAND,
} from '@codetinder/core';
import * as CliConfig from 'effect/cli/CliConfig';
import * as CliError from 'effect/cli/CliError';
import * as Command from 'effect/cli/Command';
import * as Flag from 'effect/cli/Flag';
import * as GlobalFlag from 'effect/cli/GlobalFlag';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { CliAuthBrowserOpener, CliAuthClient } from './approval';
import { Clipboard } from './clipboard';
import { runConnectAgent } from './connect-agent';
import { printInit } from './init';
import { parseRepo } from './remotes';
import { runStatus } from './status';
import { runWizard } from './wizard';

/** What the wizard needs of the developer's computer and of codetinder.dev. */
const DeveloperLayer = Layer.mergeAll(
  CliAuthClient.layer,
  CliAuthBrowserOpener.layer,
  Clipboard.layer,
);

/** Any failure as the command's one error line. */
const reportFailure = Effect.mapError((error: unknown) =>
  error instanceof CliError.UserError ? error : userError(messageOf(error)),
);

const jsonFlag = Flag.Boolean('json').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Print JSON instead of text'),
);

const remoteFlag = Flag.String('remote').pipe(
  Flag.withDescription('The git remote of the GitHub repository, when there are several'),
  Flag.optional,
);

const repoFlag = Flag.String('repo').pipe(
  Flag.filterMap(
    text => parseRepo(text.trim()),
    () => 'Expected: owner/repo',
  ),
  Flag.withDescription('The GitHub repository, as owner/repo'),
  Flag.optional,
);

const commandFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.filterMap(
      text => Option.liftPredicate(text.trim(), command => command !== ''),
      () => 'Expected: a command',
    ),
    Flag.withDescription(description),
    Flag.optional,
  );

const status = Command.make('status', { json: jsonFlag, remote: remoteFlag }, ({ json, remote }) =>
  runStatus({ isJson: json, remoteName: Option.getOrUndefined(remote) }).pipe(reportFailure),
).pipe(
  Command.withDescription(
    "Show CodeTinder's state in this repository without changing anything: the GitHub remote, its fetched default branch, the setup files and agent instruction files in the working tree, and whether `gh` is signed in.",
  ),
);

const init = Command.make(
  'init',
  {
    install: commandFlag('install', "The command that installs the project's dependencies"),
    test: commandFlag(
      'test',
      "A fixed command that runs the project's tests (default: the agent picks)",
    ),
    proposal: Flag.Literals('proposal', ['pull-request', 'push']).pipe(
      Flag.withDescription(
        'How CodeTinder delivers a rewrite: a pull request, or a push onto the branch',
      ),
      Flag.optional,
    ),
    tone: Flag.Literals('tone', ['mischievous', 'plain']).pipe(
      Flag.withDescription("The voice of CodeTinder's comments"),
      Flag.optional,
    ),
    remote: remoteFlag,
    repo: repoFlag,
    noKey: Flag.Boolean('no-key').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Don't make the repository's key pair"),
    ),
    force: Flag.Boolean('force').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Replace a workflow that differs from the current one'),
    ),
    json: jsonFlag,
  },
  ({ install, test, proposal, tone, remote, repo, noKey, force, json }) =>
    printInit({
      settings: {
        ...(Option.isSome(install) && { install: install.value }),
        ...(Option.isSome(test) && { test: test.value }),
        ...(Option.isSome(proposal) && { proposal: proposal.value }),
        ...(Option.isSome(tone) && { tone: tone.value }),
      },
      remoteName: Option.getOrUndefined(remote),
      repo: Option.getOrUndefined(repo),
      isKeySkipped: noKey,
      isForced: force,
      isJson: json,
    }).pipe(reportFailure),
).pipe(
  Command.withDescription(
    "Add CodeTinder's workflow, settings and principles document to this working tree, for a coding agent to review and commit. With `gh` signed in, it also makes the repository's key pair and saves the private key as a GitHub Actions secret. It never commits, pushes, or edits agent instruction files.",
  ),
);

const connectAgent = Command.make(
  'connect-agent',
  {
    repo: repoFlag,
    publicKey: Flag.String('public-key').pipe(
      Flag.filterMap(
        text => Schema.decodeOption(RepoPublicKeySchema)(text.trim()),
        () => 'Expected: the publicKey from .codetinder/config.json ("v1." and 43 characters)',
      ),
      Flag.withDescription("The repository's publicKey, when it isn't committed yet"),
      Flag.optional,
    ),
    remote: remoteFlag,
  },
  ({ repo, publicKey, remote }) =>
    runConnectAgent({
      repo: Option.getOrUndefined(repo),
      publicKey: Option.getOrUndefined(publicKey),
      remoteName: Option.getOrUndefined(remote),
    }).pipe(Effect.provide(DeveloperLayer), reportFailure),
).pipe(
  Command.withDescription(
    "Connect a coding agent for CodeTinder to run, interactively, in a person's terminal. The credential is encrypted on this computer with the repository's public key.",
  ),
);

export const wizard = Command.make('codetinder-wizard', {}, () =>
  runWizard().pipe(Effect.provide(DeveloperLayer), reportFailure),
).pipe(
  Command.withDescription(
    `Set up CodeTinder on a GitHub repository, connect or switch its coding agent, rotate its encryption key, or remove CodeTinder. Run \`${WIZARD_COMMAND}\` in a terminal, inside a clone of the repository: it asks for everything it needs, and shows each change before making it. Coding agents use \`status\` and \`init\` instead: ${CODETINDER_INSTALL_GUIDE_URL}`,
  ),
  Command.withSubcommands([status, init, connectAgent]),
);

/**
 * Only `--help` and `--version` as global flags. No request carries trace headers: the wizard
 * exports no traces, so they would only leak to codetinder.dev.
 */
export const WizardLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
);
