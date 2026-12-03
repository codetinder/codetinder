import { beforeEach, describe, expect, it, vi } from 'vitest';
import { trackDemoFinished, trackDemoSwiped, trackSignInCtaClick } from './analytics';

const posthog = { capture: vi.fn() };

beforeEach(() => {
  vi.resetAllMocks();
  globalThis.window = { posthog } as unknown as Window & typeof globalThis;
});

describe('the sign-in event', () => {
  it('names where the link that was clicked sits, and sends it before the page goes', () => {
    trackSignInCtaClick('hero');

    expect(posthog.capture).toHaveBeenCalledExactlyOnceWith(
      'sign_in_cta_clicked',
      { placement: 'hero' },
      { send_instantly: true },
    );
  });

  it('ignores a link whose placement is not one the site declares, so no free text is sent', () => {
    trackSignInCtaClick('someone@example.com');
    trackSignInCtaClick('not_found');
    trackSignInCtaClick(undefined);

    expect(posthog.capture).not.toHaveBeenCalled();
  });
});

describe('the demo events', () => {
  it('calls a dislike a nope', () => {
    trackDemoSwiped('like');
    trackDemoSwiped('dislike');

    expect(posthog.capture).toHaveBeenNthCalledWith(
      1,
      'demo_swiped',
      { verdict: 'like' },
      undefined,
    );
    expect(posthog.capture).toHaveBeenNthCalledWith(
      2,
      'demo_swiped',
      { verdict: 'nope' },
      undefined,
    );
  });

  it('marks the last card with no properties', () => {
    trackDemoFinished();

    expect(posthog.capture).toHaveBeenCalledExactlyOnceWith('demo_finished', undefined, undefined);
  });
});
