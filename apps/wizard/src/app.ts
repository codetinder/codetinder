import { messageOf, userError } from '@codetinder/cli-core';
import { WIZARD_COMMAND } from '@codetinder/core';
import * as CliConfig from 'effect/cli/CliConfig';
import * as CliError from 'effect/cli/CliError';
import * as Command from 'effect/cli/Command';
import * as GlobalFlag from 'effect/cli/GlobalFlag';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import { CliAuthBrowserOpener, CliAuthClient } from './approval';
import { Clipboard } from './clipboard';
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

export const wizard = Command.make('codetinder-wizard', {}, () =>
  runWizard().pipe(Effect.provide(DeveloperLayer), reportFailure),
).pipe(
  Command.withDescription(
    `Set up CodeTinder on a GitHub repository, connect or switch its coding agent, rotate its encryption key, or remove CodeTinder. Run \`${WIZARD_COMMAND}\` in a terminal, inside a clone of the repository. It asks for everything it needs, and shows each change before making it. https://codetinder.dev`,
  ),
);

/**
 * Only `--help` and `--version` as flags. No request carries trace headers: the wizard exports no
 * traces, so they would only leak to codetinder.dev.
 */
export const WizardLayer = Layer.mergeAll(
  CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
);
