import { userError } from '@codetinder/cli-core';
import {
  PROJECT_CONFIG_PATH,
  type RepoPublicKey,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import * as Arr from 'effect/Array';
import * as Console from 'effect/Console';
import * as Prompt from 'effect/cli/Prompt';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Stdio from 'effect/Stdio';
import { connectAgent } from './auth';
import { chooseRemote, findRemote, inspectRemote, isSameRepo, readRemotes } from './remotes';
import { askForRepo, connectWithPastedKey } from './wizard';
import { findWorkingTreeRoot, readWorkingTreePublicKey } from './working-tree';

const LOCAL_KEY_SOURCE = `local ${PROJECT_CONFIG_PATH}`;

/**
 * The GitHub repository to connect an agent to, and the remote of this clone that leads to it,
 * when there is one: only then do this clone's files speak for that repository.
 */
const chooseRepo = Effect.fn('connectAgent.chooseRepo')(function* ({
  repo,
  remoteName,
}: {
  readonly repo: string | undefined;
  readonly remoteName: string | undefined;
}) {
  if (remoteName !== undefined) {
    const { repoFullName } = yield* findRemote(remoteName);
    if (repo !== undefined && repoFullName !== undefined && !isSameRepo(repo, repoFullName)) {
      return yield* userError(`Git remote "${remoteName}" leads to ${repoFullName}, not ${repo}.`);
    }
    return {
      repo:
        repo ??
        repoFullName ??
        (yield* askForRepo(`Which GitHub repository does "${remoteName}" lead to? (owner/repo)`)),
      remoteName,
    };
  }
  const { githubRemotes } = yield* readRemotes();
  if (repo !== undefined) {
    const matching = githubRemotes.find(({ repoFullName }) => isSameRepo(repoFullName, repo));
    return { repo, remoteName: matching?.name };
  }
  if (!Arr.isReadonlyArrayNonEmpty(githubRemotes)) {
    return { repo: yield* askForRepo('GitHub repository (owner/repo)'), remoteName: undefined };
  }
  const { name, repoFullName } = yield* chooseRemote(githubRemotes);
  return { repo: repoFullName, remoteName: name };
});

type KeyCandidate = { readonly publicKey: RepoPublicKey; readonly source: string };

/** The key the repository's fetched default branch has, by the remote of this clone. */
const readRemoteKey = Effect.fn('connectAgent.readRemoteKey')(function* (remoteName: string) {
  const state = yield* inspectRemote(remoteName);
  if (state._tag !== 'Ready') return undefined;
  return { publicKey: state.publicKey, source: state.refLabel } satisfies KeyCandidate;
});

const readLocalKey = Effect.gen(function* () {
  const root = yield* findWorkingTreeRoot;
  if (Option.isNone(root)) return undefined;
  const publicKey = yield* readWorkingTreePublicKey(root.value);
  if (publicKey === undefined) return undefined;
  return { publicKey, source: LOCAL_KEY_SOURCE } satisfies KeyCandidate;
});

/**
 * The key to encrypt with: the default branch's, else the working tree's (a setup that isn't merged
 * yet). When both are there and differ, the developer picks.
 */
const chooseKey = Effect.fn('connectAgent.chooseKey')(function* (remoteName: string) {
  const remoteKey = yield* readRemoteKey(remoteName);
  const localKey = yield* readLocalKey;
  if (remoteKey === undefined || localKey === undefined) return remoteKey ?? localKey;
  if (remoteKey.publicKey === localKey.publicKey) return remoteKey;
  return yield* Prompt.Select<KeyCandidate>({
    message: `${remoteKey.source} and your working tree have different keys. Which should your agent's credential be encrypted with?`,
    choices: [remoteKey, localKey].map(candidate => ({
      title: `${candidate.publicKey} (${candidate.source})`,
      value: candidate,
    })),
  });
});

/** Connects a coding agent: interactive, for a person in their own terminal. */
export const runConnectAgent = Effect.fn('connectAgent.run')(
  function* ({
    repo,
    publicKey,
    remoteName,
  }: {
    readonly repo: string | undefined;
    readonly publicKey: RepoPublicKey | undefined;
    readonly remoteName: string | undefined;
  }) {
    const stdio = yield* Stdio.Stdio;
    if (!(yield* stdio.stdinIsTerminal) || !(yield* stdio.stdoutIsTerminal)) {
      return yield* userError(
        `Connecting a coding agent is interactive: a person runs \`${WIZARD_CONNECT_AGENT_COMMAND}\` in their own terminal, and approves it in their browser.`,
      );
    }
    const target = yield* chooseRepo({ repo, remoteName });
    if (publicKey !== undefined) {
      yield* connectAgent({
        repo: target.repo,
        publicKey,
        publicKeySource: 'passed via --public-key',
      });
      return;
    }
    const key = target.remoteName === undefined ? undefined : yield* chooseKey(target.remoteName);
    if (key === undefined) {
      yield* connectWithPastedKey(target.repo);
      return;
    }
    yield* connectAgent({
      repo: target.repo,
      publicKey: key.publicKey,
      publicKeySource: key.source,
    });
  },
  Effect.catchTag('QuitError', () => Console.log('\nStopped.')),
);
