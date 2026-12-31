# @codetinder/worker-web

codetinder.dev's one Worker, `codetinder-web`: the marketing site (`@codetinder/site`) and the swiping
app (`@codetinder/web`) as static assets, the waitlist, signing in with GitHub, and the round and
encrypted agent credential API over D1.

| Path | Who answers |
| --- | --- |
| `POST /api/waitlist` | the landing page's signup form (`GET`, `HEAD`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` return `405`) |
| `/api/auth`, `/api/repos`, `/api/rounds` | the API for a signed-in person's pages, by session cookie |
| `…/api/repos/<owner>/<repo>/setup-plan`, `POST …/setup/close` | what adding CodeTinder would change, read only; closes an open setup pull request |
| `DELETE /api/repos/<owner>/<repo>/agent-auth` | wipes the repository's encrypted credential and the uploads waiting for it (`204`, also when there is none) |
| `/api/cli/agent-auth/requests`, `…/<id>/status` | the wizard (`npx @codetinder/wizard@latest`): leaves an encrypted credential to approve, and follows it by its poll token |
| `/api/cli/agent-auth/requests/<id>`, `…/approve`, `…/reject` | the page that approves it, by session cookie |
| `/api/ci` | the API for `@codetinder/runner` in a run of `.github/workflows/codetinder.yml`, by its OIDC token; `/api/ci/agent-auth` reads and rotates its encrypted credential |
| `/auth/github/start`, `/auth/github/callback`, `POST /auth/logout` | signing in and out |
| `/projects`, `/projects/*`, `/rounds/*`, `/cli/*` | the app's one HTML file, `dist/_app/index.html` |
| `/rounds/<id>/qr.svg`, `/rounds/<id>/qr.png` | a branded SVG (and legacy PNG) QR code of the round's link |
| anything else | a file of the site, or its 404 page |

The API's contract is `@codetinder/api/github`, and the waitlist's `@codetinder/api/waitlist`; what
the API does on GitHub is `@codetinder/github`. In
`src/`, `http/` is the transport, `services/` the domain, and `platform/` the bindings and config.

## What it trusts

- **A person** is whoever GitHub says they are, and may do what GitHub says they may: the repository is
  asked about on every request, with their own token. Anyone who can read it sees its rounds; swiping,
  Done, the setup plan, closing a setup pull request and clearing the agent credential need push access.
  Clearing it needs no app install, so someone who has removed the app can still wipe what is stored. Their GitHub tokens are encrypted in D1 under
  `SESSION_SECRET`, and their session cookie is stored only as its hash.
- **A workflow run** is whatever its OIDC token says, in a repository the app is installed on. The pull
  request, the comment that asked and who wrote it are read from GitHub, never from the run. A learn
  run's files are checked again here against what the pull request changes: an agent worked in it.
