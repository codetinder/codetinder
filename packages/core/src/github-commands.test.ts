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
  it('pairs rotating providers with local auth files and static providers with env vars', () => {
    const entries = Object.entries(AGENT_PROVIDERS);
    for (const [key, provider] of entries) {
      expect(provider.id).toBe(key);
      if (provider.isRotating) {
        expect(provider.localAuthRelativePath).not.toBeUndefined();
        expect(provider.secretEnvName).toBeUndefined();
      } else {
        expect(provider.secretEnvName).not.toBeUndefined();
        expect(provider.localAuthRelativePath).toBeUndefined();
      }
    }
    const envNames = entries.flatMap(([_key, { secretName, apiKeySecretName, apiKeyEnvName }]) => [
      secretName,
      apiKeySecretName,
      apiKeyEnvName,
    ]);
    expect(new Set(envNames).size).toBe(envNames.length);
  });
});

describe('MANAGED_SECRET_NAMES', () => {
  it('holds only CODETINDER_REPO_PRIVATE_KEY', () => {
    expect(MANAGED_SECRET_NAMES).toEqual(['CODETINDER_REPO_PRIVATE_KEY']);
  });
});
