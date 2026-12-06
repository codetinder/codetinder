import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { GitHubProjectIdSchema, GitHubRepoFullNameSchema, RepoSegmentSchema } from './github';

describe('@codetinder/api/github', () => {
  it('validates GitHub project IDs and rejects dot-segment or traversal repo names', () => {
    const isProjectId = Schema.is(GitHubProjectIdSchema);
    expect(isProjectId('gh:12345')).toBe(true);
    expect(isProjectId('12345')).toBe(false);

    const isSegment = Schema.is(RepoSegmentSchema);
    expect(isSegment('acme-web')).toBe(true);
    expect(isSegment('.github')).toBe(true);
    for (const invalid of ['', '.', '..', '../etc', 'a/b', 'a'.repeat(101)]) {
      expect(isSegment(invalid)).toBe(false);
    }
  });

  it('validates owner/repo full names and rejects dot segments or extra slashes', () => {
    const isFullName = Schema.is(GitHubRepoFullNameSchema);
    expect(isFullName('acme/web.app')).toBe(true);
    for (const invalid of ['acme', './web', '../web', 'acme/.', 'acme/..', 'acme/web/extra']) {
      expect(isFullName(invalid)).toBe(false);
    }
  });
});
