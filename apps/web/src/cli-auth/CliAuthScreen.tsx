import type { CliAuthRequestDetail } from '@codetinder/api/github';
import {
  AGENT_PROVIDERS,
  type AgentAuthMode,
  REPO_PRIVATE_KEY_SECRET_NAME,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { cn, pillVariants } from '@codetinder/ui';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { InlineCode } from '../components/InlineCode';
import { formatLocalTime } from '../localTime';
import { NoticeFrame, PageNotice } from '../PageNotice';
import { dialogErrorClass, dialogGhostClass } from '../projects/AddProjectDialog';
import type { CliAuthDecision } from '../state/cliAuth';
import type { CliAuthStatus } from './cliAuthStatus';

const MODE_LABELS: Record<AgentAuthMode, string> = {
  subscription: 'Subscription',
  'api-key': 'API key',
};

/** What a request that needs no decision says, as markdown. */
const OUTCOMES: Record<
  Exclude<CliAuthStatus, 'pending'>,
  { readonly title: string; readonly text: (request: CliAuthRequestDetail) => string }
> = {
  approved: {
    title: 'Encrypted credential saved',
    text: () =>
      `Head back to your terminal. Your encrypted credential is stored, and \`${REPO_PRIVATE_KEY_SECRET_NAME}\` in GitHub Secrets stays unchanged.`,
  },
  rejected: {
    title: 'Upload rejected',
    text: ({ repoFullName }) => `Nothing changed on ${repoFullName}.`,
  },
  expired: {
    title: 'Request expired',
    text: () =>
      `Approval links last 10 minutes. Run \`${WIZARD_CONNECT_AGENT_COMMAND}\` again for a fresh one.`,
  },
  settled: {
    title: 'Already handled',
    text: () => 'This upload was already approved or rejected. Your terminal has the outcome.',
  },
};

const Outcome = ({
  request,
  status,
}: {
  readonly request: CliAuthRequestDetail;
  readonly status: Exclude<CliAuthStatus, 'pending'>;
}) => {
  const navigate = useNavigate();
  const { title, text } = OUTCOMES[status];
  const [owner = '', repo = ''] = request.repoFullName.split('/');
  return (
    <PageNotice
      title={title}
      action={
        // A repo the GitHub App isn't on has no page yet.
        status === 'approved' && request.isAppInstalled
          ? {
              label: `See ${repo}`,
              onClick: () => navigate({ to: '/projects/$owner/$repo', params: { owner, repo } }),
            }
          : { label: 'Go to your matches', onClick: () => navigate({ to: '/projects' }) }
      }
    >
      <InlineCode markdown={text(request)} />
    </PageNotice>
  );
};

const Fact = ({ label, children }: { readonly label: string; readonly children: ReactNode }) => (
  <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3 px-5 py-[0.7rem] not-first:border-t not-first:border-rule">
    <dt className="text-ink-soft">{label}</dt>
    <dd className="font-semibold text-ink [overflow-wrap:anywhere]">{children}</dd>
  </div>
);

/** The upload as the terminal described it, to check and then approve or reject. */
const PendingRequest = ({
  request: {
    repoFullName,
    repoHtmlUrl,
    agent,
    mode,
    userCode,
    expiresAt,
    existingAgent,
    isAppInstalled,
    appInstallUrl,
  },
  decisionInFlight,
  hasDecisionFailed,
  onDecide,
}: Omit<Parameters<typeof CliAuthScreen>[0], 'status'>) => (
  <NoticeFrame title="Approve agent upload?">
    <dl className="w-full overflow-hidden rounded-[16px] bg-card-sunk text-left text-[1rem]">
      <Fact label="Repository">
        <a
          className="hover:text-lipstick hover:underline hover:underline-offset-[0.2em]"
          href={repoHtmlUrl}
          target="_blank"
          rel="noreferrer"
        >
          {repoFullName}
          <ArrowSquareOutIcon className="ml-[0.35rem] inline align-[-0.1em]" aria-hidden="true" />
        </a>
      </Fact>
      <Fact label="Agent">
        {AGENT_PROVIDERS[agent].shortName} · {MODE_LABELS[mode]}
      </Fact>
      {existingAgent !== undefined && (
        <Fact label="Replaces">{AGENT_PROVIDERS[existingAgent].shortName}</Fact>
      )}
    </dl>
    <section className="grid justify-items-center gap-1" aria-label="Confirmation code">
      <p className="font-semibold text-ink">Match this code with your terminal</p>
      <p className="font-mono text-[clamp(2rem,1.7rem_+_1.2vw,2.5rem)] leading-tight font-bold tracking-[0.06em] text-ink">
        {userCode}
      </p>
      <p className="text-[0.95rem] text-ink-soft">
        Expires at {formatLocalTime(expiresAt, { timeStyle: 'short' })}
      </p>
    </section>
    {!isAppInstalled && (
      <p className="w-full rounded-xl bg-petal-wash px-4 py-3 text-[0.95rem] leading-[1.45] text-pretty text-wine">
        Install CodeTinder's GitHub App on this repo first, then switch back to this tab. It updates
        automatically.
      </p>
    )}
    <p className="text-[0.95rem] leading-normal text-pretty text-ink-soft">
      <InlineCode
        markdown={`Encrypted locally with this repo's public key before upload. codetinder.dev stores only ciphertext and never receives \`${REPO_PRIVATE_KEY_SECRET_NAME}\`.`}
      />
    </p>
    {hasDecisionFailed && (
      <p className={cn(dialogErrorClass, 'mt-0 w-full')} role="alert">
        CodeTinder or GitHub didn't answer this time. Try again.
      </p>
    )}
    <div className="mt-1 flex flex-wrap items-center justify-center gap-3">
      <button
        type="button"
        className={cn(dialogGhostClass, 'min-h-11')}
        disabled={decisionInFlight !== undefined}
        onClick={() => onDecide('reject')}
      >
        {decisionInFlight === 'reject' ? 'Rejecting…' : 'Reject'}
      </button>
      {isAppInstalled ? (
        <button
          type="button"
          className={pillVariants({ size: 'md' })}
          disabled={decisionInFlight !== undefined}
          onClick={() => onDecide('approve')}
        >
          {decisionInFlight === 'approve' ? 'Approving…' : 'Approve'}
        </button>
      ) : (
        <a
          className={cn(pillVariants({ size: 'md' }), 'gap-[0.45rem]')}
          href={appInstallUrl}
          target="_blank"
          rel="noreferrer"
        >
          Install on GitHub
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
      )}
    </div>
  </NoticeFrame>
);

/** One upload request: what it would save and where, or what became of it. */
export const CliAuthScreen = ({
  request,
  status,
  decisionInFlight,
  hasDecisionFailed,
  onDecide,
}: {
  readonly request: CliAuthRequestDetail;
  readonly status: CliAuthStatus;
  /** What the visitor pressed, until it is answered. */
  readonly decisionInFlight: CliAuthDecision | undefined;
  readonly hasDecisionFailed: boolean;
  readonly onDecide: (decision: CliAuthDecision) => void;
}) => (
  // The card is swapped for its outcome inside this, so a screen reader hears it.
  <div aria-live="polite">
    {status === 'pending' ? (
      <PendingRequest
        request={request}
        decisionInFlight={decisionInFlight}
        hasDecisionFailed={hasDecisionFailed}
        onDecide={onDecide}
      />
    ) : (
      <Outcome request={request} status={status} />
    )}
  </div>
);
