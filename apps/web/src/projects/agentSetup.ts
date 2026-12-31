import type { RepoPrinciplesView, RepoSummary } from '@codetinder/api/github';

/**
 * How much of the agent setup and commands a repo's page shows: open while they are the next thing
 * to do, folded away once an agent is connected and a round has been learned, gone with CodeTinder.
 */
export const agentSetupDisplay = ({
  setupState,
  agentAuth,
  principles,
}: Pick<RepoSummary, 'setupState' | 'agentAuth'> & {
  readonly principles: RepoPrinciplesView;
}): 'open' | 'folded' | 'hidden' => {
  if (setupState === 'Removing' || setupState === 'NotAdded') return 'hidden';
  if (setupState === 'SetupOpen' || agentAuth === undefined) return 'open';
  return principles._tag === 'Parsed' && principles.principles.length > 0 ? 'folded' : 'open';
};
