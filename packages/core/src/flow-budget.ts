import * as Duration from 'effect/Duration';

/**
 * Step time budgets used to size commit claim leases: 120 seconds per command step, 300 seconds
 * per agent turn, and 1800 seconds per test step.
 */
export const STEP_TIMEOUTS = {
  command: Duration.seconds(120),
  agent: Duration.seconds(300),
  tests: Duration.seconds(1800),
} as const;

/** For the gaps the steps' timeouts don't count: the session starting, the saves, the routers. */
const RUN_MARGIN = Duration.minutes(5);

/**
 * How long a run of these steps takes at most, from the first to the last that needs its claim,
 * as far as the runs seen go: a claim's hold. A slower live run loses its claim; the API then
 * refuses what it would publish, so the cost is a run billed twice, never two records.
 */
export const runTimeout = ({
  commands,
  agents,
  testSteps,
}: {
  readonly commands: number;
  readonly agents: number;
  readonly testSteps: number;
}): Duration.Duration =>
  [
    Duration.times(STEP_TIMEOUTS.command, commands),
    Duration.times(STEP_TIMEOUTS.agent, agents),
    Duration.times(STEP_TIMEOUTS.tests, testSteps),
  ].reduce((total, steps) => Duration.sum(total, steps), RUN_MARGIN);
