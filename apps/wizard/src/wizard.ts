import { developerGit, userError } from '@codetinder/cli-core';
import {
  CODETINDER_GITHUB_APP_URL,
  CODETINDER_INSTALL_GUIDE_URL,
  CODETINDER_WORKFLOW_PATH,
  PROJECT_CONFIG_PATH,
  type RepoPublicKey,
  RepoPublicKeySchema,
  WIZARD_COMMAND,
  WIZARD_CONNECT_AGENT_COMMAND,
  WIZARD_INIT_COMMAND,
  WIZARD_STATUS_COMMAND,
} from '@codetinder/core';
import * as Arr from 'effect/Array';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import * as Stdio from 'effect/Stdio';
import { CliAuthClient } from './approval';
import { connectAgent } from './auth';
import {
  chooseRemote,
  type GitHubRemote,
  type GitRemote,
  inspectRemote,
  parseRemoteUrl,
  parseRepo,
  type RemoteState,
  readRemotes,
} from './remotes';
import { propose, type SetupAction } from './setup';
import { withSpinner } from './spinner';

/** Has the developer pick what to run next, or nothing. */
const choose = Effect.fn('wizard.choose')(function* <A, E, R>(
  message: string,
  choices: readonly { readonly title: string; readonly run: Effect.Effect<A, E, R> }[],
) {
  const run = yield* Prompt.Select<Effect.Effect<A | undefined, E, R>>({
    message,
    choices: [
      ...choices.map(choice => ({ title: choice.title, value: choice.run })),
      { title: 'Quit', value: Effect.as(Console.log('Nothing was changed.'), undefined) },
    ],
  });
  return yield* run;
});

export const askForRepo = (message: string) =>
  Prompt.String({
    message,
    validate: text =>
      Effect.fromOption(Option.orElse(parseRepo(text.trim()), () => parseRemoteUrl(text))).pipe(
        Effect.mapError(() => 'Enter it as owner/repo'),
      ),
  });

export const connectWithPastedKey = Effect.fn('wizard.connectWithPastedKey')(function* (
  repo: string,
) {
  const publicKey = yield* Prompt.String({
    message: `Paste publicKey from ${PROJECT_CONFIG_PATH}`,
    validate: text =>
      Schema.decodeEffect(RepoPublicKeySchema)(text.trim()).pipe(
        Effect.mapError(() => 'Paste the whole key: "v1." and 43 characters, without the quotes'),
      ),
  });
  return yield* connectAgent({ repo, publicKey, publicKeySource: 'pasted' });
});

type PartialState = Extract<RemoteState, { readonly _tag: 'Partial' }>;
type ReadyState = Extract<RemoteState, { readonly _tag: 'Ready' }>;

/** What to do for an agent that isn't connected now, once a key of the repository's is known. */
const describeLater = Effect.fn('wizard.describeLater')(function* ({
  remote: { name, repoFullName },
  publicKey,
  hasNewKey,
  isKeyReplaced,
}: {
  readonly remote: GitHubRemote;
  readonly publicKey: RepoPublicKey;
  readonly hasNewKey: boolean;
  readonly isKeyReplaced: boolean;
}) {
  if (isKeyReplaced) {
    const { origin } = yield* CliAuthClient;
    return `Next: merge the pull request and run \`git fetch ${name}\`, then run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to connect your agent again (or remove the old stored credential on ${origin}/projects/${repoFullName}).`;
  }
  if (hasNewKey) {
    return `Next: run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to connect a coding agent. Until the pull request is merged and fetched (\`git fetch ${name}\`), pass it the repository's public key:\n\n${WIZARD_CONNECT_AGENT_COMMAND} --public-key ${publicKey}`;
  }
  return `Next: run \`${WIZARD_CONNECT_AGENT_COMMAND}\` to connect a coding agent.`;
});

const appInstallReminder = (repo: string) =>
  `Install the CodeTinder GitHub App on ${repo} if it isn't installed yet: ${CODETINDER_GITHUB_APP_URL}`;

