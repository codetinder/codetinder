import { createFileRoute } from '@tanstack/react-router';
import { ProjectPage } from '../projects/ProjectPage';

const RouteComponent = () => {
  const { owner, repo } = Route.useParams();
  return <ProjectPage owner={owner} repo={repo} />;
};

export const Route = createFileRoute('/projects/$owner/$repo')({ component: RouteComponent });
