import { tmpdir } from 'node:os';
import {
  type CliAuthCreateRequestPayload,
  type CliAuthCreateRequestSuccess,
  GitHubApi,
} from '@codetinder/api/github';
import { AGENT_AUTH_REQUEST_TTL_MS, type AgentAuthRequestStatus } from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Context from 'effect/Context';
import * as Prompt from 'effect/cli/Prompt';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpApiClient from 'effect/http-api/HttpApiClient';
import * as Layer from 'effect/Layer';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner';
import * as Schedule from 'effect/Schedule';
import * as Schema from 'effect/Schema';
import { cleanToolEnv } from './shell';
import { messageOf, userError } from './user-error';
import { readOrigin } from './worker-client';

export class CliAuthClientError extends Schema.TaggedError<CliAuthClientError>()(
  'CliAuthClientError',
  {
    /** `Unavailable` may pass; `Refused` is the server's answer, and `NotFound` is a request it has dropped. */
    reason: Schema.Literals(['Refused', 'NotFound', 'Unavailable']),
    message: Schema.String,
  },
) {}

const CLIENT_ERROR_REASONS: Readonly<Record<string, CliAuthClientError['reason']>> = {
  BadRequestError: 'Refused',
  PayloadTooLargeError: 'Refused',
  RateLimitedError: 'Refused',
  NotFoundError: 'NotFound',
};

const toClientError = (error: { readonly _tag: string }) =>
  new CliAuthClientError({
    reason: CLIENT_ERROR_REASONS[error._tag] ?? 'Unavailable',
    message: messageOf(error),
  });

const REQUEST_TIMEOUT = {
  duration: '15 seconds',
  orElse: () =>
    Effect.fail(
      new CliAuthClientError({
        reason: 'Unavailable',
        message: "codetinder.dev didn't answer in time",
      }),
    ),
} as const;

/** Relative backstop past the server's 10-minute TTL so local clock skew cannot abort early. */
const APPROVAL_POLL_GRACE_MS = 60_000;

/** How long to wait between two looks at whether the developer has approved. */
export const ApprovalPollInterval = Context.Reference<Duration.Duration>(
  '@codetinder/cli/ApprovalPollInterval',
  { defaultValue: () => Duration.millis(2500) },
);

/** Local upper bound on polling when the server never answers with a terminal status. */
export const ApprovalPollTimeout = Context.Reference<Duration.Duration>(
  '@codetinder/cli/ApprovalPollTimeout',
  { defaultValue: () => Duration.millis(AGENT_AUTH_REQUEST_TTL_MS + APPROVAL_POLL_GRACE_MS) },
);

/** Where an encrypted credential waits for its developer's approval. No sign-in: the browser has it. */
export class CliAuthClient extends Context.Service<
  CliAuthClient,
  {
    readonly origin: string;
    readonly createRequest: (
      payload: CliAuthCreateRequestPayload,
    ) => Effect.Effect<CliAuthCreateRequestSuccess, CliAuthClientError>;
    readonly getRequestStatus: (
      request: Pick<CliAuthCreateRequestSuccess, 'id' | 'pollToken'>,
    ) => Effect.Effect<AgentAuthRequestStatus, CliAuthClientError>;
  }
