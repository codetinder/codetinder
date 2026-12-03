import * as OpenApi from 'effect/http-api/OpenApi';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import { GitHubApi, GitHubProjectIdSchema, RepoSegmentSchema } from './github';

describe('@codetinder/api/github', () => {
  it('generates an OpenAPI spec with every GitHub beta group', () => {
    const spec = OpenApi.fromApi(GitHubApi);
    expect(spec.paths['/api/auth/me']).toBeDefined();
    expect(spec.paths['/api/repos']).toBeDefined();
    expect(spec.paths['/api/rounds/{id}/done']).toBeDefined();
    expect(spec.paths['/api/ci/claims']).toBeDefined();
    expect(spec.paths['/api/ci/learn/propose']).toBeDefined();
  });

  it('validates GitHub project IDs and repo path segments', () => {
    expect(Schema.decodeUnknownOption(GitHubProjectIdSchema)('gh:12345')._tag).toBe('Some');
    expect(Schema.decodeUnknownOption(GitHubProjectIdSchema)('12345')._tag).toBe('None');
    expect(Schema.decodeUnknownOption(RepoSegmentSchema)('acme-web')._tag).toBe('Some');
    expect(Schema.decodeUnknownOption(RepoSegmentSchema)('../etc')._tag).toBe('None');
  });
});
