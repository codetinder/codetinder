import * as Cause from 'effect/Cause';
import * as CliError from 'effect/cli/CliError';
import * as Predicate from 'effect/Predicate';

/** Fails the command with one line on stderr. */
export const userError = (message: string) =>
  new CliError.UserError({ cause: { message }, userMessage: message });

/**
 * An error as one sentence a developer may read in a pull request. A transport error is summed up by
 * its kind: its own message carries the request's URL.
 */
export const messageOf = (error: unknown): string => {
  if (Predicate.isTagged(error, 'HttpClientError')) {
    const reason =
      Predicate.hasProperty(error, 'reason') && Predicate.hasProperty(error.reason, '_tag')
        ? ` (${String(error.reason._tag)})`
        : '';
    return `a request to codetinder.dev or GitHub failed${reason}`;
  }
  if (Predicate.isTagged(error, 'SchemaError')) return "codetinder.dev's answer wasn't understood";
  if (Predicate.hasProperty(error, 'message')) return String(error.message);
  return String(error);
};

export const messageOfCause = (cause: Cause.Cause<unknown>): string =>
  messageOf(Cause.squash(cause));
