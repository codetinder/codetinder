import type { RepoDetailSuccess } from '@codetinder/api/github';
import { cn } from '@codetinder/ui';
import { ArrowSquareOutIcon, CaretLeftIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useModal } from '../components/ui/useModal';
import { AgentSetupSection } from './AgentSetupSection';
import { agentSetupDisplay } from './agentSetup';
import { LearnedPrinciplesSection } from './LearnedPrinciplesSection';
import { ProjectMenu } from './ProjectMenu';
import { isRemovable, ProjectCallToAction, ProjectStatus } from './ProjectStatus';
import {
  ProjectsLayout,
  quietLinkClass,
  RefreshControl,
  RefreshErrorNotice,
  type SyncProps,
  titleClass,
} from './ProjectsLayout';
import { RecentRoundsSection } from './RecentRoundsSection';
import { RemoveCredentialDialog } from './RemoveCredentialDialog';
import { RemoveProjectDialog } from './RemoveProjectDialog';

/** One match: where it stands and what it needs, then setup, recent rounds, and its taste. */
export const ProjectScreen = ({
  detail,
  isRefreshing = false,
  hasRefreshError = false,
  onRefresh,
}: { readonly detail: RepoDetailSuccess } & SyncProps) => {
  const { repo, principles, recentRounds } = detail;
  const removeProject = useModal();
  const removeCredential = useModal();
  const agentSetup = agentSetupDisplay({
    setupState: repo.setupState,
    agentAuth: repo.agentAuth,
    principles,
  });
  const shouldShowRefreshError = hasRefreshError && !isRefreshing;

  return (
    <ProjectsLayout>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Link className={quietLinkClass} to="/projects">
          <CaretLeftIcon weight="bold" aria-hidden="true" />
          Your matches
        </Link>
        <RefreshControl
          isRefreshing={isRefreshing}
          {...(onRefresh !== undefined && { onRefresh })}
        />
      </div>
      <div className="mt-[clamp(1rem,3vw,1.5rem)] grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
        <h1 className={cn(titleClass, '[overflow-wrap:anywhere]')}>{repo.name}</h1>
        {isRemovable(repo) && <ProjectMenu projectName={repo.name} onRemove={removeProject.show} />}
      </div>
      <a
        className={cn(quietLinkClass, 'mt-1 max-w-full text-[1.05rem]')}
        href={repo.htmlUrl}
        target="_blank"
        rel="noreferrer"
        aria-label={`${repo.fullName} on GitHub`}
      >
        <span className="truncate">{repo.fullName}</span>
        <ArrowSquareOutIcon aria-hidden="true" />
      </a>

      {shouldShowRefreshError && <RefreshErrorNotice className="mt-[clamp(1.25rem,4vw,2rem)]" />}
      <section
        className={cn(
          shouldShowRefreshError ? 'mt-3' : 'mt-[clamp(1.25rem,4vw,2rem)]',
          'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 rounded-[16px] bg-card px-6 py-5 shadow-card max-sm:grid-cols-[minmax(0,1fr)] max-sm:px-5 max-sm:py-[1.1rem]',
        )}
        aria-label="Where it stands"
      >
        <ProjectStatus repo={repo} />
        <ProjectCallToAction repo={repo} />
      </section>

      {agentSetup === 'open' && (
        <AgentSetupSection
          repo={repo}
          isFolded={false}
          onRemoveCredential={removeCredential.show}
        />
      )}
      <RecentRoundsSection recentRounds={recentRounds} />
      <LearnedPrinciplesSection
        principles={principles}
        defaultBranch={repo.defaultBranch}
        setupState={repo.setupState}
      />
      {agentSetup === 'folded' && (
        <AgentSetupSection repo={repo} isFolded onRemoveCredential={removeCredential.show} />
      )}
      {removeProject.isMounted && <RemoveProjectDialog modal={removeProject.modal} repo={repo} />}
      {/* Mounted above AgentSetupSection: clearing `agentAuth` moves setup from folded to open while the dialog closes. */}
      {removeCredential.isMounted && (
        <RemoveCredentialDialog modal={removeCredential.modal} repo={repo} />
      )}
    </ProjectsLayout>
  );
};
