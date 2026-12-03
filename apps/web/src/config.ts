/**
 * The marketing site's address for `path`. Both are served from one origin, so in production it is
 * the path itself; in development the site runs on its own port.
 */
export const siteUrl = (path: string): string =>
  import.meta.env.DEV ? `http://localhost:5174${path}` : path;
