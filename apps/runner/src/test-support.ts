import type { RecordedRequest, ScriptedAnswer } from '@codetinder/cli-core/testing';
import * as NodeServices from '@effect/platform-node/NodeServices';
import * as Effect from 'effect/Effect';
import type * as FileSystem from 'effect/FileSystem';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import type * as Path from 'effect/Path';
import { AgentDriver, type AgentPrompt } from './agent';
import { WorkerClient } from './worker-client';

export * from '@codetinder/cli-core/testing';

/** codetinder.dev and GitHub's token endpoint as one `fetch`, answering by `METHOD /path`. */
export const scriptedServer = (answer: (request: RecordedRequest) => ScriptedAnswer) => {
  const requests: RecordedRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const text = await request.text();
    const url = new URL(request.url);
    const recorded = {
      route: `${request.method} ${url.pathname}${url.search}`,
      body: text === '' ? undefined : JSON.parse(text),
      authorization: request.headers.get('authorization'),
    };
    requests.push(recorded);
    const { status = 200, body } = answer(recorded);
    return body === undefined
      ? new Response(null, { status: status === 200 ? 204 : status })
      : Response.json(body, { status });
  };
  return {
    requests,
    layer: WorkerClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    /** The bodies sent to one endpoint, in order. */
    bodiesOf: (route: string) =>
      requests.filter(request => request.route === route).map(({ body }) => body),
  };
};

/** An agent that answers as `reply` says, and may edit the copy it is run in. */
export const fakeAgent = (
  reply: (
    prompt: AgentPrompt,
    turn: number,
  ) => Effect.Effect<string, never, FileSystem.FileSystem | Path.Path>,
) => {
  const prompts: AgentPrompt[] = [];
  return {
    prompts,
    layer: Layer.succeed(AgentDriver, {
      activeAgent: () => Effect.succeed('claude' as const),
      runPrompt: prompt =>
        Effect.suspend(() => {
          prompts.push(prompt);
          return reply(prompt, prompts.length);
        }).pipe(Effect.provide(NodeServices.layer)),
    }),
  };
};