>()('@codetinder/cli/CliAuthClient') {
  static readonly layer = Layer.effect(
    CliAuthClient,
    Effect.gen(function* () {
      const origin = yield* readOrigin;
      const client = yield* HttpApiClient.group(GitHubApi, {
        group: 'cliAuth',
        httpClient: yield* HttpClient.HttpClient,
        baseUrl: origin,
      });
      return CliAuthClient.of({
        origin,
        createRequest: Effect.fn('CliAuthClient.createRequest')(
          payload => client.createRequest({ payload }).pipe(Effect.mapError(toClientError)),
          Effect.timeoutOrElse(REQUEST_TIMEOUT),
          // Asking twice is safe: a request nobody approves expires.
          Effect.retry({
            schedule: Schedule.exponential('500 millis'),
            times: 2,
            while: ({ reason }) => reason === 'Unavailable',
          }),
        ),
        getRequestStatus: Effect.fn('CliAuthClient.getRequestStatus')(
          ({ id, pollToken }) =>
            client
              .getRequestStatus({
                params: { id },
                headers: { authorization: `Bearer ${pollToken}` },
              })
              .pipe(
                Effect.map(({ status }) => status),
                Effect.mapError(toClientError),
              ),
          Effect.timeoutOrElse(REQUEST_TIMEOUT),
        ),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** The system's opener would run whatever else it is handed: a file, or an app's own scheme. */
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

const openerFor = (
  href: string,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } => {
  if (platform === 'darwin') return { command: 'open', args: [href] };
  if (platform === 'win32') {
    // Not `cmd /c start`, which reads an `&` in the URL as the start of another command.
    return { command: 'rundll32', args: ['url.dll,FileProtocolHandler', href] };
  }
  return { command: 'xdg-open', args: [href] };
};

/** Opens the developer's browser if it can. A failure is silent: the link is printed too. */
export class CliAuthBrowserOpener extends Context.Service<
  CliAuthBrowserOpener,
  { readonly open: (url: string) => Effect.Effect<void> }
>()('@codetinder/cli/CliAuthBrowserOpener') {
  static readonly layer = Layer.effect(
    CliAuthBrowserOpener,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return CliAuthBrowserOpener.of({
        open: Effect.fn('CliAuthBrowserOpener.open')(
          function* (url) {
            const parsedUrl = URL.parse(url);
            if (parsedUrl === null || !WEB_PROTOCOLS.has(parsedUrl.protocol)) return;
            const { command, args } = openerFor(parsedUrl.href);
            const opener = yield* spawner.spawn(
              ChildProcess.make(command, args, {
                cwd: tmpdir(),
                env: yield* cleanToolEnv(),
                extendEnv: true,
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'ignore',
              }),
            );
            // The browser outlives this scope, whose end would otherwise stop it.
            yield* Effect.asVoid(opener.unref);
          },
          Effect.scoped,
          Effect.ignore(),
        ),
      });
    }),
  );
}

/** Opens a page in the browser if the developer wants that; they may have been there already. */
export const offerToOpen = Effect.fn('approval.offerToOpen')(function* ({
  message,
  url,
  doneTitle,
}: {
  readonly message: string;
  readonly url: string;
  readonly doneTitle: string;
}) {
  const choice = yield* Prompt.Select({
    message,
    choices: [
      { title: 'Open in browser', value: 'open' },
      { title: doneTitle, value: 'done' },
    ],
  });
  if (choice === 'done') return;
  const browser = yield* CliAuthBrowserOpener;
  yield* browser.open(url);
});

/**
 * Has the developer approve storing an encrypted credential, signed in to GitHub in their browser.
 * It ends well only when they have: codetinder.dev then holds the ciphertext.
 */
export const requestApproval = Effect.fn('approval.request')(function* ({
  payload,
  isInteractive,
  yes,
}: {
  readonly payload: CliAuthCreateRequestPayload;
  readonly isInteractive: boolean;
  readonly yes: boolean;
}) {
  const { origin, createRequest, getRequestStatus } = yield* CliAuthClient;
  const request = yield* createRequest(payload).pipe(
    Effect.mapError(({ message }) =>
      userError(
        `Couldn't upload the encrypted credential to ${origin}: ${message.replace(/\.$/, '')}. Nothing was stored.`,
      ),
    ),
  );
  const { approveUrl, userCode } = request;
  yield* Console.log(
    `\nConfirmation code:  ${userCode}\nApprove in browser: ${approveUrl}\n(Expires in 10 minutes. Confirm the code matches before approving.)\n`,
  );
  if (isInteractive && !yes) {
    yield* offerToOpen({
      message: 'Approve the upload',
      url: approveUrl,
      doneTitle: "I've already approved it",
    });
  }
  yield* Console.log('Waiting for approval...');

  const readStatus = getRequestStatus(request).pipe(
    Effect.catchTag('CliAuthClientError', ({ reason }) =>
      Effect.succeed<AgentAuthRequestStatus>(reason === 'NotFound' ? 'expired' : 'pending'),
    ),
  );
  // Let the server decide expiry; the local timeout only prevents hanging forever when unreachable.
  const status = yield* readStatus.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(yield* ApprovalPollInterval),
      until: current => current !== 'pending',
    }),
    Effect.timeoutOrElse({
      duration: yield* ApprovalPollTimeout,
      // One last look, for an approval given since the one before.
      orElse: () => readStatus,
    }),
  );
  if (status === 'approved') return;
  if (status === 'rejected') {
    return yield* userError('Upload was rejected in the browser. Nothing was stored.');
  }
  return yield* userError(
    'Approval link expired before it was approved. Nothing was stored. Run `npx codetinder auth` again.',
  );
});
