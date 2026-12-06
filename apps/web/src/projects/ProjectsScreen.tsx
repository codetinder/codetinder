import type { ListReposSuccess } from '@codetinder/api/github';
import { cn, pillVariants } from '@codetinder/ui';
import heartBeMine from '@codetinder/ui/plates/heart-be-mine.webp';
import { ArrowSquareOutIcon, HeartIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { useModal } from '../components/ui/useModal';
import { AddProjectDialog } from './AddProjectDialog';
import { ProjectList } from './ProjectList';
import {
  leadClass,
  ProjectsLayout,
  quietLinkClass,
  RefreshControl,
  RefreshErrorNotice,
  type SyncProps,
  titleClass,
} from './ProjectsLayout';

/** No matches: the "be mine" candy asks the question. */
const NoMatches = ({
  title,
  lead,
  children,
}: {
  readonly title: string;
  readonly lead: string;
  readonly children: ReactNode;
}) => (
  <section className="mt-[clamp(0rem,4vh,3rem)] grid justify-items-center text-center">
    <img
      className="mb-2 w-[clamp(9rem,22vw,13rem)] animate-float motion-reduce:animate-none"
      src={heartBeMine}
      width={480}
      height={480}
      alt=""
    />
    <h1 className={titleClass}>{title}</h1>
    <p className={cn(leadClass, 'mx-auto')}>{lead}</p>
    {children}
  </section>
);

/** The visitor's matches: the repos with CodeTinder, and adding another. */
export const ProjectsScreen = ({
  appInstallUrl,
  repos,
  isRefreshing = false,
  hasRefreshError = false,
  onRefresh,
}: ListReposSuccess & SyncProps) => {
  const { isMounted, show, modal } = useModal();
  const matches = repos.filter(({ setupState }) => setupState !== 'NotAdded');
  const shouldShowRefreshError = hasRefreshError && !isRefreshing;
  const refreshProps = { isRefreshing, ...(onRefresh !== undefined && { onRefresh }) };
  const addLabel = (
    <>
      Add a repo
      <HeartIcon weight="fill" aria-hidden="true" />
    </>
  );

  if (repos.length === 0) {
    return (
      <ProjectsLayout>
        <NoMatches
          title="Install CodeTinder on GitHub"
          lead="Pick which repos CodeTinder can access on GitHub first: personal or org, public or private. Then add them here."
        >
          <a
            className={pillVariants({ size: 'lg' })}
            href={appInstallUrl}
            target="_blank"
            rel="noreferrer"
          >
            Install on GitHub
            <ArrowSquareOutIcon aria-hidden="true" />
          </a>
          {shouldShowRefreshError && <RefreshErrorNotice className="mt-5 max-w-[34ch] text-left" />}
          <RefreshControl {...refreshProps} className="mt-4" />
        </NoMatches>
      </ProjectsLayout>
    );
  }

  return (
    <ProjectsLayout
      action={
        matches.length > 0 && (
          <button
            type="button"
            className={cn(
              pillVariants({ size: 'sm' }),
              'max-sm:px-[1.1rem] max-sm:py-[0.55rem] max-sm:text-[0.95rem]',
            )}
            onClick={show}
          >
            {addLabel}
          </button>
        )
      }
    >
      {matches.length === 0 ? (
        <NoMatches
          title="No matches yet"
          lead="Add CodeTinder to a repo and its pull requests get rounds to swipe."
        >
          <button type="button" className={pillVariants({ size: 'lg' })} onClick={show}>
            {addLabel}
          </button>
          <a
            className={cn(quietLinkClass, 'mt-5')}
            href={appInstallUrl}
            target="_blank"
            rel="noreferrer"
          >
            Manage repos on GitHub
            <ArrowSquareOutIcon aria-hidden="true" />
          </a>
          {shouldShowRefreshError && <RefreshErrorNotice className="mt-5 max-w-[34ch] text-left" />}
          <RefreshControl {...refreshProps} className="mt-4" />
        </NoMatches>
      ) : (
        <>
          <h1 className={titleClass}>Your matches</h1>
          <div className="mt-2 mb-[clamp(1.5rem,4vw,2.25rem)] flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="max-w-[44ch] text-[1.15rem] font-semibold text-balance text-wine">
              Where your pull requests get rounds to swipe.
            </p>
            <RefreshControl {...refreshProps} />
          </div>
          {shouldShowRefreshError && <RefreshErrorNotice className="mb-4" />}
          <ProjectList repos={matches} />
        </>
      )}
      {isMounted && <AddProjectDialog modal={modal} repos={repos} appInstallUrl={appInstallUrl} />}
    </ProjectsLayout>
  );
};
