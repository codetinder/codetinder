import { describe, expect, it } from 'vitest';
import {
  AGENT_PROVIDERS,
  MANAGED_SECRET_NAMES,
  parseGitHubCommentCommand,
} from './github-commands';

describe('parseGitHubCommentCommand', () => {
  it.each([
    '/codetinder round',
    'Please deal a fresh one\n/codetinder round',
    '@codetinder round',
    '@codetinder[bot] round',
    '/CODETINDER   ROUND please',
  ])('recognizes %s', body => {
    expect(parseGitHubCommentCommand(body)).toEqual({ _tag: 'Round' });
  });

  it.each([
    'looks good to me',
    '> /codetinder round',
    '```\n/codetinder round\n```',
    'Mention `/codetinder round` to deal fresh cards.',
    'Mention `@codetinder round` in a code span.',
    'https://example.com/codetinder round',
  ])('ignores non-command or quoted %s', body => {
    expect(parseGitHubCommentCommand(body)).toBeUndefined();
  });
});

describe('AGENT_PROVIDERS', () => {
  it('marks claude as static and codex/grok/agy as rotating file-based subscriptions', () => {
    expect(AGENT_PROVIDERS.claude.isRotating).toBe(false);
    expect(AGENT_PROVIDERS.codex.isRotating).toBe(true);
    expect(AGENT_PROVIDERS.grok.isRotating).toBe(true);
    expect(AGENT_PROVIDERS.agy.isRotating).toBe(true);
    expect(AGENT_PROVIDERS.agy.secretName).toBe('CODETINDER_AGY_AUTH_JSON');
    expect(AGENT_PROVIDERS.agy.localAuthRelativePath).toBe(
      '.gemini/antigravity-cli/antigravity-oauth-token',
    );
  });
});

describe('MANAGED_SECRET_NAMES', () => {
  it('holds nine secrets, every one prefixed with CODETINDER_', () => {
    expect(MANAGED_SECRET_NAMES).toHaveLength(9);
    expect(MANAGED_SECRET_NAMES.filter(name => !name.startsWith('CODETINDER_'))).toEqual([]);
  });
});
