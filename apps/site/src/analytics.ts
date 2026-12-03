import type { Verdict } from '@codetinder/core';
import { capture } from '@internal/marketing/posthog';

/**
 * Every event the site sends to PostHog, and every property on it. A property is a value from a
 * closed list, never a string typed or read from the page: nothing about who the visitor is, on
 * GitHub or anywhere, reaches PostHog, in an event, an identify or a person property, and a new
 * property must stay in that shape. `capture()` is a no-op where the PostHog snippet isn't on the
 * page (localhost).
 */

/** The links that sign in to the app, by where they sit. */
export const SIGN_IN_PLACEMENTS = ['nav', 'hero', 'closing', 'demo_finale'] as const;
export type SignInPlacement = (typeof SIGN_IN_PLACEMENTS)[number];

const isSignInPlacement = (value: string | undefined): value is SignInPlacement =>
  SIGN_IN_PLACEMENTS.some(placement => placement === value);

/** A click on a link that signs in; `placement` is the link's `data-sign-in-cta`. */
export const trackSignInCtaClick = (placement: string | undefined): void => {
  if (!isSignInPlacement(placement)) return;
  // Sent at once: the click leaves the page it was made on.
  capture('sign_in_cta_clicked', { placement }, { send_instantly: true });
};

/** A swipe in the demo, in the words of the buttons: `nope` for a dislike. */
export const trackDemoSwiped = (verdict: Verdict): void =>
  capture('demo_swiped', { verdict: verdict === 'like' ? 'like' : 'nope' });

/** The demo's last card, the match card, is showing. */
export const trackDemoFinished = (): void => capture('demo_finished');
