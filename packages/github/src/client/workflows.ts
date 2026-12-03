import { CODETINDER_WORKFLOW_PATH } from '@codetinder/core';
import * as Effect from 'effect/Effect';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import type * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { type GitHubApi, type RepoAccess, repoPath } from '../api';

/** GitHub refused to start the run, so none will come. */
export class DispatchRejectedError extends Schema.TaggedError<DispatchRejectedError>()(
  'DispatchRejectedError',
  { status: Schema.Int, message: Schema.String },
) {}

/** GitHub didn't say whether it started the run. */
export class DispatchUncertainError extends Schema.TaggedError<DispatchUncertainError>()(
  'DispatchUncertainError',
  { message: Schema.String },
) {}

const WORKFLOW_FILE = CODETINDER_WORKFLOW_PATH.slice(CODETINDER_WORKFLOW_PATH.lastIndexOf('/') + 1);

const DispatchedRunSchema = Schema.Struct({
  workflow_run_id: Schema.Int,
  html_url: Schema.String,
});

export type WorkflowsMethods = {
  /** Starts a learn run on the default branch; none when GitHub started it without naming it. */
  readonly dispatchLearnWorkflow: (
    dispatch: RepoAccess & {
      readonly defaultBranch: string;
      readonly roundId: string;
      readonly askId: string;
    },
  ) => Effect.Effect<
    Option.Option<{ readonly workflowRunId: number; readonly url: string }>,
    DispatchRejectedError | DispatchUncertainError
  >;
};

export const workflows = (api: GitHubApi): WorkflowsMethods => ({
  dispatchLearnWorkflow: Effect.fn('GitHubClient.dispatchLearnWorkflow')(
    ({ token, defaultBranch, roundId, askId, ...repository }) =>
      api
        .send(
          token,
          HttpClientRequest.post(
            `${repoPath(repository)}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
          ).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              ref: defaultBranch,
              inputs: { mode: 'learn', round_id: roundId, ask_id: askId },
              return_run_details: true,
            }),
          ),
          response =>
            response.status === 204
              ? Effect.succeedNone
              : HttpClientResponse.schemaBodyJson(DispatchedRunSchema)(response).pipe(
                  Effect.map(({ workflow_run_id, html_url }) => ({
                    workflowRunId: workflow_run_id,
                    url: html_url,
                  })),
                  // A 2xx started the run, whatever its body says.
                  Effect.option,
                ),
        )
        .pipe(
          Effect.catchTags({
            GitHubRefusedError: ({ status, message }) =>
              new DispatchRejectedError({ status, message }),
            GitHubTokenRejectedError: ({ message }) =>
              new DispatchRejectedError({ status: 401, message }),
            GitHubUnavailableError: ({ message }) => new DispatchUncertainError({ message }),
          }),
        ),
  ),
});
