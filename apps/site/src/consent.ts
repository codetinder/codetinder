import type { ConsentVersion } from '@codetinder/api/waitlist-form';

/**
 * The line people agreed to when they joined the waitlist, per consent id. Signups are closed, but
 * each row keeps the id it joined under, so this is the record of what that id means: never edit or
 * remove an entry while a row holds it.
 */
export const CONSENT_TEXT: Record<ConsentVersion, string> = {
  v1: 'By joining, you agree to one email when CodeTinder is ready, and nothing else.',
};
