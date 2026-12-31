import { createRootRoute, type ErrorComponentProps, Outlet } from '@tanstack/react-router';
import { useEffect } from 'react';
import { siteUrl } from '../config';
import { PageNotice } from '../PageNotice';

const NotFound = () => (
  <PageNotice
    title="No page here"
    action={{ label: 'Go home', onClick: () => window.location.assign(siteUrl('/')) }}
  >
    Nothing lives at this address.
  </PageNotice>
);

/** A page that threw while rendering: one plain sentence for the visitor, the error for the console. */
const RenderFailure = ({ error }: ErrorComponentProps) => {
  useEffect(() => {
    // biome-ignore lint/suspicious/noConsole: an error no page handles must stay findable.
    console.error(error);
  }, [error]);
  return (
    <PageNotice
      title="Something went wrong"
      action={{ label: 'Reload', onClick: () => window.location.reload() }}
    >
      Reload to try again.
    </PageNotice>
  );
};

export const Route = createRootRoute({
  component: Outlet,
  notFoundComponent: NotFound,
  errorComponent: RenderFailure,
});
