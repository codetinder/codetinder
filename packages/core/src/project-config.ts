import * as Schema from 'effect/Schema';

/** Where a project's CodeTinder config lives, relative to the repo root. */
export const PROJECT_CONFIG_PATH = '.codetinder/config.json';

export const AGENT_NAMES = ['claude', 'codex', 'grok', 'agy'] as const;
export const AgentNameSchema = Schema.Literals(AGENT_NAMES);
export type AgentName = typeof AgentNameSchema.Type;

/** `.codetinder/config.json`: the setup PR/MR writes every required field so no default hides in code. */
export const ProjectConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  install: Schema.NonEmptyString.annotate({
    description: "Shell command that installs the project's dependencies, run from the repo root",
  }),
  test: Schema.NonEmptyString.annotate({
    description: "Shell command that runs the project's tests, run from the repo root",
  }),
  proposal: Schema.Literals(['merge-request', 'pull-request', 'push']).annotate({
    description:
      'How learn delivers its change: a PR/MR into the branch, or a commit pushed onto it',
  }),
  tone: Schema.Literals(['mischievous', 'plain']).annotate({
    description: "The voice of CodeTinder's PR/MR comments",
  }),
  agent: Schema.optionalKey(
    AgentNameSchema.annotate({
      description:
        'Optional default agent CLI run through acpx (GitHub Actions uses the connected credential)',
    }),
  ),
});
export type ProjectConfig = typeof ProjectConfigSchema.Type;
