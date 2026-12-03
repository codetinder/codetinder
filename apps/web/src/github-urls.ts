/** Where things are on GitHub, from what the API says of a repo. */

/** A file at a commit, a link that stays right as the branch moves on. */
export const blobUrl = ({
  repoHtmlUrl,
  sha,
  file,
}: {
  readonly repoHtmlUrl: string;
  readonly sha: string;
  readonly file: string;
}): string => `${repoHtmlUrl}/blob/${sha}/${file.split('/').map(encodeURIComponent).join('/')}`;

/** The number in a pull request's URL, or none when it isn't one. */
export const pullRequestNumber = (url: string): string | undefined =>
  url.match(/\/pull\/(\d+)/u)?.[1];
