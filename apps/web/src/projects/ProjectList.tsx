import type { RepoSummary } from '@codetinder/api/github';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { ProjectCallToAction, ProjectStatus } from './ProjectStatus';

/** The repos CodeTinder is in, each with where it stands and the one thing it needs. */
export const ProjectList = ({ repos }: { readonly repos: readonly RepoSummary[] }) => (
  // One white card holding every match, hairlines between them.
  <ul className="my-4 overflow-hidden rounded-[16px] bg-card shadow-lift">
    {repos.map(repo => (
      <li
        key={repo.id}
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 px-6 py-5 not-first:border-t not-first:border-rule max-sm:grid-cols-[minmax(0,1fr)] max-sm:px-5 max-sm:py-[1.1rem]"
      >
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-[0.15rem]">
          <Link
            className="max-w-full justify-self-start truncate text-[1.2rem] font-bold text-ink hover:text-lipstick hover:underline"
            to="/projects/$owner/$repo"
            params={{ owner: repo.owner, repo: repo.name }}
          >
            {repo.name}
          </Link>
          <a
            className="flex max-w-full items-center gap-[0.3rem] justify-self-start text-[0.9rem] text-ink-faint hover:text-lipstick hover:underline"
            href={repo.htmlUrl}
            target="_blank"
            rel="noreferrer"
            aria-label={`${repo.fullName} on GitHub`}
            title={repo.fullName}
          >
            <span className="truncate">{repo.fullName}</span>
            <ArrowSquareOutIcon className="flex-none" aria-hidden="true" />
          </a>
          <ProjectStatus repo={repo} className="mt-[0.45rem]" />
        </div>
        <ProjectCallToAction repo={repo} showConnectAction />
      </li>
    ))}
  </ul>
);
