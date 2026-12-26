import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'codetinder-web',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    // Prevent incoming Request.signal aborts from interrupting Effect request fibers (default
    // flipped on 2026-11-17). `nodejs_compat` is on by default from 2026-08-04.
    compatibilityFlags: ['disable_request_signal'],
    // Attached on production builds only so `cf dev` answers local requests on localhost.
    ...(mode !== 'development' && mode !== 'test' && { domains: ['codetinder.dev'] }),
    workersDev: false,
    previewUrls: false,
    // dist/ is the marketing site (@codetinder/site), the swiping app (@codetinder/web: its shell
    // in _app/, its built files in assets/) and _headers, assembled by scripts/assemble-assets.ts.
    // The paths below run the Worker; every other path is a static file or 404.html with 404.
    assets: {
      notFoundHandling: '404-page',
      runWorkerFirst: ['/api/*', '/auth/*', '/cli/*', '/projects', '/projects/*', '/rounds/*'],
    },
    // Daily prune of expired GitHub sign-in sessions and unapproved agent credential uploads.
    triggers: [triggers.scheduled({ schedule: '0 3 * * *' })],
    // Workers Logs keep the Worker's own console and error logs; per-request invocation logs stay
    // off so callback codes and visitor IPs are not retained in platform telemetry.
    observability: {
      enabled: true,
      issues: { enabled: true },
      logs: { invocationLogs: false },
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({
        name: 'codetinder',
        // Pinned to the EU jurisdiction: it holds personal data.
        id: 'aaa8a2d6-b97e-4507-95a1-f20d5aaf7aa9',
      }),
      // Per client IP: /api and /auth (src/http/request-policy.ts), waitlist signups
      // (src/http/waitlist-guards.ts), and agent credential uploads (src/http/api/cli-auth.ts).
      API_LIMIT: bindings.rateLimit({
        namespace: '2001',
        simple: { limit: 240, period: 60 },
      }),
      SIGNUP_LIMIT: bindings.rateLimit({
        namespace: '2006',
        simple: { limit: 5, period: 60 },
      }),
      AUTH_REQUEST_LIMIT: bindings.rateLimit({
        namespace: '2007',
        simple: { limit: 10, period: 60 },
      }),
      GITHUB_APP_SLUG: bindings.text('codetinder'),
      // Our own origin: what a workflow run's OIDC token must name as its audience, and the only
      // one a session may write from.
      CODETINDER_URL: bindings.text(
        mode === 'development'
          ? (process.env.CODETINDER_URL ?? 'http://localhost:8791')
          : 'https://codetinder.dev',
      ),
      // What one repository may claim and store in a UTC day, and what every round together may
      // take of D1's 10 GB (src/services/round-store/rounds.ts).
      DAILY_ROUND_LIMIT: bindings.text('5000'),
      DAILY_REPO_BYTES: bindings.text('262144000'),
      MAX_TOTAL_ROUND_BYTES: bindings.text('8589934592'),
      // Runtime secrets supplied by .env.schema in prod and .dev.vars locally.
      GITHUB_APP_ID: bindings.secret(),
      GITHUB_APP_CLIENT_ID: bindings.secret(),
      GITHUB_APP_CLIENT_SECRET: bindings.secret(),
      GITHUB_APP_PRIVATE_KEY: bindings.secret(),
      SESSION_SECRET: bindings.secret(),
    },
  },
}));
