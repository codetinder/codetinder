import type { CliAuthRequestDetail } from '@codetinder/api/github';
import {
  type AgentAuthRequestId,
  AgentAuthRequestIdSchema,
  WIZARD_CONNECT_AGENT_COMMAND,
} from '@codetinder/core';
import { cn, pillVariants } from '@codetinder/ui';
import { useAtom, useAtomValue } from '@effect/atom-react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useNavigate } from '@tanstack/react-router';
import * as Option from 'effect/Option';
import * as AsyncResult from 'effect/reactivity/AsyncResult';
import * as Schema from 'effect/Schema';
import { type ReactNode, useState } from 'react';
import { InlineCode } from '../components/InlineCode';
import { Failure } from '../Failure';
import { NoticeFrame, PageNotice } from '../PageNotice';
import { dialogGhostClass } from '../projects/AddProjectDialog';
import { SignInNotice } from '../SignInNotice';
import { type CliAuthDecision, cliAuthRequestAtom, decideCliAuthAtom } from '../state/cliAuth';
import { meAtom } from '../state/session';
import { CliAuthScreen } from './CliAuthScreen';
import { cliAuthStatus } from './cliAuthStatus';

const isRequestId = Schema.is(AgentAuthRequestIdSchema);

/** A request the visitor can't decide: why, and the way to their own repos. */
const DeadEnd = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => {
  const navigate = useNavigate();
  return (
    <PageNotice
      title={title}
      action={{ label: 'Go to your matches', onClick: () => navigate({ to: '/projects' }) }}
    >
      {children}
    </PageNotice>
  );
};

export const NoRequest = ({ appInstallUrl }: { readonly appInstallUrl?: string }) => {
  const navigate = useNavigate();
  if (appInstallUrl === undefined) {
    return (
      <DeadEnd title="Approval link not found">
        <InlineCode
          markdown={`This link may have expired, or you or the CodeTinder GitHub App can't access its repo. Check access, then run \`${WIZARD_CONNECT_AGENT_COMMAND}\` again.`}
        />
      </DeadEnd>
    );
  }
  return (
    <NoticeFrame title="Approval link not found">
      <p className="max-w-[34ch] text-[1.1rem] text-pretty text-ink-soft">
        <InlineCode
          markdown={`This link may have expired, or the CodeTinder GitHub App isn't installed on this repo yet. Install the App and return to this tab, or run \`${WIZARD_CONNECT_AGENT_COMMAND}\` again.`}
        />
      </p>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          className={dialogGhostClass}
          onClick={() => navigate({ to: '/projects' })}
        >
          Go to your matches
        </button>
        <a
          className={cn(pillVariants({ size: 'md' }), 'gap-[0.45rem]')}
          href={appInstallUrl}
          target="_blank"
          rel="noreferrer"
        >
          Install on GitHub
          <ArrowSquareOutIcon aria-hidden="true" />
        </a>
      </div>
    </NoticeFrame>
  );
};

/**
 * A signed-in 404 can be an uninstalled private repo whose metadata GitHub's user-to-server token
 * hides; link out generically without revealing whether the request exists.
 */
const UnresolvedRequest = () => {
  const meResult = useAtomValue(meAtom);
  const appInstallUrl = Option.getOrUndefined(
    Option.map(AsyncResult.value(meResult), ({ appInstallUrl: url }) => url),
  );
  return <NoRequest {...(appInstallUrl !== undefined ? { appInstallUrl } : {})} />;
};

export const NoWriteAccess = () => (
  <DeadEnd title="Push access needed">
    Connecting an agent requires push access to this repo on GitHub. Ask a repo admin for access,
    then try again.
  </DeadEnd>
);

const LoadedRequest = ({ request }: { readonly request: CliAuthRequestDetail }) => {
  const [decisionResult, decide] = useAtom(decideCliAuthAtom(request.id));
  const [lastDecision, setLastDecision] = useState<CliAuthDecision>();
  const isAppMissingRefusal = Option.exists(
    AsyncResult.error(decisionResult),
    error => error._tag === 'ConflictError' && error.reason === 'AppNotInstalled',
  );
  return (
    <CliAuthScreen
      request={request}
      status={cliAuthStatus({ requestStatus: request.status, decisionResult })}
      decisionInFlight={decisionResult.waiting ? lastDecision : undefined}
      hasDecisionFailed={
        AsyncResult.isFailure(decisionResult) &&
        !decisionResult.waiting &&
        !(isAppMissingRefusal && !request.isAppInstalled)
      }
      onDecide={decision => {
        setLastDecision(decision);
        decide(decision);
      }}
    />
  );
};

const RequestRead = ({ id }: { readonly id: AgentAuthRequestId }) => {
  const result = useAtomValue(cliAuthRequestAtom(id));
  // Read again and unanswered, the last answer stays up.
  const latest = Option.getOrUndefined(AsyncResult.value(result));
  return AsyncResult.builder(result)
    .onInitial(() => <PageNotice title="Checking request…" isWaiting />)
    .onErrorTag('UnauthorizedError', () => (
      <SignInNotice title="Sign in to approve">
        Sign in with GitHub so CodeTinder can check your access to this repo. You'll land right back
        here.
      </SignInNotice>
    ))
    .onErrorTag('ForbiddenError', () => <NoWriteAccess />)
    .onErrorTag('NotFoundError', () => <UnresolvedRequest />)
    .onSuccess(request => <LoadedRequest request={request} />)
    .onFailure(cause =>
      latest === undefined ? (
        <Failure cause={cause}>
          <PageNotice
            title="Couldn't load the request"
            action={{ label: 'Try again', onClick: () => window.location.reload() }}
          >
            Couldn't reach GitHub.
          </PageNotice>
        </Failure>
      ) : (
        <LoadedRequest request={latest} />
      ),
    )
    .render();
};

/** Where `npx @codetinder/wizard@latest` sends the browser: the visitor approves or rejects its upload. */
export const CliAuthPage = ({ id }: { readonly id: string }) =>
  isRequestId(id) ? <RequestRead key={id} id={id} /> : <NoRequest />;
