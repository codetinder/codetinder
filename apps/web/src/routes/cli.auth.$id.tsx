import { createFileRoute } from '@tanstack/react-router';
import { CliAuthPage } from '../cli-auth/CliAuthPage';

const RouteComponent = () => {
  const { id } = Route.useParams();
  return <CliAuthPage id={id} />;
};

export const Route = createFileRoute('/cli/auth/$id')({ component: RouteComponent });
