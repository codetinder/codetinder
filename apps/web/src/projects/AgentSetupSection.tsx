import { Collapsible } from '@base-ui/react/collapsible';
import type { RepoDetailSuccess } from '@codetinder/api/github';
import {
  AGENT_PROVIDERS,
  CODETINDER_WORKFLOW_PATH,
  PROJECT_CONFIG_PATH,
  REPO_PRIVATE_KEY_SECRET_NAME,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { cn } from '@codetinder/ui';
import { ArrowSquareOutIcon, CaretRightIcon, CheckCircleIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { CommandStrip } from '../components/ui/CommandStrip';
import { useModal } from '../components/ui/useModal';
import { formatLocalTime } from '../localTime';
import { dialogGhostClass } from './AddProjectDialog';
import { leadClass, quietLinkClass, sectionTitleClass } from './ProjectsLayout';
import { RemoveCredentialDialog } from './RemoveCredentialDialog';

const LEAD = "CodeTinder runs in your repo's GitHub Actions using your own coding agent.";

const codeClass =
  'rounded-[6px] bg-card-sunk px-[0.3em] font-mono text-[0.88em] text-ink [overflow-wrap:anywhere]';

export const collapsiblePanelClass =
  'h-[var(--collapsible-panel-height)] overflow-hidden [transition:height_220ms_var(--ease-out)] data-[ending-style]:h-0 data-[starting-style]:h-0 motion-reduce:transition-none';

export const collapsibleCaretClass =
  'size-4 flex-none text-ink-faint [transition:rotate_220ms_var(--ease-spring)] group-data-[panel-open]:rotate-90 motion-reduce:transition-none';

const Row = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div className="grid grid-cols-[minmax(0,1fr)] gap-3 px-6 py-5 not-first:border-t not-first:border-rule max-sm:px-5">
    <h3 className="text-[1.1rem] font-bold text-ink">{label}</h3>
    {children}
  </div>
);

const rowTextClass = 'text-[1rem] leading-normal text-pretty text-ink-soft';

/** Which agent is connected, and Remove for someone who can push. */
const AgentConnection = ({ repo, agentAuth }: Pick<RepoDetailSuccess, 'repo' | 'agentAuth'>) => {
  const { isMounted, show, modal } = useModal();
  return (
    <>
      {agentAuth !== undefined && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <p className="flex items-start gap-[0.45rem] text-[0.95rem] text-ink-soft">
            <CheckCircleIcon
              className="h-[1lh] w-4 flex-none text-hot-pink"
              weight="fill"
              aria-hidden="true"
            />
            Connected: {AGENT_PROVIDERS[agentAuth.agent].shortName} (encrypted) · updated{' '}
            {formatLocalTime(agentAuth.updatedAt, { dateStyle: 'medium' })}
          </p>
          {repo.canManage && (
            <button
              type="button"
              className={cn(
                dialogGhostClass,
                'min-h-11 px-1 py-0 text-[0.95rem] whitespace-nowrap',
              )}
              onClick={show}
            >
              Remove credential
            </button>
          )}
        </div>
      )}
      {/* Outside the condition: removing takes `agentAuth` away while the dialog is still closing. */}
      {isMounted && <RemoveCredentialDialog modal={modal} repo={repo} />}
    </>
  );
};

/** Connecting a coding agent, then starting rounds: the two things done outside this page. */
const AgentSetupRows = ({ repo, agentAuth }: Pick<RepoDetailSuccess, 'repo' | 'agentAuth'>) => (
  <>
    <Row label="Connect a coding agent">
      <p className={rowTextClass}>
        Encrypts your Claude, Codex, Grok, or Antigravity credential locally with this repo's public
        key.
        {agentAuth !== undefined && ' Switching agents leaves your GitHub secret unchanged.'}
      </p>
      <CommandStrip command={WIZARD_CONNECT_AGENT_COMMAND} />
      <AgentConnection repo={repo} agentAuth={agentAuth} />
      <Collapsible.Root>
        <Collapsible.Trigger className="group -ml-1 flex min-h-11 cursor-pointer items-center gap-2 rounded-[0.6rem] px-1 text-left text-[0.95rem] font-semibold text-ink-soft hover:text-lipstick">
          <CaretRightIcon className={collapsibleCaretClass} aria-hidden="true" />
          What does it store?
        </Collapsible.Trigger>
        <Collapsible.Panel className={collapsiblePanelClass}>
          <ul className="grid list-disc gap-2 pb-2 pl-11 text-[0.95rem] leading-normal text-pretty text-ink-soft">
            <li>
              GitHub Secrets: <code className={codeClass}>{REPO_PRIVATE_KEY_SECRET_NAME}</code> (set
              once during setup, no variables).
            </li>
            <li>
              Repo config: <code className={codeClass}>publicKey</code> in{' '}
              <code className={codeClass}>{PROJECT_CONFIG_PATH}</code>.
            </li>
            <li>codetinder.dev: sealed ciphertext only, so renewed logins save automatically.</li>
          </ul>
        </Collapsible.Panel>
      </Collapsible.Root>
      <a
        className={cn(quietLinkClass, 'justify-self-start text-[0.95rem]')}
        href={`${repo.htmlUrl}/settings/secrets/actions`}
        target="_blank"
        rel="noreferrer"
      >
        Open GitHub Secrets
        <ArrowSquareOutIcon aria-hidden="true" />
      </a>
    </Row>
    <Row label="Start a round">
      <p className={rowTextClass}>
        Open a PR or comment <code className={codeClass}>@codetinder round</code>. Edit{' '}
        <code className={codeClass}>{CODETINDER_WORKFLOW_PATH}</code> to change when rounds run.
      </p>
    </Row>
  </>
);

/**
 * Agent setup and commands: a card of its own while setting up is the next thing to do, and one
 * row that opens once rounds are being learned (`isFolded`).
 */
export const AgentSetupSection = ({
  repo,
  agentAuth,
  isFolded,
}: Pick<RepoDetailSuccess, 'repo' | 'agentAuth'> & { readonly isFolded: boolean }) => {
  if (isFolded) {
    return (
      <section className="mt-[clamp(1.5rem,4vw,2rem)]">
        <Collapsible.Root className="overflow-hidden rounded-[16px] bg-card shadow-card">
          <h2>
            <Collapsible.Trigger className="group flex w-full cursor-pointer items-center gap-3 bg-card-sunk px-6 py-4 text-left text-[1.05rem] font-semibold text-ink hover:text-lipstick max-sm:px-5">
              <CaretRightIcon className={collapsibleCaretClass} aria-hidden="true" />
              Agent setup & commands
            </Collapsible.Trigger>
          </h2>
          <Collapsible.Panel className={collapsiblePanelClass}>
            <p className="px-6 py-5 text-[1rem] text-pretty text-ink-soft max-sm:px-5">{LEAD}</p>
            <AgentSetupRows repo={repo} agentAuth={agentAuth} />
          </Collapsible.Panel>
        </Collapsible.Root>
      </section>
    );
  }
  return (
    <section className="mt-[clamp(2.5rem,7vw,4rem)]" aria-labelledby="agent-setup-title">
      <h2 id="agent-setup-title" className={sectionTitleClass}>
        {repo.setupState === 'SetupOpen' ? 'Finish setup' : 'Run rounds'}
      </h2>
      <p className={leadClass}>{LEAD}</p>
      <article className="overflow-hidden rounded-[16px] bg-card shadow-card">
        <AgentSetupRows repo={repo} agentAuth={agentAuth} />
      </article>
    </section>
  );
};
