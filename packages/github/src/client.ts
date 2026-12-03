import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Layer from 'effect/Layer';
import { makeGitHubApi } from './api';
import { GitHubApp } from './app-auth';
import { type CommitsMethods, commits } from './client/commits';
import { type ContentsMethods, contents } from './client/contents';
import { type PullRequestsMethods, pullRequests } from './client/pull-requests';
import { type UserReposMethods, userRepos } from './client/user-repos';
import { type WorkflowsMethods, workflows } from './client/workflows';

/**
 * What CodeTinder does on GitHub, with the token it is handed: a signed-in user's for what they may
 * see, the app's installation token for what `codetinder[bot]` writes.
 */
export class GitHubClient extends Context.Service<
  GitHubClient,
  UserReposMethods & ContentsMethods & PullRequestsMethods & CommitsMethods & WorkflowsMethods
>()('@codetinder/github/GitHubClient') {
  static readonly layer = Layer.effect(
    GitHubClient,
    Effect.gen(function* () {
      const api = makeGitHubApi(yield* HttpClient.HttpClient);
      const { appId } = yield* GitHubApp;
      return GitHubClient.of({
        ...userRepos(api),
        ...contents(api),
        ...pullRequests(api, { appId }),
        ...commits(api),
        ...workflows(api),
      });
    }),
  );
}