/** Proposes a change, and goes on to connect an agent where that is what is next. */
const proposeAndConnect = Effect.fn('wizard.proposeAndConnect')(function* (
  remote: GitHubRemote,
  action: SetupAction,
  { isFirstSetup = false }: { readonly isFirstSetup?: boolean } = {},
) {
  const { name, repoFullName: repo } = remote;
  const outcome = yield* propose(remote, action);
  if (outcome._tag === 'Declined' || action === 'uninstall') return;
  const shouldRemindAppInstall = action === 'setup' && (outcome._tag === 'Pushed' || isFirstSetup);
  if (outcome._tag === 'BranchExists') {
    const isConnected = yield* (() => {
      if (!outcome.hasNewKey) return Effect.succeed(false);
      return Console.log(
        `\nIf ${outcome.branch}'s private key is already saved in GitHub Secrets, you can connect a coding agent before it is merged using the publicKey in:\nhttps://github.com/${repo}/blob/${outcome.branch}/${PROJECT_CONFIG_PATH}\nOtherwise delete that branch with \`git push ${name} --delete ${outcome.branch}\` and run \`${WIZARD_COMMAND}\` again.\n`,
      ).pipe(
        Effect.andThen(
          choose('What next?', [
            {
              title: 'Connect a coding agent now (paste publicKey)',
              run: connectWithPastedKey(repo),
            },
          ]),
        ),
        Effect.map(connected => connected === true),
      );
    })();
    if (shouldRemindAppInstall && !isConnected) {
      yield* Console.log(`\n${appInstallReminder(repo)}`);
    }
    return;
  }
  const { publicKey, hasNewKey, isKeyReplaced, branch, baseBranch } = outcome;
  if (publicKey === undefined) {
    yield* Console.log(
      `\nNext: ${PROJECT_CONFIG_PATH} needs a publicKey before you can connect an agent. Make it a regular file with valid settings, then run \`${WIZARD_COMMAND}\` again.`,
    );
    if (shouldRemindAppInstall) yield* Console.log(`\n${appInstallReminder(repo)}`);
    return;
  }
  // An agent that is connected already stays so through an update.
  if (!(hasNewKey || isFirstSetup)) {
    if (shouldRemindAppInstall) yield* Console.log(`\n${appInstallReminder(repo)}`);
    return;
  }
  if (!(yield* Prompt.Confirm({ message: 'Connect a coding agent now?', initial: true }))) {
    const later = yield* describeLater({ remote, publicKey, hasNewKey, isKeyReplaced });
    yield* Console.log(`\n${later}`);
    if (shouldRemindAppInstall) yield* Console.log(`\n${appInstallReminder(repo)}`);
    return;
  }
  const isConnected = yield* connectAgent({
    repo,
    publicKey,
    publicKeySource: hasNewKey ? `new, on ${branch}` : `${name}/${baseBranch}`,
  });
  if (shouldRemindAppInstall && !isConnected) {
    yield* Console.log(`\n${appInstallReminder(repo)}`);
  }
});

const menuMessage = ({ repoFullName }: GitHubRemote) =>
  `What would you like to do for ${repoFullName}?`;

const pasteKeyChoice = ({ repoFullName }: GitHubRemote) => ({
  title: 'Connect a coding agent (paste publicKey)',
  run: connectWithPastedKey(repoFullName).pipe(Effect.asVoid),
});

const updateChoice = (remote: GitHubRemote) => ({
  title: 'Update workflow and setup files',
  run: proposeAndConnect(remote, 'setup'),
});

const removeChoice = (remote: GitHubRemote) => ({
  title: 'Remove CodeTinder',
  run: proposeAndConnect(remote, 'uninstall'),
});

const PROBLEMS: Readonly<Record<PartialState['problem'], (refLabel: string) => string>> = {
  'no-config': refLabel => `${refLabel} has CodeTinder's workflow, but no ${PROJECT_CONFIG_PATH}.`,
  'invalid-config': refLabel =>
    `${PROJECT_CONFIG_PATH} on ${refLabel} isn't valid, so CodeTinder can't use it. Fix it there, run \`git fetch\`, then run \`${WIZARD_COMMAND}\` again.`,
  'no-key': refLabel =>
    `${PROJECT_CONFIG_PATH} on ${refLabel} has no publicKey, which your agent's credential is encrypted with.`,
};

const offerRepair = (remote: GitHubRemote, { refLabel, problem }: PartialState) =>
  Console.log(`\n${PROBLEMS[problem](refLabel)}\n`).pipe(
    Effect.andThen(
      choose(menuMessage(remote), [
        ...(problem === 'no-key'
          ? [{ title: 'Add repository key', run: proposeAndConnect(remote, 'rotate-key') }]
          : []),
        updateChoice(remote),
        pasteKeyChoice(remote),
        removeChoice(remote),
      ]),
    ),
  );

const offerChanges = Effect.fn('wizard.offerChanges')(function* (
  remote: GitHubRemote,
  { refLabel, publicKey, hasWorkflow }: ReadyState,
) {
  if (!hasWorkflow) {
    yield* Console.log(
      `\n${refLabel} has no ${CODETINDER_WORKFLOW_PATH}, so CodeTinder doesn't run. Update the setup files to add it.\n`,
    );
  }
  yield* choose(menuMessage(remote), [
    {
      title: 'Connect or switch coding agent',
      run: connectAgent({
        repo: remote.repoFullName,
        publicKey,
        publicKeySource: refLabel,
      }).pipe(Effect.asVoid),
    },
    updateChoice(remote),
    { title: 'Rotate encryption key', run: proposeAndConnect(remote, 'rotate-key') },
    removeChoice(remote),
  ]);
});

