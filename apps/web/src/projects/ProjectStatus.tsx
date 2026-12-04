import type { RepoSetupState, RepoSummary } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import { ArrowSquareOutIcon, HeartIcon } from '@phosphor-icons/react';
import { pullRequestNumber } from '../github-urls';

/** What a repo's card says of each setup state: its heart, its line and the PR it waits on. */
const STATUSES: Record<
  RepoSetupState,
  {
    /** Colours the status's heart mark, its direct svg child. */
    readonly tone: string;
    readonly text: (repo: RepoSummary) => string;
    readonly waitingOn?: {
      readonly label: string;
      readonly url: (repo: RepoSummary) => string | undefined;
    };
  }
> = {
  Ready: {
    tone: '[&>svg]:text-hot-pink',
    text: () => 'Swiping on your pull requests',
  },
  SetupOpen: {
    tone: '[&>svg]:text-petal',
    text: () => 'Waiting on its setup PR. Merge it and connect a coding agent to start.',
    waitingOn: { label: 'Review setup PR', url: ({ setupPrUrl }) => setupPrUrl },
  },
  Removing: {
    tone: '[&>svg]:text-petal',
    text: ({ removalPrUrl = '' }) => {
      const number = pullRequestNumber(removalPrUrl);
      return `Removing. Merge ${number === undefined ? 'its removal PR' : `#${number}`} to finish.`;
    },
    waitingOn: { label: 'Review removal PR', url: ({ removalPrUrl }) => removalPrUrl },
  },
  NotAdded: {
    tone: 'font-semibold text-wine [&>svg]:text-lipstick',
    text: () => 'Not added yet',
  },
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
  const { tone, text } = STATUSES[repo.setupState];
  return (
    <p
      className={cn(
        'grid grid-cols-[auto_minmax(0,1fr)] items-start gap-[0.45rem] text-[1rem] text-ink-soft',
        tone,
        className,
      )}
    >
      <HeartIcon className="h-[1lh] w-4" weight="fill" aria-hidden="true" />
      <span>{text(repo)}</span>
    </p>
  );
};

/** The PR a repo waits on, as a pill; nothing when it waits on none. */
export const ProjectCallToAction = ({ repo }: { readonly repo: RepoSummary }) => {
  const { waitingOn } = STATUSES[repo.setupState];
  const url = waitingOn?.url(repo);
  if (waitingOn === undefined || url === undefined) return null;
  return (
    <a
      className={cn(
        pillVariants(),
        'px-5 py-[0.65rem] text-[0.95rem] whitespace-nowrap max-sm:justify-self-start',
      )}
      href={url}
      target="_blank"
      rel="noreferrer"
    >
      {waitingOn.label}
      <ArrowSquareOutIcon aria-hidden="true" />
    </a>
  );
};
