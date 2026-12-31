import { cn, pillVariants } from '@codetinder/ui';
import { GitHubMark } from '@codetinder/ui/react';
import type { BetaPlacement } from '../analytics';

/**
 * Primary CTA pill entering the GitHub beta (`/projects?signIn`). `placement` records where the
 * link sits in `beta_cta_clicked`.
 */
export const SignInLink = ({
  className,
  placement,
}: {
  readonly className?: string;
  readonly placement: BetaPlacement;
}) => (
  <a href="/projects?signIn" data-beta-cta={placement} className={cn(pillVariants(), className)}>
    <GitHubMark className="size-[1.1em] flex-none" />
    Sign in with GitHub
  </a>
);
