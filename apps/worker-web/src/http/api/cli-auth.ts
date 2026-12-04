/** `/api/cli/agent-auth` (`AgentAuth`). */
import { CurrentSessionUser, GitHubApi, RateLimitedError } from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import { clientKey } from '../../platform/api-limit';
import { AuthRequestLimit } from '../../platform/auth-request-limit';
import { AgentAuth } from '../../services/agent-auth';

const BEARER_TOKEN = /^Bearer (\S+)$/u;

export const CliAuthHandlers = HttpApiBuilder.group(
  GitHubApi,
  'cliAuth',
  Effect.fn(function* (handlers) {
    const agentAuth = yield* AgentAuth;
    const limit = yield* AuthRequestLimit;
    return handlers.handleAll({
      createRequest: Effect.fn(function* ({ payload, request }) {
        if (!(yield* limit.allows(clientKey(request.headers['cf-connecting-ip'])))) {
          return yield* new RateLimitedError({
            message:
              'Too many agent credentials sent from this connection. Wait a minute and try again.',
          });
        }
        return yield* agentAuth.createRequest(payload);
      }),
      getRequestStatus: Effect.fn(function* ({ params, headers }) {
        return yield* agentAuth.getRequestStatus({
          id: params.id,
          pollToken: BEARER_TOKEN.exec(headers.authorization ?? '')?.[1],
        });
      }),
      getRequest: Effect.fn(function* ({ params }) {
        return yield* agentAuth.getRequestForBrowser({
          user: yield* CurrentSessionUser,
          id: params.id,
        });
      }),
      approveRequest: Effect.fn(function* ({ params }) {
        return yield* agentAuth.approveRequest({ user: yield* CurrentSessionUser, id: params.id });
      }),
      rejectRequest: Effect.fn(function* ({ params }) {
        return yield* agentAuth.rejectRequest({ user: yield* CurrentSessionUser, id: params.id });
      }),
    });
  }),
);
