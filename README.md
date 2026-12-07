# CodeTinder

**Review a sample of your agent's code, not every line.** [codetinder.dev](https://codetinder.dev)

Agents write thousands of lines of code easily; reviewing them is the bottleneck, and has been
since AI arrived. CodeTinder closes that gap by sampling. On each pull request it picks one
function and shows you a handful of cards, each that function with one small change; you swipe
like or dislike. Your swipes become a versioned **coding-principles doc** in the repo that agents
read, and an agent rewrites the pull request in that style as a proposal you review. You judge a
sample instead of reading every line, and each round adds to the evidence that the agent writes
code the way you would.

CodeTinder won **Best Supervised Agent** and **Most Creative** at the
[GitLab Transcend hackathon](https://gitlab-transcend.devpost.com/), "Life After Code".

## Status: waitlist open (GitHub beta in dogfooding)

The landing page at [codetinder.dev](https://codetinder.dev) is taking waitlist signups while we
finish the auth and privacy architecture; the GitHub beta remains live for dogfooding and
self-hosting.

The GitHub beta workflow runs in GitHub Actions using your own coding agent (Claude, Codex, Grok, or
Antigravity through `acpx`). Your agent credential is encrypted on your computer with your
repository's public key: `codetinder.dev` stores only the ciphertext, and the private key that opens
it lives only in your GitHub Secrets.

1. **Install and sign in** with GitHub on a running beta instance (e.g. your self-hosted Worker)
   and install the GitHub App on the repositories you want to swipe on. (The App requests neither
   `secrets` nor `workflows` write access.)
2. **Set up your repository** (Node.js 26 or later), either with a coding agent or interactively:

   **With a coding agent:** paste this into your agent in a clone of the repository:

   ```text
   Set up CodeTinder in this repository using https://codetinder.dev/install.md
   ```

   The agent runs `npx @codetinder/wizard@latest status --json` and `npx @codetinder/wizard@latest init`
   (scaffolding `.github/workflows/codetinder.yml`, `.codetinder/config.json`, and
   `.codetinder/principles.md` in the working tree, and piping `CODETINDER_REPO_PRIVATE_KEY`
   straight to `gh secret set` without printing it), places the coding-principles pointer in the
   right agent-rules location(s) for the repository, and opens a pull request. Then you install the
   GitHub App, merge the pull request, and run `npx @codetinder/wizard@latest connect-agent` in your
   own terminal to connect your coding agent.

   **Interactively in your terminal:**

   ```sh
   npx @codetinder/wizard@latest
   ```

   [The wizard](apps/wizard/README.md) checks your GitHub remote's default branch and offers what
   fits. In a repository without CodeTinder it previews every change and asks first. It makes a
   keypair for the repository and saves the private key once as the GitHub secret
   `CODETINDER_REPO_PRIVATE_KEY` (through `gh`, or via clipboard copy-paste). From a temporary
   shallow clone (never touching your working tree), it proposes `.github/workflows/codetinder.yml`,
   `.codetinder/config.json` (which pins the `publicKey`, after letting you review or edit the
   guessed settings), and `.codetinder/principles.md`, shows a formatted diff of any pointer edit to
   your agent instruction files (`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` /
   `.github/copilot-instructions.md`) and asks before including it, opens the `codetinder/setup` pull
   request via `gh` (or gives a prefilled GitHub compare URL), and connects your coding agent.

   Connecting (directly via `npx @codetinder/wizard@latest connect-agent` or from the wizard menu)
   encrypts the credential locally with that public key and gives you a page where you check a code
   and press **Approve**. It needs no `gh` and no clone, and never touches GitHub Secrets. Codex,
   Grok and Antigravity subscriptions sign in inside a temporary home, so your own logins stay as
   they are. Before the wizard opens a link, it asks you.

   Run `npx @codetinder/wizard@latest` again in a repository that is already set up for a short menu:

   - connect or switch your coding agent, or renew a subscription;
   - update the workflow and setup files;
   - rotate the encryption key, by a `codetinder/rotate-key` pull request that changes only
     `publicKey` (connect your agent again afterwards);
   - remove CodeTinder, by a `codetinder/remove` pull request.

   Outside a clone, `npx @codetinder/wizard@latest connect-agent` (or the bare wizard) can still
   connect an agent: give it `owner/repo` and the repository's `publicKey`. No repository variables
   are required.

   The workflow it adds runs the [`codetinder/codetinder@v0`](action.yml) GitHub Action, which runs
   [`@codetinder/runner`](apps/runner/README.md) in your own job.
3. **Open a pull request** (or comment `@codetinder round` on any pull request, including drafts).
   CodeTinder comments with a link and QR code to your round. Swipe through the cards and press
   **Done** to update `.codetinder/principles.md` and propose the rewrite.

## How it works

On each pull request:

1. **Pick.** Your agent picks one changed function worth judging and writes 4 to 8 cards: the
   function with one change each (extract a function, swap a loop for a pipeline, a guard clause
   for a nested `if`), each testing one principle. In TypeScript, every card is typechecked first;
   by default the agent also suggests the smallest targeted test command covering that function (or
   `null` when none exists), run inside the secret-stripped sandbox (with one baseline retry if the
   command itself fails). You can set a fixed `test` command in `.codetinder/config.json` to opt
   out of agent-picked commands. Cards that fail typecheck or targeted tests are dropped.
2. **Invite.** `codetinder[bot]` posts a comment on the pull request with a link and QR code.
3. **Swipe** each card, shown as a diff: like or dislike. Teammates with push access swipe the same
   round; anyone who can read the repository can browse the cards read-only.
4. **Learn.** **Done** starts the `learn` workflow on GitHub Actions: it infers the preferences
   behind the frozen swipes and updates `.codetinder/principles.md`, adding, narrowing,
   strengthening, weakening or dropping principles.
5. **Rewrite.** Your agent rewrites the pull request's changed code to the learned principles and
   sanity-checks it with the smallest targeted test command (or your fixed `test` command when
   configured), then opens a proposal pull request (or pushes a commit on the branch if configured).
   Merged already? The proposal goes into the branch your pull request was merged into.

CodeTinder stays focused on taste and keeps runs fast rather than re-running your full test suite:
your repository's own CI checks remain the final gate on every proposal pull request. Taste is
function-level only, no architecture or folder structure yet.

## Privacy and analytics

Waitlist signups store your email address, optional platform choice, consent wording, and join time
in a Cloudflare D1 database in the EU. For beta users, `codetinder.dev` also stores encrypted GitHub
sign-in tokens for up to 30 days (with only your GitHub user ID and username), alongside
repositories' rounds and swipes, and agent credentials as ciphertext sealed to each repository's
public key. The private key that opens one, `CODETINDER_REPO_PRIVATE_KEY`, lives only in your own
GitHub Actions secrets, which CodeTinder's GitHub App has no permission to read. You can remove a
stored credential from the repository's page. The marketing site counts visits with PostHog (EU
cloud, cookieless until consent, session replay off); the swiping app runs no third-party analytics.

## What is in this repository

| Path | What | State | Licence |
| --- | --- | --- | --- |
| [`apps/site`](apps/site/) | the Astro marketing site, waitlist form, interactive swipe demo, and `/install.md` agent guide | live | AGPL-3.0 |
| [`apps/web`](apps/web/) | the swiping app and repository dashboard (React SPA) | live | AGPL-3.0 |
| [`apps/worker-web`](apps/worker-web/) | the Cloudflare Worker serving the site, waitlist API, app, GitHub sign-in, and round API over D1 | live | AGPL-3.0 |
| [`apps/wizard`](apps/wizard/README.md) | `@codetinder/wizard`: interactive setup/maintenance wizard and agent-friendly `status`, `init`, and `connect-agent` commands | live | MIT |
| [`apps/runner`](apps/runner/README.md) | `@codetinder/runner`: the CI-only `prepare`, `generate`, and `learn` commands, run by the composite GitHub Action in [`action.yml`](action.yml) | live | MIT |
| [`packages/cli-core`](packages/cli-core/) | what the wizard and runner share: sealed-box crypto, shell and git sandboxing, checkout config, errors, and test helpers | live | MIT |
| [`packages/github`](packages/github/) | GitHub App JWT, OAuth PKCE, OIDC JWT verification, REST/GraphQL client, QR PNG encoder | live | AGPL-3.0 |
| [`packages/api`](packages/api/) | the Effect `HttpApi` contracts (`@codetinder/api/waitlist` and `@codetinder/api/github` live; legacy round API parked) | live and parked | MIT |
| [`packages/core`](packages/core/) | the pure TypeScript domain (cards, principles, GitHub setup, notes, commands) | live | MIT |
| `internal/effect-api` | Effect `HttpApi` helpers bundled by `@codetinder/api`, the wizard, and the runner | live | MIT |
| [`packages/ui`](packages/ui/) | the shared React design system | live | AGPL-3.0 |
| [`apps/server`](apps/server/), [`packages/gitlab`](packages/gitlab/), [`packages/flow-steps`](packages/flow-steps/), [`packages/flows`](packages/flows/), [`packages/learn-bench`](packages/learn-bench/) | the parked GitLab Duo hackathon version and learn benchmark | parked | AGPL-3.0 |

**Parked** code is kept, built and tested by CI, but not deployed. [ARCHITECTURE.md](ARCHITECTURE.md)
describes the live GitHub beta architecture and, below it, the parked hackathon design.

## Run it locally

Needs Node 26 and pnpm.

```sh
pnpm install
cp projects/codetinder/apps/worker-web/.dev.vars.example projects/codetinder/apps/worker-web/.dev.vars
pnpm -F @codetinder/worker-web build
pnpm -F @codetinder/worker-web dev        # :8791: site, app, and API over local D1
pnpm check && pnpm typecheck && pnpm test
```

`CODETINDER_WORKER_PORT` changes the Worker's port. The marketing site alone runs on port 5174
(`pnpm -F @codetinder/site dev`), and the swiping app alone runs on port 5173
(`pnpm -F @codetinder/web dev`).

This repository is cut from a private monorepo, and every commit on `main` is deployed to
codetinder.dev by [`cd.yml`](.github/workflows/cd.yml). Issues are welcome. Please open one before
a pull request, since a change has to be applied upstream.

## Licence

[AGPL-3.0](LICENSE) for the Worker, the swiping app, the landing page, and every package without a
different licence declared in its manifest. The wizard (`@codetinder/wizard`), the runner
(`@codetinder/runner`) and the packages they bundle (`packages/cli-core`, `packages/api`,
`packages/core`, `internal/effect-api`) are [MIT](apps/wizard/LICENSE), so they can go into any
repository or CI job; `internal/effect-worker` and
`internal/cf-deploy` also declare MIT in their own manifests.
