import { describe, expect, it } from 'vitest';
import { blobUrl, pullRequestNumber } from './github-urls';

describe('blobUrl', () => {
  it("links a file at the round's commit, whatever its path holds", () => {
    expect(
      blobUrl({
        repoHtmlUrl: 'https://github.com/octo/shop',
        sha: 'abc123',
        file: 'src/routes/[id]/#cart page.ts',
      }),
    ).toBe('https://github.com/octo/shop/blob/abc123/src/routes/%5Bid%5D/%23cart%20page.ts');
  });
});

describe('pullRequestNumber', () => {
  it("reads a pull request URL's number, and none from anything else", () => {
    expect(pullRequestNumber('https://github.com/octo/shop/pull/42')).toBe('42');
    expect(pullRequestNumber('https://github.com/octo/shop/pulls')).toBeUndefined();
    expect(pullRequestNumber('')).toBeUndefined();
  });
});
