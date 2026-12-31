import type { RepoSummary } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import { ArrowSquareOutIcon, HeartIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { pullRequestNumber } from '../github-urls';

const HOT_PINK_TONE = '[&>svg]:text-hot-pink';
const PETAL_TONE = '[&>svg]:text-petal';
const NOT_ADDED_TONE = 'font-semibold text-wine [&>svg]:text-lipstick';

const ctaPillClass = cn(
  pillVariants(),
  'px-5 py-[0.65rem] text-[0.95rem] whitespace-nowrap max-sm:justify-self-start',
);

export type ProjectStatusView = {
  readonly tone: string;
  readonly message: string;
};

export type ProjectAction =
  | {
      readonly kind: 'connect';
      readonly label: 'Connect agent';
      readonly owner: string;
      readonly repo: string;
    }
  | {
      readonly kind: 'external';
      readonly label: 'Review setup PR' | 'Review removal PR';
      readonly href: string;
    };

export const projectStatus = ({
  setupState,
  agentAuth,
  canManage,
  setupPrUrl,
  removalPrUrl,
}: RepoSummary): ProjectStatusView => {
  if (setupState === 'Ready') {
    if (agentAuth !== undefined) {
      return { tone: HOT_PINK_TONE, message: 'Swiping on pull requests' };
    }
    if (canManage) {
      return {
        tone: PETAL_TONE,
        message: 'No coding agent connected. Connect one to start.',
      };
    }
    return {
      tone: PETAL_TONE,
      message: 'No coding agent connected. Someone with push access needs to connect one.',
    };
  }
  if (setupState === 'SetupOpen') {
    const pr = pullRequestNumber(setupPrUrl ?? '');
    if (agentAuth !== undefined) {
      if (canManage) {
        return {
          tone: PETAL_TONE,
          message:
            pr !== undefined ? `Merge setup PR #${pr} to start.` : 'Merge the setup PR to start.',
        };
      }
      return {
        tone: PETAL_TONE,
        message:
          pr !== undefined
            ? `Setup PR #${pr} is open. Someone with push access needs to merge it.`
            : 'A setup PR is open. Someone with push access needs to merge it.',
      };
    }
    if (canManage) {
      return {
        tone: PETAL_TONE,
        message:
          pr !== undefined
            ? `Merge setup PR #${pr} and connect a coding agent to start.`
            : 'Merge the setup PR and connect a coding agent to start.',
      };
    }
    return {
      tone: PETAL_TONE,
      message:
        pr !== undefined
          ? `Setup PR #${pr} is open. Someone with push access needs to merge it and connect a coding agent.`
          : 'A setup PR is open. Someone with push access needs to merge it and connect a coding agent.',
    };
  }
  if (setupState === 'Removing') {
    const pr = pullRequestNumber(removalPrUrl ?? '');
    return {
      tone: PETAL_TONE,
      message:
        pr !== undefined
          ? `Removing. Merge #${pr} to finish.`
          : 'Removing. Merge the removal PR to finish.',
    };
  }
  return { tone: NOT_ADDED_TONE, message: 'Not added yet' };
};

export const projectCallToAction = ({
  repo: { setupState, agentAuth, canManage, owner, name, setupPrUrl, removalPrUrl },
  showConnectAction = false,
}: {
  readonly repo: RepoSummary;
  readonly showConnectAction?: boolean;
}): ProjectAction | undefined => {
  if (showConnectAction && setupState === 'Ready' && agentAuth === undefined && canManage) {
    return { kind: 'connect', label: 'Connect agent', owner, repo: name };
  }
  if (setupState === 'SetupOpen' && setupPrUrl !== undefined) {
    return { kind: 'external', label: 'Review setup PR', href: setupPrUrl };
  }
  if (setupState === 'Removing' && removalPrUrl !== undefined) {
    return { kind: 'external', label: 'Review removal PR', href: removalPrUrl };
  }
  return undefined;
};

/** Whether the visitor can take CodeTinder off a repo: Removing is finished by its PR, not by Remove. */
export const isRemovable = ({ canManage, setupState }: RepoSummary) =>
  canManage && (setupState === 'Ready' || setupState === 'SetupOpen');

/** Where CodeTinder stands in a repo, led by a heart. */
export const ProjectStatus = ({
  repo,
  className,
}: {
  readonly repo: RepoSummary;
  readonly className?: string;
}) => {
  const { tone, message } = projectStatus(repo);
  return (
    <p
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-[0.45rem] text-[1rem] text-ink-soft',
        tone,
        className,
      )}
    >
      <HeartIcon className="h-[1lh] w-4" weight="fill" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
};

/** The one next step a repo waits on, as a pill; nothing when it waits on none. */
export const ProjectCallToAction = ({
  repo,
  showConnectAction = false,
}: {
  readonly repo: RepoSummary;
  readonly showConnectAction?: boolean;
}) => {
  const action = projectCallToAction({ repo, showConnectAction });
  if (action === undefined) return null;
  if (action.kind === 'connect') {
    return (
      <Link
        className={ctaPillClass}
        to="/projects/$owner/$repo"
        params={{ owner: action.owner, repo: action.repo }}
      >
        {action.label}
      </Link>
    );
  }
  return (
    <a className={ctaPillClass} href={action.href} target="_blank" rel="noreferrer">
      {action.label}
      <ArrowSquareOutIcon aria-hidden="true" />
    </a>
  );
};
