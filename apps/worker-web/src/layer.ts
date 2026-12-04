// runtime.ts builds it over the live `env`; test-support.ts over fakes of its bindings and of `fetch`.

import { GitHubApp, GitHubClient, GitHubOAuth, GitHubOidcVerifier } from '@codetinder/github';
import * as D1Client from '@effect/sql-d1/D1Client';
import * as ConfigProvider from 'effect/ConfigProvider';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Str from 'effect/String';
import { ApiLimit } from './platform/api-limit';
import { AuthRequestLimit } from './platform/auth-request-limit';
import { SignupLimit } from './platform/signup-limit';
import { SiteAssets } from './platform/site-assets';
import { AgentAuth } from './services/agent-auth';
import { BrowserRounds } from './services/browser-rounds';
import { CiLearn } from './services/ci-learn';
import { CiRounds } from './services/ci-rounds';
import { Repositories } from './services/repositories';
import { RoundStore } from './services/round-store';
import { Sessions } from './services/sessions';
import { Setup } from './services/setup';
import { Waitlist } from './services/waitlist';

const GitHubLive = GitHubClient.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(GitHubApp.layer, GitHubOAuth.layer, GitHubOidcVerifier.layer)),
);

export const makeWorkerLayer = (env: Env) =>
  Layer.mergeAll(
    Setup.layer,
    BrowserRounds.layer,
    CiRounds.layer,
    CiLearn.layer,
    Waitlist.layer,
  ).pipe(
    Layer.provideMerge(AgentAuth.layer),
    Layer.provideMerge(Layer.mergeAll(Repositories.layer, RoundStore.layer, Sessions.layer)),
    Layer.provideMerge(GitHubLive),
    Layer.provideMerge(
      Layer.mergeAll(
        D1Client.layer({ db: env.DB, transformResultNames: Str.snakeToCamel }),
        FetchHttpClient.layer,
        ApiLimit.layer(env.API_LIMIT),
        SignupLimit.layer(env.SIGNUP_LIMIT),
        AuthRequestLimit.layer(env.AUTH_REQUEST_LIMIT),
        SiteAssets.layer(env.ASSETS),
      ),
    ),
    // A key that is absent altogether is a broken deployment: the build fails, and with it every
    // request (the deploy itself succeeds, as the web handler rejects each request).
    Layer.provideMerge(
      ConfigProvider.layer(ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
    ),
    Layer.orDie,
  );