- **The wizard** (`npx @codetinder/wizard@latest`) is trusted with nothing: what it uploads names a repository as `owner/repo`,
  and counts only once someone with write access to it approves it at `/cli/auth/<id>`, where that name
  is resolved on GitHub to the repository's id. The credential is ciphertext, and the key that opens
  it, `CODETINDER_REPO_PRIVATE_KEY`, is never sent here ([how](../../ARCHITECTURE.md#agent-credentials)).
- **What lands on GitHub** is written by `codetinder[bot]`, with a token for that one repository. Each
  write can be sent again: a claim has an owner, a comment has a marker, a proposal has its own branch.

The limits are `env` text bindings in `cloudflare.config.ts`: rounds and bytes a repository may add
in a UTC day, and bytes the whole database may hold. Each client address gets 10 credential uploads
a minute (`AUTH_REQUEST_LIMIT`, namespace `2007`); at most 5 wait for approval per repository and
500 in all, for 10 minutes each.

A daily cron (03:00 UTC) deletes expired sign-in sessions and expired credential uploads.
`agent_auth` (`migrations/0003_agent_auth.sql`) holds each repository's credential, by its id, and
`agent_auth_requests` (`migrations/0004_agent_auth_request_repo.sql`) the uploads, by its name in any
casing. `migrations/0005_clear_symmetric_agent_auth.sql` empties both of ciphertext that a
repository's X25519 key can't open.

The Worker opens no pull request that adds or removes CodeTinder's workflow: its GitHub App can't
write workflow files.

## Run it

```sh
cp .dev.vars.example .dev.vars            # in this directory, once
pnpm -F @codetinder/worker-web dev        # port 8791, CODETINDER_WORKER_PORT to change it
pnpm -F @codetinder/worker-web test
```

`dev` assembles whatever the site and the app have built into `dist/`, applies the migrations to a
local D1 and starts `cf dev`. Build them first (`pnpm -F @codetinder/site build`,
`pnpm -F @codetinder/web build`) to see them. Without a `.dev.vars` every request to the Worker fails;
to sign in, put a GitHub App of your own in it.

```sh
curl -si localhost:8791/does-not-exist | head -1    # HTTP/1.1 404 Not Found, with the site's 404 page
curl -s localhost:8791/api/auth/me                  # {"code":"UnauthorizedError", …}
```

After a change to `cloudflare.config.ts`, run `pnpm -F @codetinder/worker-web cf-typegen`.

The tests run the real app and its SQL over an in-memory database with every migration, against a
GitHub in memory (`src/test-github.ts`) that has real branches, commits and file modes.

## The GitHub App

Its permissions: Contents, Pull requests and Actions read and write, Issues read and write
(pull request comments and reactions), Metadata read. Its callback URL is `https://codetinder.dev/auth/github/callback`.
It needs no webhook. It must never be given the Secrets permission, so that nothing here can touch
`CODETINDER_REPO_PRIVATE_KEY`.

## The waitlist

GitLab waitlist signups are open on the landing page (`#join`, sending `platform: 'gitlab'` and
`consent: 'v2'`; the API still accepts `v1` and all platforms). `POST /api/waitlist` adds an address
and answers `{"status":"joined"}`, whether it was new or already listed. Each client address gets 5
signups a minute (`SIGNUP_LIMIT`), apart from the allowance of the rest of `/api`; the body is JSON
of at most 1,024 bytes, with no query string, and a browser may post it only from our own origin
(`CODETINDER_URL`). A filled hidden field is a bot: answered as a success, stored nowhere.

The table (`migrations/0001_waitlist.sql`, whose comments say what each column is for) holds what
people left there, so **it is never edited or dropped without a decision**.

### Reading the list

Needs the `cf` CLI signed in (`cf auth login`) to the account that holds the Worker, whose id is
`accountId` in `cloudflare.config.ts`. `<DB_ID>` is the D1 `id` there.

```sh
export CLOUDFLARE_ACCOUNT_ID=<accountId from cloudflare.config.ts>

# How many people are on it
cf d1 query <DB_ID> --sql "SELECT COUNT(*) AS people FROM waitlist_entry"

# Everyone, oldest first
cf d1 query <DB_ID> --sql "SELECT email, platform, datetime(joined_at / 1000, 'unixepoch') AS joined_utc FROM waitlist_entry ORDER BY joined_at"
```

### Removing one person

When someone asks to be removed, delete their row, then answer them. The address is matched the way
it was stored (trimmed, lower-cased); a `'` in it is written `''`.

```sh
cf d1 query <DB_ID> --sql "DELETE FROM waitlist_entry WHERE email_normalised = lower(trim('person@example.com'))"
```

## Deploying

`pnpm -F @codetinder/worker-web run deploy` builds the site and the app, applies the migrations to the remote
database and deploys the Worker to the domains declared in `cloudflare.config.ts`.
It needs the baymutt environment named in `.env.schema`.

The D1 database was made once by hand, and its id is in `cloudflare.config.ts`:

```sh
cf d1 create --name codetinder --jurisdiction eu
```

**Everything is stored in the EU.** A jurisdiction can only be set when a database is created, so
a database in another place would be a new one with the rows copied over. The Worker and its
config need nothing for it: the binding, `cf d1 migrations apply` and
`cf deploy --no-provision` reach the database by its id, from wherever the Worker runs.

The Worker's secrets are the items of `.env.schema` without `@internal`: the GitHub App's id, client
and private key, and `SESSION_SECRET`. A deploy uploads them, and fails if one is empty. Workers Logs
keep the Worker's own logs but not the per-request invocation logs (`cloudflare.config.ts`), which record each
request's URL and metadata that Cloudflare does not list.
