/** `/api/ci` (`CiRounds`, `CiLearn`, `RoundStore`, `AgentAuth`). */
import { CurrentOidcRun, GitHubApi } from '@codetinder/api/github';
import * as Effect from 'effect/Effect';
import * as HttpApiBuilder from 'effect/http-api/HttpApiBuilder';
import { AgentAuth } from '../../services/agent-auth';
import { CiLearn } from '../../services/ci-learn';
import { CiRounds } from '../../services/ci-rounds';
import { RoundStore } from '../../services/round-store';

export const CiHandlers = HttpApiBuilder.group(
  GitHubApi,
  'ci',
  Effect.fn(function* (handlers) {
    const rounds = yield* CiRounds;
    const learn = yield* CiLearn;
    const store = yield* RoundStore;
    const agentAuth = yield* AgentAuth;
    return handlers.handleAll({
      claim: Effect.fn(function* ({ payload }) {
        return yield* rounds.claim(yield* CurrentOidcRun, payload);
      }),
      endClaim: Effect.fn(function* ({ payload }) {
        const { projectId } = yield* CurrentOidcRun;
        yield* store.endClaim({ projectId, ...payload });
      }),
      questions: Effect.fn(function* () {
        const { projectId } = yield* CurrentOidcRun;
        return { questions: yield* store.getQuestions(projectId) };
      }),
      createRound: Effect.fn(function* ({ payload }) {
        return yield* rounds.create(yield* CurrentOidcRun, payload);
      }),
      skipRound: Effect.fn(function* ({ payload }) {
        yield* rounds.skip(yield* CurrentOidcRun, payload);
      }),
      startLearn: Effect.fn(function* ({ payload }) {
        return yield* learn.start(yield* CurrentOidcRun, payload);
      }),
      proposeLearn: Effect.fn(function* ({ payload }) {
        return yield* learn.propose(yield* CurrentOidcRun, payload);
      }),
      reportLearn: Effect.fn(function* ({ payload }) {
        yield* learn.report(yield* CurrentOidcRun, payload);
      }),
      getAgentAuth: Effect.fn(function* () {
        const { projectId } = yield* CurrentOidcRun;
        return yield* agentAuth.getForRun(projectId);
      }),
      rotateAgentAuth: Effect.fn(function* ({ payload }) {
        const { projectId } = yield* CurrentOidcRun;
        return yield* agentAuth.rotateForRun({ projectId, ...payload });
      }),
    });
  }),
);
