import { oneLine } from './verify';

/**
 * Untrusted text as it can't ping or link: a zero-width space after a code-host reference sigil
 * (`@all`, `#12`, `!3`, …) defuses it, and one inside each link, image, tag or bare URL keeps it
 * plain text, so untrusted code can't smuggle links or pings into a posted comment. Lines are kept.
 */
export const defuse = (untrusted: string): string =>
  untrusted
    .replaceAll(/([@#!~%$&])(?=\w)/g, '$1\u200B')
    .replaceAll('](', ']\u200B(')
    .replaceAll('<', '<\u200B')
    .replaceAll('://', ':\u200B//')
    .replaceAll(/\b(www)\./gi, '$1\u200B.');

/** Untrusted text as one line, defused. */
export const plain = (untrusted: string): string => defuse(oneLine(untrusted));
