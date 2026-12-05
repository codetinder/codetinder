import { type CiClaimPayload, type CiEvent, CiEventSchema } from '@codetinder/api/github';
import { userError } from '@codetinder/cli-core';
import { parseGitHubCommentCommand } from '@codetinder/core';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

const PullRequestEventSchema = Schema.fromJsonString(
  Schema.Struct({
    pull_request: Schema.Struct({
      number: Schema.Int,
      head: Schema.Struct({ sha: Schema.String }),
    }),
  }),
);

const IssueCommentEventSchema = Schema.fromJsonString(
  Schema.Struct({
    issue: Schema.Struct({ number: Schema.Int }),
    comment: Schema.Struct({ id: Schema.Int, body: Schema.String }),
  }),
);

/** What a run is asked to make a round for, as `ci.claim` takes it. */
export type RoundRequest = Omit<CiClaimPayload, 'runId'>;

/** The flags that name a round by hand; each one given wins over the job's event. */
export type RoundFlags = {
  readonly event: Option.Option<CiEvent>;
  readonly pr: Option.Option<number>;
  readonly headSha: Option.Option<string>;
  readonly commentId: Option.Option<number>;
};

const readPayload = Effect.fn('githubEvent.readPayload')(function* <A>(
  schema: Schema.Codec<A, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* Config.NonEmptyString('GITHUB_EVENT_PATH').pipe(
    Effect.mapError(() => userError('GITHUB_EVENT_PATH is not set: name the round with --pr.')),
  );
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeEffect(schema)),
    Effect.mapError(() => userError("The job's GitHub event isn't one CodeTinder can read.")),
  );
});

/** What the job's own event asks for; none when its comment isn't the round command. */
const readEventRequest = Effect.fn('githubEvent.readEventRequest')(function* (event: CiEvent) {
  if (event === 'workflow_dispatch') return Option.some<RoundRequest>({ event });
  if (event === 'pull_request') {
    const { pull_request: pullRequest } = yield* readPayload(PullRequestEventSchema);
    return Option.some<RoundRequest>({
      event,
      prNumber: pullRequest.number,
      headSha: pullRequest.head.sha,
    });
  }
  const { issue, comment } = yield* readPayload(IssueCommentEventSchema);
  // The workflow only looks for the word "round"; quoting CodeTinder's own comment has it too.
  if (parseGitHubCommentCommand(comment.body) === undefined) return Option.none<RoundRequest>();
  return Option.some<RoundRequest>({ event, prNumber: issue.number, commentId: comment.id });
});

/** The round this run is asked for, from its flags and the job's event; none when it isn't. */
export const readRoundRequest = Effect.fn('githubEvent.readRoundRequest')(function* (
  flags: RoundFlags,
) {
  const given = {
    ...(Option.isSome(flags.pr) ? { prNumber: flags.pr.value } : {}),
    ...(Option.isSome(flags.headSha) ? { headSha: flags.headSha.value } : {}),
    ...(Option.isSome(flags.commentId) ? { commentId: flags.commentId.value } : {}),
  };
  const jobEvent = yield* Config.NonEmptyString('GITHUB_EVENT_NAME').pipe(
    Config.option,
    Effect.orDie,
  );
  const event = Option.orElse(flags.event, () =>
    Option.flatMap(jobEvent, Schema.decodeUnknownOption(CiEventSchema)),
  );
  // A pull request named by hand is the whole request: the job's event may be about another.
  if (Option.isSome(flags.pr)) {
    return Option.some<RoundRequest>({
      event: Option.getOrElse(event, () => 'workflow_dispatch' as const),
      ...given,
    });
  }
  if (Option.isNone(event)) {
    return yield* userError(
      Option.match(jobEvent, {
        onNone: () => 'Not in a GitHub Actions job: name the pull request with --pr.',
        onSome: name => `CodeTinder makes no rounds for \`${name}\` events.`,
      }),
    );
  }
  return Option.map(
    yield* readEventRequest(event.value),
    (request): RoundRequest => ({ ...request, ...given }),
  );
});
