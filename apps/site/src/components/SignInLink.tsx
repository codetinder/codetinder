import { cn, pillVariants } from '@codetinder/ui';
import { GitHubMark } from '@codetinder/ui/react';
import type { ReactNode } from 'react';
import type { SignInPlacement } from '../analytics';

/** The app's sign-in: the projects page, which sends a signed-out visitor straight on to GitHub. */
export const SIGN_IN_PATH = '/projects?signIn=1';

/** The pill into the app. `placement` is where this one sits, for the clicks counted. */
export const SignInLink = ({
  className,
  placement,
  children = (
    <>
      <GitHubMark />
      Sign in with GitHub
    </>
  ),
}: {
  readonly className?: string;
  readonly placement: SignInPlacement;
  readonly children?: ReactNode;
}) => (
  <a
    href={SIGN_IN_PATH}
    data-sign-in-cta={placement}
    className={cn(pillVariants(), 'justify-center', className)}
  >
    {children}
  </a>
);
