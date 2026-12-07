import { decodeProjectConfig, developerGit } from '@codetinder/cli-core';
import { PROJECT_CONFIG_PATH, type RepoPublicKey } from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { type InspectedRepoFile, inspectRepoFile } from './repo-files';

/** The root of the working tree the command runs in; none outside a git repository. */
export const findWorkingTreeRoot = developerGit('.', ['rev-parse', '--show-toplevel']).pipe(
  Effect.map(output => Option.some(output.trim())),
  Effect.orElseSucceed(() => Option.none<string>()),
);

/** What a readable `.codetinder/config.json` holds; none for a file CodeTinder can't read. */
export type ConfigState =
  | { readonly isValid: false }
  | { readonly isValid: true; readonly publicKey: RepoPublicKey | undefined };

export const readConfigState = (file: InspectedRepoFile): ConfigState | undefined => {
  if (file._tag !== 'Text') return undefined;
  const config = decodeProjectConfig(file.content);
  if (Option.isNone(config)) return { isValid: false };
  return { isValid: true, publicKey: config.value.publicKey };
};

/** The working tree's `publicKey`, when it has a valid regular config file with one. */
export const readWorkingTreePublicKey = Effect.fn('workingTree.readPublicKey')(function* (
  root: string,
) {
  const state = readConfigState(yield* inspectRepoFile(root, PROJECT_CONFIG_PATH));
  return state?.isValid === true ? state.publicKey : undefined;
});
