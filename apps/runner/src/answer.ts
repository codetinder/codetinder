import {
  type AcpxConfig,
  correctionTask,
  fence,
  oneLine,
  renderTask,
  stripCodeFence,
  type Task,
} from '@codetinder/core';
import * as Console from 'effect/Console';
import * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { AgentDriver } from './agent';

/** One prompt's time: two of them and the checks have to fit in the job's 45 minutes. */
export const AGENT_TIMEOUT = Duration.minutes(8);

/** A task as the agent is sent it: it answers in its reply, since it can't write a file. */
export const promptFor = (task: string): string => `${task}
Your tools may go by other names than the ones above: \`read_file\` is whatever tool you read files
with. You can't run commands. End with the JSON document alone as your reply, with no text around it.
`;

const isJson = (text: string): boolean =>
  Option.isSome(Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(text));

/**
 * The JSON document in an agent's reply. The reply is everything the agent said, so the document may
 * follow remarks made along the way: it is the first one that runs from a brace to the reply's last.
 */
export const extractJson = (reply: string): string => {
  const text = stripCodeFence(reply);
  if (isJson(text)) return text;
  const end = text.lastIndexOf('}') + 1;
  const document = text
    .matchAll(/\{/g)
    .map(({ index }) => text.slice(index, end))
    .find(isJson);
  return document ?? text;
};

/** What a check makes of an answer: rejected, `error` is all it found, for the agent to fix. */
export type Checked<A> =
  | { readonly _tag: 'Accepted'; readonly value: A }
  | { readonly _tag: 'Rejected'; readonly reason: string; readonly error: string };

export const accepted = <A>(value: A): Checked<A> => ({ _tag: 'Accepted', value });
export const rejected = (reason: string, error = reason): Checked<never> => ({
  _tag: 'Rejected',
  reason,
  error,
});

/**
 * Asks the agent a task it answers by reading, and checks the answer. One the check rejects is
 * handed back once, with why, for the agent to correct; the second verdict stands.
 */
export const askWithCorrection = Effect.fn('answer.askWithCorrection')(function* <A, E, R>({
  cwd,
  task,
  check,
  acpx,
}: {
  readonly cwd: string;
  readonly task: Task<Schema.Top>;
  readonly check: (answer: string) => Effect.Effect<Checked<A>, E, R>;
  readonly acpx?: AcpxConfig;
}) {
  const driver = yield* AgentDriver;
  const ask = (text: string) =>
    driver
      .runPrompt({
        cwd,
        prompt: promptFor(text),
        mode: 'read-only',
        timeout: AGENT_TIMEOUT,
        ...(acpx !== undefined && { acpx }),
      })
      .pipe(Effect.map(extractJson));

  const rendered = renderTask(task);
  const answer = yield* ask(rendered);
  const verdict = yield* check(answer);
  if (verdict._tag === 'Accepted') return verdict;
  yield* Console.log(
    `The agent's answer failed a check, so it gets one correction: ${oneLine(verdict.reason)}`,
  );
  const corrected = yield* ask(correctionTask({ task: rendered, answer, error: verdict.error }));
  return yield* check(corrected);
});

/** Text a task quotes, set apart from its instructions. */
export const quoted = (title: string, text: string): string => `### ${title}\n\n${fence(text)}`;
