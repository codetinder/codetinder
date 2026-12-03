import { Collapsible } from '@base-ui/react/collapsible';
import type { RepoSummary } from '@codetinder/api/github';
import { CODETINDER_WORKFLOW_PATH } from '@codetinder/core';
import { cn } from '@codetinder/ui';
import { ArrowSquareOutIcon, CaretRightIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { CommandStrip } from '../components/ui/CommandStrip';
import { leadClass, quietLinkClass, sectionTitleClass } from './ProjectsLayout';

const LEAD = "CodeTinder runs in your repo's GitHub Actions using your own coding agent.";

const codeClass =
  'rounded-[6px] bg-card-sunk px-[0.3em] font-mono text-[0.88em] text-ink [overflow-wrap:anywhere]';

const panelClass =
  'h-[var(--collapsible-panel-height)] overflow-hidden [transition:height_220ms_var(--ease-out)] data-[ending-style]:h-0 data-[starting-style]:h-0 motion-reduce:transition-none';

const caretClass =
  'size-4 flex-none text-ink-faint [transition:rotate_220ms_var(--ease-spring)] group-data-[panel-open]:rotate-90 motion-reduce:transition-none';

const Row = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div className="grid grid-cols-[minmax(0,1fr)] gap-3 px-6 py-5 not-first:border-t not-first:border-rule max-sm:px-5">
    <h3 className="text-[1.1rem] font-bold text-ink">{label}</h3>
    {children}
  </div>
);

const rowTextClass = 'text-[1rem] leading-normal text-pretty text-ink-soft';

/** Connecting a coding agent, then starting rounds: the two things done outside this page. */
const AgentSetupRows = ({ repo }: { readonly repo: RepoSummary }) => (
  <>
    <Row label="Add an agent secret">
      <p className={rowTextClass}>
        Run this locally to save your Claude, Codex, Grok, or Antigravity credential straight to
        GitHub Secrets. Your tokens never touch codetinder.dev.
      </p>
      <CommandStrip command="npx codetinder auth" />
      <Collapsible.Root>
        <Collapsible.Trigger className="group -ml-1 flex min-h-11 cursor-pointer items-center gap-2 rounded-[0.6rem] px-1 text-left text-[0.95rem] font-semibold text-ink-soft hover:text-lipstick">
          <CaretRightIcon className={caretClass} aria-hidden="true" />
          Which secrets does it add?
        </Collapsible.Trigger>
        <Collapsible.Panel className={panelClass}>
          <p className="pb-2 pl-7 text-[0.95rem] leading-normal text-pretty text-ink-soft">
            Claude subscriptions (
            <code className={codeClass}>CODETINDER_CLAUDE_CODE_OAUTH_TOKEN</code>) and API keys
            store one static secret. Codex, Grok, and Antigravity subscriptions store rotating auth
            JSON with a single-repo <code className={codeClass}>Secrets: write</code> PAT. Every
            secret CodeTinder stores starts with <code className={codeClass}>CODETINDER_</code>.
          </p>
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
    <Row label="Start a round on any pull request">
      <p className={rowTextClass}>
        Open a PR, or comment <code className={codeClass}>@codetinder round</code> to start a fresh
        round on its latest commit. Edit{' '}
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
  isFolded,
}: {
  readonly repo: RepoSummary;
  readonly isFolded: boolean;
}) => {
  if (isFolded) {
    return (
      <section className="mt-[clamp(1.5rem,4vw,2rem)]">
        <Collapsible.Root className="overflow-hidden rounded-[16px] bg-card shadow-card">
          <h2>
            <Collapsible.Trigger className="group flex w-full cursor-pointer items-center gap-3 bg-card-sunk px-6 py-4 text-left text-[1.05rem] font-semibold text-ink hover:text-lipstick max-sm:px-5">
              <CaretRightIcon className={caretClass} aria-hidden="true" />
              Agent setup & commands
            </Collapsible.Trigger>
          </h2>
          <Collapsible.Panel className={panelClass}>
            <p className="px-6 py-5 text-[1rem] text-pretty text-ink-soft max-sm:px-5">{LEAD}</p>
            <AgentSetupRows repo={repo} />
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
        <AgentSetupRows repo={repo} />
      </article>
    </section>
  );
};
