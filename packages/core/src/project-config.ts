import * as Schema from 'effect/Schema';

/** Where a project's CodeTinder config lives, relative to the repo root. */
export const PROJECT_CONFIG_PATH = '.codetinder/config.json';

export const REPO_KEY_VERSION = 'v1';

/** Versioned 32-byte raw X25519 public key (`v1.<43 base64url chars>`), safe to commit to git. */
export const RepoPublicKeySchema = Schema.String.check(
  Schema.isPattern(/^v1\.[A-Za-z0-9_-]{43}$/u),
);
export type RepoPublicKey = typeof RepoPublicKeySchema.Type;

export const AGENT_NAMES = ['claude', 'codex', 'grok', 'agy'] as const;
export const AgentNameSchema = Schema.Literals(AGENT_NAMES);
export type AgentName = typeof AgentNameSchema.Type;

/** ACP config option keys owned by CodeTinder (`mode` confines permissions; `model` uses `acpx.model`). */
export const RESERVED_ACPX_CONFIG_OPTIONS = new Set(['mode', 'model']);

const SINGLE_LINE_TRIMMED =
  /^[^\s\p{Cc}\p{Zl}\p{Zp}](?:[^\p{Cc}\p{Zl}\p{Zp}]*[^\s\p{Cc}\p{Zl}\p{Zp}])?$/u;
const ACPX_CONFIG_OPTION_KEY = /^[^\s=\p{Cc}\p{Zl}\p{Zp}]+$/u;

const acpxValueChecks = [
  Schema.isPattern(SINGLE_LINE_TRIMMED, {
    message: 'must be a single trimmed, non-empty line',
  }),
] as const;

export const AcpxConfigSchema = Schema.Struct({
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: 'Model id passed to `acpx --model`',
    }).check(...acpxValueChecks),
  ),
  configOptions: Schema.optionalKey(
    // Validate keys via makeFilter over Schema.String so invalid/reserved keys fail loudly
    // rather than being stripped as excess properties by Schema.Record.
    Schema.Record(Schema.String, Schema.String.check(...acpxValueChecks))
      .annotate({
        description:
          'ACP session config options passed to `acpx exec --config-option=<key>=<value>` (`mode` and `model` are reserved)',
      })
      .check(
        Schema.makeFilter<Readonly<Record<string, string>>>(options => {
          const invalidKey = Object.keys(options).find(
            optionKey => !ACPX_CONFIG_OPTION_KEY.test(optionKey),
          );
          if (invalidKey !== undefined) {
            return `\`${invalidKey}\` must be a non-empty option name without spaces or \`=\``;
          }
          const reservedKey = Object.keys(options).find(optionKey =>
            RESERVED_ACPX_CONFIG_OPTIONS.has(optionKey.toLowerCase()),
          );
          if (reservedKey !== undefined) {
            return `\`${reservedKey}\` is reserved by CodeTinder`;
          }
          return undefined;
        }),
      ),
  ),
});
export type AcpxConfig = typeof AcpxConfigSchema.Type;

/** `.codetinder/config.json`: the setup PR/MR writes every required field so no default hides in code. */
export const ProjectConfigSchema = Schema.Struct({
  version: Schema.Literal(1),
  install: Schema.NonEmptyString.annotate({
    description: "Shell command that installs the project's dependencies, run from the repo root",
  }),
  test: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        "Optional fixed shell command that runs the project's tests, run from the repo root (when omitted on GitHub, the agent picks a minimal targeted command)",
    }),
  ),
  format: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description:
        'Optional shell command that formats rewritten files before tests run, run from the repo root',
    }),
  ),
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
  acpx: Schema.optionalKey(
    AcpxConfigSchema.annotate({
      description: 'Optional acpx passthrough settings (`model` and `configOptions`)',
    }),
  ),
  publicKey: Schema.optionalKey(
    RepoPublicKeySchema.annotate({
      description:
        'X25519 public key used to seal repository credentials locally for GitHub Actions',
    }),
  ),
});
export type ProjectConfig = typeof ProjectConfigSchema.Type;