const continueWith = Effect.fn('wizard.continueWith')(function* (
  remote: GitHubRemote,
  state: Exclude<RemoteState, { readonly _tag: 'NotFetched' }>,
) {
  if (state._tag === 'Partial') return yield* offerRepair(remote, state);
  if (state._tag === 'Ready') return yield* offerChanges(remote, state);
  yield* Console.log(`\n${state.refLabel} doesn't have CodeTinder yet, so let's add it.`);
  yield* proposeAndConnect(remote, 'setup', { isFirstSetup: true });
});

const fetchAndContinue = Effect.fn('wizard.fetchAndContinue')(function* (remote: GitHubRemote) {
  const { name } = remote;
  yield* withSpinner(
    `Fetching ${name}…`,
    Effect.gen(function* () {
      yield* developerGit('.', ['fetch', '--', name]).pipe(
        Effect.mapError(({ message }) =>
          userError(`Couldn't fetch the git remote "${name}":\n\n${message}`),
        ),
      );
      // Keep refs/remotes/<name>/HEAD aligned if the repository uses a non-main or renamed default branch.
      yield* developerGit('.', ['remote', 'set-head', '--', name, '--auto']).pipe(Effect.ignore);
    }),
  );
  const state = yield* inspectRemote(name);
  if (state._tag !== 'NotFetched') return yield* continueWith(remote, state);
  yield* Console.log(`\nGit still doesn't know the default branch of ${name}.\n`);
  yield* choose(menuMessage(remote), unfetchedChoices(remote));
});

/** What can be done for a repository whose default branch isn't here to look at. */
const unfetchedChoices = (remote: GitHubRemote) =>
  [
    {
      title: `Set up CodeTinder on ${remote.repoFullName}`,
      run: proposeAndConnect(remote, 'setup', { isFirstSetup: true }),
    },
    pasteKeyChoice(remote),
  ] as const;

const startInClone = Effect.fn('wizard.startInClone')(function* (remote: GitHubRemote) {
  const { name } = remote;
  const state = yield* inspectRemote(name);
  if (state._tag !== 'NotFetched') return yield* continueWith(remote, state);
  yield* Console.log(`\nThe default branch of ${name} hasn't been fetched here yet.\n`);
  yield* choose(menuMessage(remote), [
    { title: `Fetch ${name} and continue`, run: fetchAndContinue(remote) },
    ...unfetchedChoices(remote),
  ]);
});

const startWithAlias = Effect.fn('wizard.startWithAlias')(function* (
  remotes: Arr.NonEmptyReadonlyArray<GitRemote>,
) {
  const remote =
    remotes.length === 1
      ? remotes[0]
      : yield* Prompt.Select<GitRemote>({
          message: 'Which git remote?',
          // Not its URL, which may hold a token.
          choices: remotes.map(value => ({ title: value.name, value })),
        });
  const repoFullName = yield* askForRepo(
    `Which GitHub repository does "${remote.name}" lead to? (owner/repo)`,
  );
  yield* startInClone({ ...remote, repoFullName });
});

const startElsewhere = Effect.fn('wizard.startElsewhere')(function* (
  otherRemotes: readonly GitRemote[],
) {
  yield* Console.log(
    `\nThere is no github.com remote here. To set CodeTinder up, run \`${WIZARD_COMMAND}\` inside a clone of your GitHub repository.\n`,
  );
  yield* choose('What would you like to do?', [
    {
      title: 'Connect a coding agent (enter repo and public key)',
      run: Effect.flatMap(askForRepo('GitHub repository (owner/repo)'), repo =>
        connectWithPastedKey(repo).pipe(Effect.asVoid),
      ),
    },
    ...(Arr.isReadonlyArrayNonEmpty(otherRemotes)
      ? [
          {
            title: 'Use a git remote with an SSH host alias',
            run: startWithAlias(otherRemotes),
          },
        ]
      : []),
  ]);
});

const NEEDS_TERMINAL = `CodeTinder's setup wizard needs an interactive terminal. Run \`${WIZARD_COMMAND}\` in a terminal.

Without one, as a coding agent, use:
  ${WIZARD_STATUS_COMMAND} [--json]
  ${WIZARD_INIT_COMMAND} [--install <cmd>] [--test <cmd>] [--proposal pull-request|push] [--tone mischievous|plain] [--no-key] [--force] [--json]
Then hand this step to a person, in their terminal:
  ${WIZARD_CONNECT_AGENT_COMMAND}
The whole guide: ${CODETINDER_INSTALL_GUIDE_URL}`;

/** The whole wizard: it looks at where it runs, and asks for the rest. */
export const runWizard = Effect.fn('wizard.run')(
  function* () {
    const stdio = yield* Stdio.Stdio;
    if (!(yield* stdio.stdinIsTerminal) || !(yield* stdio.stdoutIsTerminal)) {
      return yield* userError(NEEDS_TERMINAL);
    }
    const { githubRemotes, otherRemotes } = yield* readRemotes();
    if (!Arr.isReadonlyArrayNonEmpty(githubRemotes)) return yield* startElsewhere(otherRemotes);
    yield* startInClone(yield* chooseRemote(githubRemotes));
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
