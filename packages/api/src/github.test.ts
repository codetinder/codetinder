import * as OpenApi from 'effect/http-api/OpenApi';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  GitHubApi,
  GitHubProjectIdSchema,
  GitHubRepoFullNameSchema,
  RepoSegmentSchema,
} from './github';

describe('@codetinder/api/github', () => {
  it('generates an OpenAPI spec with every GitHub beta group', () => {
    const { paths } = OpenApi.fromApi(GitHubApi);
    expect({
      auth: paths['/api/auth/me']?.get?.operationId,
      repos: paths['/api/repos']?.get?.operationId,
      rounds: paths['/api/rounds/{id}/done']?.post?.operationId,
      cliAuth: paths['/api/cli/agent-auth/requests']?.post?.operationId,
      ciClaim: paths['/api/ci/claims']?.post?.operationId,
      ciLearn: paths['/api/ci/learn/propose']?.post?.operationId,
    }).toEqual({
      auth: 'auth.me',
      repos: 'repos.list',
      rounds: 'rounds.done',
      cliAuth: 'cliAuth.createRequest',
      ciClaim: 'ci.claim',
      ciLearn: 'ci.proposeLearn',
    });
  });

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
