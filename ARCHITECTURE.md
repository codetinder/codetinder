# Architecture

codetinder.dev runs on one Cloudflare Worker (`codetinder-web`) with EU-jurisdiction D1, a GitHub
App, a setup wizard (`@codetinder/wizard`), and a composite GitHub Action (`codetinder/codetinder@v0`)
running `@codetinder/runner`.

## What runs today

```
visitor ──▶ codetinder.dev ──▶ Cloudflare Worker `codetinder-web` ──▶ D1 (EU)
   │                              ├─ static assets: Astro site (apps/site) + React SPA (apps/web)
   │                              ├─ /auth/github/* + /api/{auth,repos,rounds}/* (session cookie)
   │                              ├─ /api/cli/agent-auth/* (encrypted credential uploads, approved at /cli/auth/<id>)
   │                              ├─ /rounds/<id>/qr.svg, /qr.png (branded SVG & legacy PNG QR)
   │                              └─ /api/ci/* (GitHub Actions OIDC JWT)
   │                                    ▲
   │                                    │ OIDC bearer token (fresh per call)
   └─ GitHub PR ◀── codetinder[bot] ──┤ │
                                        └─ GitHub Actions job (`codetinder/codetinder@v0`: runner `generate|learn`)
                                              ├─ acpx (isolated HOME, read-only/edit copy)
                                              └─ project install/test (allowlisted env, no secrets)
```

- **One Worker, `codetinder-web`** (`apps/worker-web`), backed by **EU-jurisdiction Cloudflare D1**
  (`codetinder`). `scripts/assemble-assets.ts` merges the Astro marketing site (`apps/site`) and the
  React swiping SPA (`apps/web`, with its shell at `dist/_app/index.html` and bundles under
  `dist/assets/`) into `dist/`. `run_worker_first` routes `/api/*`, `/auth/*`, `/cli/*`,
  `/projects`, `/projects/*`, and `/rounds/*` to the Worker; every other path is served as a static
  asset or the site's 404 page.
- **Worker writes to GitHub without `workflows: write`** via single-repo GitHub App installation
  tokens (`codetinder[bot]`): closing unmerged setup PRs (`pull_requests: write`), one sticky PR
  comment per pull request (identified by a hidden HTML marker written by our App ID), `workflow_dispatch` learn runs
  (`2026-03-10` API with `return_run_details: true`), and learn proposals (commits via the Git Data
  API to preserve file modes and symlinks). Workflow setup (`codetinder/setup`) and removal
  (`codetinder/remove`) PRs are pushed from the developer's computer by
  [the wizard](apps/wizard/README.md), from a temporary shallow clone, so the App never touches
  `.github/workflows/`; so is its `codetinder/rotate-key` PR. Generated workflows only request
  `contents: read` and `id-token: write` with `persist-credentials: false`.
