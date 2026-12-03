import type { AgentName } from './project-config';

export type AgentProviderSpec = {
  readonly id: AgentName;
  /** The agent alone, where `label` would be too long. */
  readonly shortName: string;
  readonly label: string;
  readonly isRotating: boolean;
  /** The GitHub Actions secret that holds a subscription. */
  readonly secretName: string;
  /** The variable the agent reads that secret from; none for a login restored as a file. */
  readonly secretEnvName: string | undefined;
  /** The GitHub Actions secret that holds an API key. */
  readonly apiKeySecretName: string;
  /** The variable the agent reads the API key from. */
  readonly apiKeyEnvName: string;
  readonly acpxAgent: string;
  readonly localAuthRelativePath: string | undefined;
  readonly loginHint: string;
};

/** Policy-as-data table for every agent supported through acpx in GitHub Actions. */
export const AGENT_PROVIDERS = {
  claude: {
    id: 'claude',
    shortName: 'Claude',
    label: 'Claude (Pro / Max subscription or Anthropic API key)',
    isRotating: false,
    secretName: 'CODETINDER_CLAUDE_CODE_OAUTH_TOKEN',
    secretEnvName: 'CLAUDE_CODE_OAUTH_TOKEN',
    apiKeySecretName: 'CODETINDER_ANTHROPIC_API_KEY',
    apiKeyEnvName: 'ANTHROPIC_API_KEY',
    acpxAgent: 'claude',
    localAuthRelativePath: undefined,
    loginHint:
      'Run `claude setup-token` to mint a static token for CODETINDER_CLAUDE_CODE_OAUTH_TOKEN.',
  },
  codex: {
    id: 'codex',
    shortName: 'Codex',
    label: 'Codex (ChatGPT subscription or OpenAI API key)',
    isRotating: true,
    secretName: 'CODETINDER_CODEX_AUTH_JSON',
    secretEnvName: undefined,
    apiKeySecretName: 'CODETINDER_OPENAI_API_KEY',
    apiKeyEnvName: 'OPENAI_API_KEY',
    acpxAgent: 'codex',
    localAuthRelativePath: '.codex/auth.json',
    loginHint: 'Run `codex login` in an isolated CODEX_HOME so GitHub CI has its own session.',
  },
  grok: {
    id: 'grok',
    shortName: 'Grok',
    label: 'Grok (xAI subscription or xAI API key)',
    isRotating: true,
    secretName: 'CODETINDER_GROK_AUTH_JSON',
    secretEnvName: undefined,
    apiKeySecretName: 'CODETINDER_XAI_API_KEY',
    apiKeyEnvName: 'XAI_API_KEY',
    acpxAgent: 'grok-build',
    localAuthRelativePath: '.grok/auth.json',
    loginHint: 'Run `grok login` in an isolated HOME so GitHub CI has its own session.',
  },
  agy: {
    id: 'agy',
    shortName: 'Antigravity',
    label: 'Antigravity (Google subscription or Gemini API key)',
    isRotating: true,
    secretName: 'CODETINDER_AGY_AUTH_JSON',
    secretEnvName: undefined,
    apiKeySecretName: 'CODETINDER_GEMINI_API_KEY',
    apiKeyEnvName: 'GEMINI_API_KEY',
    acpxAgent: 'agy acp',
    localAuthRelativePath: '.gemini/antigravity-cli/antigravity-oauth-token',
    loginHint:
      'Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login` in an isolated HOME so GitHub CI has its own file-based OAuth token.',
  },
} as const satisfies Readonly<Record<AgentName, AgentProviderSpec>>;

export const ROTATING_SECRETS_PAT_NAME = 'CODETINDER_SECRETS_PAT';
export const AGENT_VARIABLE_NAME = 'CODETINDER_AGENT';

/** Every secret CodeTinder stores in a repository: the only ones it ever lists or deletes. */
export const MANAGED_SECRET_NAMES: readonly string[] = [
  ...Object.values(AGENT_PROVIDERS).flatMap(({ secretName, apiKeySecretName }) => [
    secretName,
    apiKeySecretName,
  ]),
  ROTATING_SECRETS_PAT_NAME,
];

export type GitHubCommentCommand = { readonly _tag: 'Round' };

const stripQuotedAndCode = (body: string): string =>
  body
    .replaceAll(/^ {0,3}(```|~~~)[\s\S]*?(?:^ {0,3}\1|$(?![\s\S]))/gm, '')
    .split('\n')
    .filter(line => !/^\s*>/.test(line))
    .join('\n')
    .replaceAll(/(`+)[\s\S]*?\1/g, '');

// Matches `/codetinder round`, `@codetinder round`, or `@codetinder[bot] round` as a standalone command.
const GITHUB_ROUND_COMMAND = /(?:^|[\s(])(?:\/codetinder|@codetinder(?:\[bot\])?)\s+round\b/i;

/**
 * Parses a GitHub PR comment for an explicit round trigger, ignoring quoted lines, fenced code
 * blocks and inline code so quoting CodeTinder's own note never starts a round.
 */
export const parseGitHubCommentCommand = (body: string): GitHubCommentCommand | undefined => {
  const cleaned = stripQuotedAndCode(body);
  return GITHUB_ROUND_COMMAND.test(cleaned) ? { _tag: 'Round' } : undefined;
};
