import { GitHubMark } from '@codetinder/ui/react';
import { useLocation } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef } from 'react';
import { PageNotice } from './PageNotice';
import { startSignIn } from './state/session';

/**
 * A page that needs GitHub: why, and a sign-in that comes straight back here. Arrived at from a
 * "Sign in" link (`isStarting`), it goes straight on to GitHub instead of asking twice, its heart
 * beating while the browser leaves.
 */
export const SignInNotice = ({
  title,
  isStarting = false,
  children,
}: {
  readonly title: string;
  readonly isStarting?: boolean;
  readonly children: ReactNode;
}) => {
  const pathname = useLocation({ select: location => location.pathname });
  // Once: StrictMode runs an effect twice, and each start begins a new sign-in.
  const hasStarted = useRef(false);
  useEffect(() => {
    if (!isStarting || hasStarted.current) return;
    hasStarted.current = true;
    startSignIn(pathname);
  }, [isStarting, pathname]);
  if (isStarting) {
    return (
      <PageNotice title="Off to GitHub…" isWaiting>
        Sign in there and you'll land right back here.
      </PageNotice>
    );
  }
  return (
    <PageNotice
      title={title}
      action={{
        label: (
          <>
            <GitHubMark />
            Sign in with GitHub
          </>
        ),
        onClick: () => startSignIn(pathname),
      }}
    >
      {children}
    </PageNotice>
  );
};