- **Three kinds of caller** on `@codetinder/api/github`:
  - **Signed-in visitors** (`/auth/github/start`, `/auth/github/callback`, `/api/auth/*`,
    `/api/repos/*`, `/api/rounds/*`). GitHub App OAuth with PKCE and one-time state cookie. The
    browser holds a random session cookie; D1 stores only its SHA-256 hash, GitHub user ID,
    username, and AES-GCM encrypted GitHub tokens (`SESSION_SECRET`) with a CAS `refresh_lease_until`
    lock so concurrent requests share a single refresh-token exchange. Viewing a round checks repo
    `pull` permission live against GitHub; swiping, **Done**, setup, removal, and clearing the agent
    credential require `push` (`write`, `maintain`, or `admin`). Session-authenticated mutations enforce same-origin checks
    and return `Cache-Control: no-store`.
  - **GitHub Actions workflow runs** (`/api/ci/*`). Verified against GitHub's OIDC JWKS (RS256,
    issuer `https://token.actions.githubusercontent.com`, audience `https://codetinder.dev`,
    `workflow_ref` matching `/.github/workflows/codetinder.yml@`, allowed event names) plus live
    check that the CodeTinder GitHub App is installed on the token's `repository_id`. Pull request
    metadata, comments, and commenter write permissions are always read from GitHub, never trusted
    from the runner.
  - **The wizard connecting an agent** (`POST /api/cli/agent-auth/requests` and
    `GET …/<id>/status`), which has no session: it may only leave a request for someone with write
    access to approve, and follow it with a poll token D1 stores as a hash ([agent credentials](#agent-credentials)).
- **D1 schema and invariants** (`apps/worker-web/migrations/`):
  - `0001_waitlist.sql`: `waitlist_entry`, written by `POST /api/waitlist` (the landing page's form,
    `@codetinder/api/waitlist`) under its own per-client rate limit.
  - `0002_rounds.sql`: `sessions`, `claims`, `rounds`, `swipes`, `storage_stats`, and `publications`.
  - `0003_agent_auth.sql`: `agent_auth`, one encrypted credential per repository (`gh:<id>`).
  - `0004_agent_auth_request_repo.sql`: `agent_auth_requests`, uploads waiting for approval keyed by
    `owner/repo` (`repo_key` lowercased for the per-repo cap).
  - `0005_clear_symmetric_agent_auth.sql`: no schema change; empties `agent_auth` and
    `agent_auth_requests` of ciphertext a repository's X25519 key can't open.
  - One round per commit is enforced by `claims(project_id, pr_number, head_sha)` with optimistic
    `version` CAS via `RETURNING`. Storing a round and linking its claim run in one D1 `batch`;
    `storage_stats.total_bytes` is maintained strictly by an `AFTER INSERT ON rounds` trigger so
    idempotent retries never double-count bytes.
  - Safety caps (`wrangler.jsonc` vars): 900 KB per round payload (1 MiB body limit), 5,000 rounds
    and 250 MiB per repository per UTC day, and an 8 GiB global round-payload headroom ceiling under
    D1's 10 GiB database limit.
  - `publications(round_id, ask_id, kind)` fences learn commits/PRs so retried `proposeLearn` calls
    return the already-created delivery.
  - Learning survives the merge. Once its pull request is merged, a learn run starts from the commit
    it became on the base branch, and proposes a pull request into that branch, never a push. A run
    the merge overtakes is refused with `PullRequestMerged` and starts the same ask again from there.
    Only a pull request closed without merging can't be learned.
- **Setup wizard (`apps/wizard`, [`@codetinder/wizard`](apps/wizard/README.md))**: bare
  `npx @codetinder/wizard@latest` is interactive for humans; `status` and `init` are non-interactive
  for coding agents (following [`https://codetinder.dev/install.md`](apps/site/public/install.md)),
  and `connect-agent` jumps straight to interactive agent login and browser approval.
  - Bare interactive mode checks the selected GitHub remote's fetched default branch up front, and
    clones only to open a pull request. A repository without CodeTinder goes through setup; one that
    has it gets a menu: connect or switch the coding agent, update the workflow and setup files,
    rotate the encryption key, or remove CodeTinder.
  - Interactive setup and removal create or delete `.github/workflows/codetinder.yml` and
    `.codetinder/config.json` in a temporary shallow clone (never touching the user's working tree
    or `.git`), push with plain `git`, and open a PR via `gh pr create` or a prefilled GitHub compare
    URL. Interactive setup shows a formatted diff of any agent-instruction pointer edit and asks
    explicitly before including it. It also makes the [repository key](#agent-credentials), saves
    the secret through `gh` or interactive clipboard copy-paste, and connects the coding agent.
  - `status` (read-only) and `init` (working-tree scaffold + keygen piped straight over stdin to
    `gh secret set`, never printing the private key and never editing agent rule files) let a coding
    agent set up files, tailor settings, place the `.codetinder/principles.md` rule in the right
    location(s) for that repository, and open a PR before handing GitHub App install and
    `connect-agent` to a person.
  - Connecting an agent (`connect-agent` or the bare wizard; see [agent credentials](#agent-credentials))
    is always interactive, needs no `gh`, and changes nothing until it has shown the full plan (key
    and source included) and been confirmed. Outside a clone, the developer enters `owner/repo` and
    `publicKey`.
  - Before the wizard opens a link in the browser, it asks.
- **GitHub Action ([`action.yml`](action.yml), `uses: codetinder/codetinder@v0`)**: a composite
  action, which the generated workflow calls after checking out the repository.
  - It sets up Node.js 26 and installs the `@codetinder/runner` version it pins into `runner.temp`,
    from there and with `NPM_CONFIG_USERCONFIG=/dev/null`, so a checked-out `.npmrc` or
    `node_modules/.bin` can't decide what is installed or run.
  - `codetinder-runner prepare` runs in its own step, without the `repo-private-key` input. `generate`
    or `learn` runs in the next one, with it as `CODETINDER_REPO_PRIVATE_KEY`.
- **Runner isolation (`apps/runner`, [`@codetinder/runner`](apps/runner/README.md))**: CI only.
  - `prepare` queries `/api/ci/agent-auth` via OIDC and installs `agy` only when the stored
    credential's agent is `agy`.
  - Antigravity runs with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=true`:
    a subscription's login is restored at `.gemini/antigravity-cli/antigravity-oauth-token`, and an
    API key needs `{"modelProvider":"gemini"}` in `.gemini/antigravity-cli/settings.json`.
  - `generate` and `learn` run the coding agent via pinned `acpx` in a stripped temporary copy of
    the checkout (no `.git`, no `.claude`/`.codex`/`.gemini`/`.grok`/`.agents`/`.agent`/`.cursor`/
    `.acpxrc.json`/`.mcp.json`/`.npmrc`/`node_modules`) with an isolated `HOME` holding only that agent's single credential. Optional `acpx.model` and `acpx.configOptions` in `.codetinder/config.json` pass straight through as `acpx --model` and `acpx exec --config-option` (`mode` and `model` are rejected in `configOptions`, and CodeTinder's own `mode` option always applies last). Project
    `install`, `format`, `typecheck`, and `test` commands run in an allowlisted environment with
    zero provider credentials or GitHub/OIDC tokens. For `format`, rewritten paths are passed via
    `CODETINDER_TARGET_FILE` and `CODETINDER_TARGET_FILES` (never shell interpolation).
  - **Targeted tests by default.** `test` in `.codetinder/config.json` is optional on GitHub. When
    omitted, the agent returns a single-line `testCommand` (at most 500 characters) targeting only
    the picked function or edited files — or `null` when no existing test covers them — and the
    runner executes it pinned to the repo's toolchain with a 5-minute per-invocation timeout and at
    most one read-only baseline retry if it fails on the unmodified checkout. If no baseline-passing
    command is found, CodeTinder proceeds without targeted tests and leaves full verification to the
    repository's own CI checks on the proposal PR. **Security model:** agent-suggested test commands
    run inside the secret-stripped sandbox and only on trusted-branch pull requests (forks are
    refused by both the workflow condition and the Worker), while the GitHub-hosted runner itself
    still has outbound network access. Repositories wanting stricter control can set a fixed `test`
    command in `.codetinder/config.json` to opt out of agent-suggested commands entirely.
- **Shared code (`packages/cli-core`)**, bundled into both: X25519 sealed boxes, shell and git
  sandboxing, the checkout's config reader, and error and server-origin helpers.
- **Analytics and logs**: The marketing site (`apps/site`) sends page views and closed-list events
  (`beta_cta_clicked`, `waitlist_*`, `demo_swiped`, `demo_finished`) to PostHog (EU cloud) behind
  the shared cookie banner, with session replay off. The swiping app (`apps/web`) runs no PostHog.
  Worker per-request invocation logs stay off so OAuth callback URLs and visitor IPs are not
  retained.
- **Deploy**: Merges to `main` are gated by `ci.yml` and deployed by `cd.yml` via
  `pnpm -F @codetinder/worker-web run deploy` (build site + app, apply D1 migrations, upload Worker
  secrets from `.env.schema`, deploy to `codetinder.dev`). After that, `cd.yml` publishes
  `@codetinder/wizard` and `@codetinder/runner`, each only when npm lacks its version, then tags the
  Action `v<runner-version>` and moves the floating `v<major>` (`v0`) tag to it; a prerelease runner
  gets no tag. It refuses to publish when `action.yml` pins another runner version.

### Agent credentials

A repository's agent credential is stored on codetinder.dev as ciphertext sealed to the repository's
public key, and the private key that opens it only in that repository's GitHub Actions secrets. The
GitHub App has neither `secrets` nor `workflows` write permission, so the Worker never holds the
private key and cannot edit workflow files.

```
wizard: set up ───────┬─ publicKey ──▶ .codetinder/config.json (git)
                      └─ CODETINDER_REPO_PRIVATE_KEY ──▶ GitHub Actions secret ───▶ workflow run
                                                                                       ▲
wizard: connect ─────── sealed to publicKey ──▶ agent_auth_requests                    │ read,
                                                      │ Approve at /cli/auth/<id>      │ renewed
                                                      ▼                                │ by CAS
                                               agent_auth ◀────────────────────────────┘
```

- **The repository key** is an X25519 keypair, one per repository, made once when the wizard sets the
  repository up. Each half is written `v1.<43 base64url characters>` (32 raw bytes).
  - The public half is pinned as `publicKey` in `.codetinder/config.json`. In bare interactive mode,
    the wizard reads it only from the selected remote's default-branch ref (never from
    codetinder.dev or a checked-out PR working tree). In `connect-agent`, it prefers the remote's
    default-branch ref, falls back to the working tree's `.codetinder/config.json` (only when one of
    the clone's remotes leads to the target repository, so an agent's unmerged setup branch works),
    prompts when the two differ, and always displays the key and its source for confirmation before
    encrypting. Outside a clone, the developer enters it. Sealed boxes guarantee confidentiality
    only; upload authorization rests on the browser approval step.
  - The private half is the GitHub Actions secret `CODETINDER_REPO_PRIVATE_KEY`: the single secret
    for every agent and both modes (subscription or API key), with no repository variables.
  - Rotating the encryption key in the wizard replaces the pair: it saves the new secret and
    proposes the new `publicKey` on `codetinder/rotate-key`, leaving
    `.github/workflows/codetinder.yml` alone. The agent then has to be connected again.
- **The ciphertext** is a versioned sealed box: `v1.` followed by the base64 of
  `ephemeral public key (32) || iv (12) || ciphertext || tag (16)`. X25519 between a one-off
  ephemeral key and the repository's public key, through HKDF-SHA-256 with info
  `codetinder-sealed-box:v1|agent-auth`, gives an AES-256-GCM key; the purpose tag keeps one kind of
  encrypted data from opening as another. The additional authenticated data is
  `codetinder-agent-auth:v1|<agent>|<epoch>|<generation>|<publicKey>`, so a ciphertext moved to
  another agent, upload, generation or repository key doesn't decrypt. The epoch is 16 random bytes
  minted each time an agent is connected, and which agent runs is stored in `agent_auth.agent`.
- **Approval.**
  1. The wizard detects `owner/repo` from local git remotes (offering a picker with the tracking
     upstream preselected when several exist), encrypts the credential to the repository's
     `publicKey`, and posts `{ repoFullName, agent, mode, epoch, ciphertext }` to
     `POST /api/cli/agent-auth/requests`. The answer is a link, a confirmation code (`XXXX-XXXX`,
     never in the link) and a poll token.
  2. `/cli/auth/<id>` resolves `owner/repo` to its immutable numeric `gh:<id>` using the signed-in
     visitor's GitHub session (working for private repos too once the App is installed; signed-in
     404s offer a generic install link without leaking repo metadata). Reading and deciding both
     need write access to the repository. The page is served with `Referrer-Policy: no-referrer`.
  3. **Approve** requires the GitHub App to be installed on the repository (`AppNotInstalled`
     otherwise), upserts the ciphertext into `agent_auth` keyed by `gh:<id>` at generation 1, and
     clears it from the request in one D1 `batch`; **Reject** clears it too. The wizard polls
     `GET …/<id>/status` until the server returns a terminal status (with an 11-minute relative
     local backstop). Decided rows stay readable for 5 minutes past `expires_at` (with ciphertext
     already cleared) so a late poll still observes the decision.

  Connecting writes nothing to GitHub: switching agents or renewing a subscription leaves the
  secret as it is.
- **Limits.** Anyone may create a request, so each lasts 10 minutes, at most 5 wait per repository and
  500 in all, and a client address gets 10 a minute (`AUTH_REQUEST_LIMIT`, namespace `2007`). The
  daily cron deletes expired ones, and so does each new request.
- **In a run.** `GET /api/ci/agent-auth` returns the ciphertext of the repository in the run's OIDC
  token. The runner decrypts it with `CODETINDER_REPO_PRIVATE_KEY`, masks the credential in the job
  log with `::add-mask::`, and gives the agent only that credential.
- **Renewed logins.** Codex, Grok and Antigravity subscriptions trade a single-use refresh token for
  a new one mid-run. After each prompt the runner seals a renewed login to the repository's public key
  as the next generation and saves it with `PUT /api/ci/agent-auth`, with no GitHub token involved.
  The write is a compare-and-swap on agent, epoch and generation:
  - A retry of a save that landed is answered as the first was.
  - `GenerationMismatch`: another run saved first.
  - `EpochMismatch`: the wizard has uploaded a new credential, and that one stays.
  - Runs share one repo-wide workflow concurrency group (`group: codetinder`, `queue: max`), and
    the wizard always signs these agents in inside a temporary home (`CODEX_HOME`, `GROK_HOME` +
    `GROK_AUTH_PATH` + `--leader-socket`, and `agy --gemini-dir`; the real `HOME` is untouched), so
    concurrent runs and desktop logins never race on one refresh token.
- **Clearing.** `DELETE /api/repos/<owner>/<repo>/agent-auth` (**Remove credential** on the
  repository's page) is for a deleted or replaced `CODETINDER_REPO_PRIVATE_KEY`. It needs push
  access, not the App installed, and answers `204` even when nothing is stored.
  `clearEncryptedRepoData` deletes everything encrypted for the repository's key: its `agent_auth`
  row and its pending uploads.

## The loop

One pull request, start to finish. The developer's say is the swipes, and accepting the proposal
unless the repository lets it push.

**1. Generate.** A round starts when a ready pull request is opened or marked ready, or when a
collaborator comments `@codetinder round` (drafts included). **There is one round per commit**:
before calling the coding agent, the runner claims the commit on the Worker, and only the winning
run proceeds. After a successful claim, the Worker adds a best-effort 👀 reaction to the asking
comment (or to the pull request when opened) so the contributor sees the run started without
creating an early comment that would suppress GitHub's ready notification. A collaborator's
`@codetinder round` on a commit that already has a round makes a fresh round that replaces it. Fork
PRs, `codetinder/` branches, and PRs that change no code stop before any agent call.

1. The agent reads the diff and picks one changed function worth judging. If none qualifies it
   declines with a reason. It answers to the `round` schema:
   - the function: its file and exact original text;
   - for TypeScript and JavaScript, its **context**: every definition the function depends on that
     its file declares or imports by a relative path, with the import lines of the packages it uses;
   - 4 to 8 **cards**. Each is the original function with **one change** applied on its own, never
     stacked on another card: one operation, named from Fowler's catalogue where one fits (Extract
     Function, Replace Loop with Pipeline, …). Every line the operation doesn't need stays
     byte-identical and behaviour is unchanged. A change a formatter or linter would settle is never
     a card. A card holds its **after** (the whole function with the change, plus any extracted
     helper), the operation and a sentence on what it changed, the **principle** it tests (a
     kebab-case id and one statement) with its **stance** (the after `supports` or `opposes` it),
     and its **kind**: `explore` (a principle the repository has no view on), `confirm`, `challenge`,
     `consistency` (a pair testing one principle with opposite stances; liking both halves cancels
     out) or `boundary` (a change right on the line between a principle and its exception).
   - The task gives the agent the repository's principles and its **questions** from the Worker:
     every principle a card has tested, with tallies and **age**, the number of judged rounds since
     a card on it last got a verdict. A card reuses an existing id when it tests the same idea, so
     swipes on different rounds add up. **Rounds stay fresh**: a question judged in one of the last
     3 judged rounds rests, and at least half of a round's cards must ask something that is not
     resting.
2. The runner checks the answer against its schema and the pick (the function's text appears
   exactly once in its file). `install` runs lazily: only when the picked file is TypeScript (for
   typechecking) or when running configured or agent-suggested tests. In a TypeScript project it
   writes the context and function as one file and typechecks it with the project's own compiler, as
   written and with each card's after swapped in: the original passing proves the context is
   complete; a card failing is dropped. **An answer that fails a check gets one correction**, with
   the full error handed back to the agent; a second failure ends the round with a comment.
3. It swaps each remaining card in for the original and runs the targeted (or configured) test
   command when available inside the secret-stripped sandbox. If `install` fails for a non-TypeScript
   file with an agent-suggested test command, the runner logs the failure and continues untested
   rather than failing the round (configured `test` commands and TypeScript files still fail hard).
   A failing card is dropped; a round needs at least 3 surviving cards.
4. The runner stores the verified round on the Worker with its commit, and `codetinder[bot]` posts
   or updates the sticky PR comment with the round link and QR code.

**2. Swipe.** The app shows the round one card at a time: the whole function with its change as an
inline diff, unchanged lines far from the change folded away. An info button says what operation the
card applies; a card never names its principle, so the developer judges the code, not a slogan. A
like means "I prefer the after", a dislike "I prefer the original". Hovering a name shows its
definition from the context. Each verdict saves immediately, so teammates with push access can swipe
the same round; **Undo** takes back the last. **Done** freezes the swipes and triggers the
repository's GitHub Actions `learn` workflow via `workflow_dispatch`.

**3. Learn and propose.**

1. The runner fetches the round and its frozen swipes and hands the agent the original function once
   and each swiped card as a unified diff against it, with its likes and dislikes, the current
   principles, and the round's **evidence** from the Worker: every verdict earlier rounds' cards got
   on each principle the round tests, and the newest card that confirmed it and that contradicted
   it. Learn sees what the developer saw, never what generate meant a card to test. It answers with
   **operations on the doc**, never the whole doc, and code applies them so untouched principles
   stay as they are:
   - `strengthen` and `weaken` move a principle one strength (`tentative`, `moderate`, `strong`); a
     `tentative` one weakened is dropped. `drop`, `merge` and `reword` do what they say; `add` files
     a new `tentative` principle.
   - `narrow` is what learn tries first when a card contradicts a principle: it names what the
     contradicting cards share that the confirming ones lack and adds an **exception**: where the
     principle doesn't hold and what to do there. Code applies it only when every cited card was
     shown and the cards against the principle hold at least 2 net swipes, so one stray swipe never
     makes an exception. An exception is its own `tentative` principle under its parent.
   - A round makes at most 4 operations, at most one per principle, and the doc holds at most 20
     principles, exceptions included. An operation that breaks a rule is skipped, never the whole
     answer, and the comment names each skipped one.

   A doc edited out of CodeTinder's format is converted back by the agent, keeping every rule. The
   agent also reads the team's written rules (agent instruction files, `CONTRIBUTING.md`). They stay
   the team's, never copied into the principles; but the swipes win: a rule that a principle
   contradicts comes back as an edit, quoted exactly with its replacement, for a person to review.
2. The agent rewrites the pull request's changed code to the updated principles, changing only what
   the principles call for and keeping behaviour unchanged.
3. The runner collects patches from the isolated workspace copy, rejecting any change outside the
   PR's rewritable files (config, CI, manifests, lockfiles, tests), symlinks, or mode changes so a
   rewrite cannot loosen tests that judge it. Accepted patches are applied temporarily to the
   checkout to run the formatter (if configured) and sanity-check with the targeted (or configured)
   test command when available, with one retry on failure. As in `generate`, an `install` failure
   for a non-TypeScript rewrite with an agent-suggested test and no configured `format` logs and
   applies untested (configured `test`, configured `format`, and TypeScript files still drop the
   rewrite). Failing tests twice drops the rewrite and proposes only the principles.
4. The Worker commits the principles and rewrite through the GitHub Git Data API (preserving file
   modes and symlinks), opening a proposal PR (or pushing directly if configured and the PR is still
   open) and updating the PR comment with what it learned and changed.

## The principles doc

The product. A markdown file in the developer's repo, always `.codetinder/principles.md`, versioned
and reviewed like code:

- Each principle is a heading with a stable id, unique across the doc, a strength (`tentative`,
  `moderate`, `strong`) and one statement on one line. A principle may hold one **exception**, a
  `#### Exception · <id> · <strength>` heading under it.
- **At most 20 principles**, exceptions included, so an agent reads the whole doc.
- **Sections by language, always**: `## General`, then `## <language>` sections in the order of the
  fixed list in `packages/core/src/languages.ts`. A step reads only the sections that apply.

  ```markdown
  <!-- codetinder principles · format 3 · edit freely, keep the ids -->
  # Coding principles

  ## General

  ### early-returns · strong
  Return early on a failed check instead of nesting the happy path in `if` blocks.

  #### Exception · inline-single-use-values · tentative
  A value used once that is a single call or property access stays inline where it is used.
  ```

- **The evidence stays on the server**: which swipes taught each principle is in the record, not the
  doc, which holds only what was learned.
- **People edit it like code.** Learn starts from the doc as it is in the repo, so a reworded, added
  or deleted principle is kept unless new swipes contradict it. Every learn run writes the doc back
  exactly as core renders it; a doc that parses but isn't normalised, or one from an older format,
  is rewritten in a proposal that says so.
- **Agents find it through a pointer** setup adds to the repo's agent instruction files: the
  principles take precedence over the repo's other style guides.

## Packages

```
packages/core        the domain: functions, context, cards and their diff, rounds, swipes,
                     principles, the doc format, GitHub setup/notes/commands, and each LLM step's
                     task and output schema. Pure TypeScript, no I/O.
packages/api         the API contracts (`HttpApi`): `@codetinder/api/github`,
                     `@codetinder/api/waitlist`, and shared round/run/ask IDs.
packages/github      the GitHub adapter: App JWT, OAuth PKCE, Actions OIDC verification, REST/GraphQL
                     client (Git Trees & Git Data commits), and pure-TS QR PNG encoder.
packages/ui          the design both front ends share: Tailwind theme, `cn`, the brand marks,
                     the round's card and deck.
packages/cli-core    what the wizard and runner share: sealed boxes, shell and git sandboxing,
                     checkout config, errors, test helpers. Private, bundled into both.
apps/wizard          `@codetinder/wizard`, interactive wizard plus agent-friendly `status`, `init`, and `connect-agent`.
apps/runner          `@codetinder/runner`, the CI-only `prepare`, `generate` and `learn`.
action.yml           the composite GitHub Action `codetinder/codetinder@v0`, which runs the runner.
apps/site            the marketing site (Astro).
apps/web             the swiping app and repo dashboard (React SPA).
apps/worker-web      the Cloudflare Worker serving the site, app, GitHub sign-in, and round API over D1.
```
