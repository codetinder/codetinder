# Architecture

Two parts. [What runs today](#what-runs-today) is the open GitHub beta at codetinder.dev (Cloudflare
Worker + D1 + GitHub App + a setup wizard and a GitHub Action).
[The hackathon version](#the-hackathon-version-parked) is the design of the original GitLab Duo
version (Cloud Run + Firestore), kept parked in the tree and gated by CI as reference for future
GitLab CI support.

## What runs today

```
visitor ──▶ codetinder.dev ──▶ Cloudflare Worker `codetinder-web` ──▶ D1 (EU)
   │                              ├─ static assets: Astro site (apps/site) + React SPA (apps/web)
   │                              ├─ /auth/github/* + /api/{auth,repos,rounds}/* (session cookie)
   │                              ├─ /api/cli/agent-auth/* (encrypted credential uploads, approved at /cli/auth/<id>)
   │                              ├─ /rounds/<id>/qr.png (pure-TS QR PNG)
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
    the checkout (no `.git`, no `.claude`/`.codex`/`.gemini`/`.grok`/`.agents`/`.mcp.json`/`.npmrc`/
    `node_modules`) with an isolated `HOME` holding only that agent's single credential. Project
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
  (`waitlist_*`, `demo_swiped`, `demo_finished`) to PostHog (EU cloud) behind the shared
  cookie banner, with session replay off. The swiping app (`apps/web`) runs no PostHog. Worker
  per-request invocation logs stay off so OAuth callback URLs and visitor IPs are not retained.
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

## The hackathon version (parked)

CodeTinder first ran as a GitLab Duo flow, a round API on Google Cloud Run with Firestore, and a
React app for swiping. This part describes that design as it ran. Nothing in it is deployed, and the
GitLab group it ran in is archived, so the flow can no longer be released or run by its author. The
next version replaces the Duo flow with an ordinary CI job on GitHub and GitLab and keeps the rest
of the design; what GitLab's platform does and does not allow was learned the hard way, and the
parts of the design that exist because of it say so.

### Shape

```
developer ── pushes ──▶ merge request ── trigger ──▶ Duo flow `codetinder` (on a CI runner)
    │                     ▲                            ├─ Duo agent: the LLM steps
    │                     │ notes, commits             └─ `flow-steps`: everything else
    │                     └─────────────────────────────────┤       ▲
    │                                     rounds, ID token  ▼       │  the flow-steps bundle
    └── swipes on ─────────────────────────────────────▶ the server (Cloud Run) ──▶ Firestore
                                                               │
                                                               └── GitLab API, as the developer ──▶ MR notes
```

- **The automation is one Duo flow**, `codetinder`, run by its own service account. Its triggers
  are the only entry points; there is no webhook server.
- **The LLM work is done by the flow's Duo agent**, on GitLab's model and credits. A flow sees no
  custom CI/CD variables, so it holds no API key of ours.
- **Everything deterministic is `flow-steps`**, an internal CLI the flow downloads from the server
  and runs on the runner: reading the MR, checking the agent's pick, running the tests, uploading
  the round, writing the principles doc. People never run it.
- **The server** is one Cloud Run service: the swipe app, an API keeping the record of every round
  (the picked function, its context, its cards) and every swipe (who, which verdict, when), and the
  `flow-steps` bundle. The app signs the developer in with GitLab OAuth; the API lets them read a
  round only if GitLab lets them read its project's code.
- **The rest lives in GitLab**: the trigger comments and proposals in the MR, principles in the repo.

### The loop

One merge request, start to finish. The developer's say is the swipes, and accepting the proposal
unless the project lets it push.

**1. Generate.** A round starts the ways the project chose: when an MR is opened or marked ready,
when the flow's service account is added as a reviewer, on every push; and always when a developer
asks, with a comment `@<handle> round`. A run does not know much from its event (an MR event's goal
is only the MR's IID), so the CLI reads the rest through the API. **There is one round per
commit**: before the agent, which is billed per call, the run claims the commit on the server, and
only the run that gets it goes on. A developer's ask on a commit that has its round makes a fresh
round that replaces it as the commit's. A fork's MR, and an MR that changes no code (prose, images,
lockfiles), stop at routing, before any agent call.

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
     and its **kind**: `explore` (a principle the project has no view on), `confirm`, `challenge`,
     `consistency` (a pair testing one principle with opposite stances; liking both halves cancels
     out) or `boundary` (a change right on the line between a principle and its exception).
   - The task gives the agent the project's principles and its **questions** from the server: every
     principle a card has tested, with tallies and **age**, the number of judged rounds since a card
     on it last got a verdict. A card reuses an existing id when it tests the same idea, so swipes on
     different rounds add up. **Rounds stay fresh**: a question judged in one of the last 3 judged
     rounds rests, and at least half of a round's cards must ask something that is not resting.
2. `flow-steps round` checks the answer against its schema and the pick (the function's text appears
   exactly once in its file). In a TypeScript project it writes the context and function as one file
   and typechecks it with the project's own compiler, as written and with each card's after swapped
   in: the original passing proves the context is complete; a card failing is dropped. **An answer
   that fails a check gets one correction**, with the full error handed back to the agent; a second
   failure ends the round with a note.
3. It swaps each remaining card in for the original and runs the project's tests. A failing card is
   dropped; a round needs 3 that pass. No parser is involved, so any language whose tests the runner
   can run works; outside TypeScript and JavaScript there is no context and no typecheck. An install
   or test failure before any change blames the sandbox in the note, and when the agent config can
   fix it, [a fix is proposed](#the-sandbox-fix). The check stops itself at 28 minutes.
4. `flow-steps round` stores the verified round on the server with its commit, and posts a note on
   the MR: what was picked, how many cards ask outside the last 3 judged rounds, the round's link and
   that `@<handle> round` deals a fresh one. When the service account is a reviewer yet to review,
   the note is its review, so "re-request review" is the one click for a new round.

**2. Swipe.** The app shows the round one card at a time: the whole function with its change as an
inline diff, unchanged lines far from the change folded away. An info button says what operation the
card applies; a card never names its principle, so the developer judges the code, not a slogan. A
like means "I prefer the after", a dislike "I prefer the original". Hovering a name shows its
definition from the context. Each verdict is saved as the developer swipes, so teammates can swipe
the same round; **Undo** takes back the last. **Done** records an **ask** on the round for the
swipes as they are (the server refuses swipes a learn run has learned or is learning), then replies
to the round's note as the developer, mentioning the service account: `@<handle> learn <round id>`.
Being the developer's own comment, it fires the mention trigger. The page follows the run through
**Learning…**, **Learned ✓** and **Learn again** (no start within 5 minutes, no end within 100, or a
failure); if GitLab never starts the run, the page posts the mention again once by itself, since the
server has no token to post as the developer.

**3. Learn and propose.** The mention starts the flow again.

1. `flow-steps` fetches the round and its swipes and hands the agent the original function once and
   each swiped card as a unified diff against it, with its likes and dislikes, the current
   principles, and the round's **evidence** from the server: every verdict earlier rounds' cards got
   on each principle the round tests, and the newest card that confirmed it and that contradicted it.
   Learn sees what the developer saw, never what generate meant a card to test. It answers with
   **operations on the doc**, never the doc, and code applies them, so a principle no operation
   names stays exactly as it is:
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
     answer, and the note names each skipped one.

   A doc edited out of CodeTinder's format is converted back by the agent, keeping every rule. The
   agent also reads the team's written rules (agent instruction files, `CONTRIBUTING.md`). They stay
   the team's, never copied into the principles; but the swipes win: a rule that a principle
   contradicts comes back as an edit, quoted exactly with its replacement, for a person to review.
2. `flow-steps render` applies the operations to the doc as checked out and writes it.
3. The agent rewrites the MR's changed code to the principles with Duo's file tools (no shell),
   changing only what the principles call for, keeping the project compiling with behaviour
   unchanged.
4. `flow-steps verify rewrite` first reverts every change the rewrite may not make: a file the MR
   doesn't change, or one that decides whether the tests pass (config, CI, manifests, lockfiles, the
   tests themselves), so a rewrite can't loosen the tests that judge it. It then runs the tests. On
   failure the agent gets the end of the output and one retry; failing again, the rewrite is dropped
   and only the principles are proposed. Tests failing after the retry run once more on the MR's
   code: if they fail there too, the note blames the sandbox.
5. `flow-steps propose` delivers the principles and the rewrite as the project's config says,
   through GitLab's commits API, naming each file it commits: `merge-request` (the default; a commit
   on a new branch `codetinder/learn-<round id>-<time>` and an MR into the MR's branch) or `push` (a
   separate commit on the MR's branch, guarded by each file's `last_commit_id`, falling back to the
   MR if someone changed a file since). It replies in the Done thread with what it learned and
   changed. The MR itself is still reviewed and merged by a human.

### Inside a run

- **Routing.** The flow's first step downloads `flow-steps` and runs `flow-steps route`, which prints
  one word; a conditional router matches it exactly (`generate`, `learn`, `sweep`), and any other
  word ends the run. The route comes from the event: a mention's last command (`learn <round id>` or
  `round`), or the trigger context (`merge_request`, `merge_request_ready`, `assign_reviewer`,
  `pipeline_hooks`). A closed MR, one from a `codetinder/` branch and a draft on a plain open event
  are skipped silently.
- **One round per commit, enforced by a claim.** `POST /api/claims` answers `Claimed` to one run;
  `Busy`, `Tried` and `HasRound` end the run silently. Duplicates are common: GitLab sometimes starts
  two sessions for one pipeline. A developer's ask carries the note id of the ask, and GitLab's note
  ids only grow, so a newer ask retakes a commit that has its round while a delayed run of an older
  ask is answered as the claim stands. A claim with no round and no ending older than the run's
  timeout (the sum of its steps' limits, 81 minutes for a round) can be taken by a new run. The
  cost of a slower live run losing its claim is a second billed run, never two rounds for one claim.
  Each claim has an owner: the run writes its id to `/tmp/codetinder/claim.json`, every later
  request names it, so a retried request after a lost answer is answered as the first was.
- **Agent steps move data through files.** Each starts from `flow-steps task <step>`, which writes
  the task and its output schema to `.codetinder/task.md`; the agent reads it with `read_file`, saves
  its answer with `create_file_with_contents`, and the next `flow-steps` step decodes it against the
  schema. Files, because Duo's file tools reach only untracked paths in the repo and `run_command`
  output is cut above about 50 KB. Each `flow-steps` step prints a last stdout line as its verdict
  (`verified`, `skipped: <reason>`, `failed: <reason>`), since the flow cannot see an exit code.
- **Project commands run in a sandbox.** The config, `.codetinder/config.json`, holds `install`,
  `test`, `proposal` and `tone`, every field filled in so no default hides in the code. `test` is the
  only gate on a rewrite; a project that wants a typecheck puts it in `test`. The commands run on the
  Node and package manager the repo's root pins. The sandbox writes only to the checkout and `/tmp`,
  so each command gets a home and git hooks path under `/tmp`; their environment leaves out the
  flow's tokens. It reaches only gitlab.com, so the setup adds the project's package registry and
  the server to `network_policy.allowed_domains`.
- **Reaching the server.** The setup declares an ID token, `CODETINDER_ID_TOKEN`, with the server's
  audience: a JWT GitLab signs for each run, naming the project, sent as the bearer token on every
  call. Calls to the server and to GitLab's API retry a transient failure up to three times.
- **Notes** are posted by `flow-steps` with the run's token, so the service account authors them,
  rendered from tested code in the project's `tone` (`mischievous` or `plain`).

### The server

One Cloud Run service, `apps/server`, serving two static builds (the marketing site, `apps/site`,
and the app, `apps/web`, a React SPA), the API and the `flow-steps` bundle. A path the marketing
build has a file for is served from it, `/assets/*` is the app's bundle, and anything else gets the
app's `index.html`, which shows its own "No page here". One origin keeps the sign-in redirect, the
browser's token and every note's `/rounds/<id>` link where they were.

- **The app's pages.** `/rounds/<id>` is a round to swipe; `/projects` the developer's matches;
  `/projects/<id>` one match: its state and next step, **When to start a round**, **Sweep**, the
  principles doc on its default branch and Remove. Each reads GitLab in the browser as the developer,
  through `packages/gitlab`, whose calls retry only what is safe to repeat.
- **How rounds start is a setting on GitLab's trigger**, with no storage of ours: the page reads the
  trigger's events and filter and writes them back whole. Opened is `merge_request` filtered to
  `action eq created` plus `merge_request_ready`; reviewer is `assign_reviewer`; push is
  `pipeline_hooks` filtered to a running push pipeline off the default branch. The mention is
  always on. Only a developer who may manage the flow can change them.
- **Two kinds of caller.** A **flow** sends its GitLab ID token, checked against GitLab's published
  keys (issuer, audience, `pipeline_source` `duo_workflow`), and acts for the token's `project_id`
  only. A **developer** signs in with GitLab OAuth (PKCE, in the browser, scope `api`: posting a note
  needs it); the API asks GitLab who they are and whether they can read the round's project's code,
  every request, cached briefly, and never stores the token.
- **Routes**, defined once with Effect's `HttpApi` in `packages/api`; the server implements them and
  `flow-steps` and the app call the client derived from them:
  - `POST /api/rounds` (flow): stores a round, only for the run holding its commit's claim (else
    409); answers a 12-character base62 id, the same id to the owner repeating the call.
  - `GET /api/rounds/<id>` and `GET …/swipes`, `…/evidence`, `…/learn` (the project's flow, or a
    developer who can read its code): the round, every developer's verdicts, what earlier rounds say
    about each principle, and where learning stands (`NotLearned`, `Learning`, `Learned`,
    `Unfinished`), judged against the deadlines by the server's clock.
  - `PUT …/swipes` and `GET …/swipes/mine` (developer): save and resume one's own verdicts.
  - `POST …/done`, `…/done/retry`, `PUT …/done/note` (developer): record an ask for the swipes as
    they are; refused with 409 when a run has learned or is learning them; ask once more by itself
    when the first never started; tie the ask to the reply's note id, once.
  - `POST …/learn` (flow): a learn run's report, `Started`, `Finished` or `Failed`, which applies
    only to the latest ask tied to that note, so a superseded run or a duplicate session can't move it.
  - `POST /api/claims` and `POST /api/claims/end` (flow): claim a commit, give the claim up.
  - `GET /api/sweeps/<project id>`, `PUT …/threshold`, `POST …/claim`, `…/finish`, `…/stop`, `…/end`:
    the project's sweep, and the owner-only writes that run it ([the sweep](#the-sweep)).
  - `GET /api/projects/<project id>/questions` (flow): the project's questions, from its latest 50
    rounds and their swipes.
  - `GET /flow-steps/v1.js`: the bundle of this deploy. `GET /rounds/<id>/qr.png` (anyone): a QR
    code of the round's URL for the MR note, unauthenticated because GitLab fetches note images
    through its proxy.
- **Storage** is Firestore (native mode) behind a `RoundStore` service. The guarantees are the design:
  - `claims/<project>_<MR IID>_<head sha>`: the run holding the commit's claim, when it was claimed,
    and when it ended without a round or the round it got. **Created only if absent**, so of runs
    racing on one commit exactly one gets it; **every later write is made only at the version it was
    read at**, so a stale or repeated one can't land on a claim that changed since.
  - `rounds/<round id>`: the project, MR IID, commit, the round, when it was stored, and its latest
    ask as JSON (its id, the swipes it covers, when asked, whether a retry, the reply's note id, how
    its run started and ended). **Storing a round and putting its id on its claim is one atomic write
    preconditioned on the claim's version.** Every write to the ask is made only at the round's
    version, so a second Done racing the first is refused rather than overwriting it.
  - `swipes/<round id>_<user id>`: the developer and their verdicts, when they last swiped.
  - `sweeps/<project id>`: the threshold, and the last sweep, the latest stop, the carry-over and the
    claim as JSON. Created only if absent, then written at the version read.

  The questions query needs a composite index on `rounds` (project, creation time descending). The
  layer speaks Firestore's REST API with `fetch`, authenticated by the service account's token from
  Cloud Run's metadata server, so the handler stays web-standard. Only the server reaches the
  database. A document is at most 1 MiB, so the API refuses a round above 900 KB, and a request body
  above 1 MiB is answered 413 before a route parses it. Outbound calls give up after 10 seconds.
- **Region `us-east1`**, where GitLab.com and its hosted runners run, since every request comes from a
  runner or calls GitLab. Node and Cloud Run appear only in the entry point, Firestore only in the
  `RoundStore` layer.

### The sweep

A round reaches one MR's code; the sweep brings the rest of the default branch back in line with the
principles. It runs on a `pipeline_hooks` run for a successful pipeline on the default branch, from
a second trigger the app sets up, and **Sweep now** starts one by hand.

- **Is one due?** `route` claims the sweep, then counts the lines of code added since the last
  sweep's commit (`git diff --numstat`; the first sweep walks back along first parents until the
  count reaches the threshold, at least 100 lines). Under the threshold, or with an open sweep MR,
  it gives up the claim and ends.
- **What breaks the principles.** The agent answers every function that breaks a principle in the
  changed files and the carry-over, worst first, with the principles' ids and why. `sweep pick` keeps
  those that exist, once each, rewrites the first 20 and carries the rest over (at most 200). An
  answer it rejects gets one correction, as a round's does.
- **The rewrite** is learn's: the agent rewrites exactly the kept functions, and `verify sweep`
  reverts everything outside their files and runs the tests, with one retry.
- **The proposal.** `sweep propose` asks for the claim again (a check that outlasted the claim's 101
  minutes publishes nothing), commits the changed files on `codetinder/sweep-<date>-<time>` and
  opens an MR into the default branch listing each function and the principle it now follows. A
  stopped sweep (`Answer`, `Tests`, `Sandbox`, `GitLab`, `Error`) leaves the last sweep's commit
  alone, so the next counts from where the last finished one did and no code goes unswept.

### The sandbox fix

When a round or learn run fails before any change and the agent config can fix it, `flow-steps`
proposes the fix as an MR into the default branch, never committing to it: a blocked host goes into
`network_policy.allowed_domains`, and a missing system library is installed with `microdnf` in
`setup_script` (each library mapped to its package by a table checked against UBI 9's metadata),
merged into the team's `.gitlab/duo/agent-config.yml` without touching its keys or comments. One fix
MR is open at a time, new fixes are committed onto it, and a fix the team closed is never proposed
again.

### The principles doc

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

### Installing in a project

**Add a project** in the app, as the developer, through GitLab's API:

1. **Enable the flow.** Enables the public `codetinder` flow from the AI Catalog, pinned to its
   latest version, which creates its service account and trigger.
2. **Open the setup MR**, "Add CodeTinder 💘" from `codetinder/setup`, which adds to
   `.gitlab/duo/agent-config.yml` the network hosts, the ID token and a `setup_script` installing
   `libatomic` (Node 25 and later link it and the default image lacks it), merged into the team's own
   file; `.codetinder/config.json` with the install and test commands guessed from the lockfile; an
   empty principles doc; and the pointer section in each agent instruction file.

Merging that MR is the whole install; a half-done add shows **Finish setup**. The project needs the
Duo Agent Platform with triggers (Premium or Ultimate), and its runs use its own namespace's GitLab
Credits. **Remove** deletes the flow's consumer (which removes its trigger and service account),
closes an open setup MR and opens "Remove CodeTinder 💔" deleting only `.codetinder/config.json`.

### Versions and upgrades

One version number covers the flow shell, `flow-steps`, the API, the round format and the doc format,
released together by CI.

- **The flow is a thin, stable shell**: its YAML holds the steps and generic agent instructions only.
  Each LLM step's task and output schema live in `packages/core`, and `flow-steps` decodes the
  agent's answer against the same schema before acting on it.
- **Within a major, upgrades are automatic.** The flow's first step downloads
  `flow-steps/v<major>.js` from the server, which carries the bundle in its own image, so each
  deploy ships the steps and the API they call together. The bundle is one file with no
  dependencies, built to run on the flow's default image's Node 20, which CI checks.
- **A new major is a new shell**: a project stays on the catalog version it enabled until a
  Maintainer moves it with **Update**. Releases come only from CI, never by hand, since every run
  executes the latest release on the project's runner.

### Packages

```
packages/core        the domain: functions, context, cards and their diff, rounds, swipes,
                     principles, the doc format, GitHub setup/notes/commands, and each LLM step's
                     task and output schema. Pure TypeScript, no I/O.
packages/api         the API contracts (`HttpApi`): `@codetinder/api/github` and
                     `@codetinder/api/waitlist` (live), and the parked round contract.
packages/github      the GitHub adapter: App JWT, OAuth PKCE, Actions OIDC verification, REST/GraphQL
                     client (Git Trees & Git Data commits), and pure-TS QR PNG encoder. Live.
packages/ui          the design both front ends share: Tailwind theme, `cn`, the brand marks,
                     the round's card and deck. Live.
packages/cli-core    what the wizard and runner share: sealed boxes, shell and git sandboxing,
                     checkout config, errors, test helpers. Private, bundled into both. Live.
apps/wizard          `@codetinder/wizard`, interactive wizard plus agent-friendly `status`, `init`, and `connect-agent`. Live.
apps/runner          `@codetinder/runner`, the CI-only `prepare`, `generate` and `learn`. Live.
action.yml           the composite GitHub Action `codetinder/codetinder@v0`, which runs the runner. Live.
apps/site            the marketing site (Astro). Live.
apps/web             the swiping app and repo dashboard (React SPA). Live.
apps/worker-web      the Cloudflare Worker serving the site, app, GitHub sign-in, and round API over D1. Live.
packages/gitlab      the parked GitLab adapter.
packages/flow-steps  the parked GitLab Duo flow CLI.
packages/flows       the parked Duo flow `codetinder.yml` and its release script.
packages/learn-bench replays judged rounds through learn, to score how well its doc predicts swipes.
apps/server          the parked Cloud Run round API.
```
