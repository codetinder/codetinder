# @codetinder/wizard

The setup wizard for [CodeTinder](https://codetinder.dev). CodeTinder eases the review bottleneck of
agent-written code by sampling it: on each pull request it deals you one function as cards, learns your
taste from your swipes, and proposes the code rewritten your way.

In a clone of your GitHub repository, with Node.js 26 or later:

```sh
npx @codetinder/wizard@latest
```

Run bare, the wizard is interactive and needs a terminal. It shows each change first and asks before
making it. Ctrl+C stops it at any question.

A coding agent, which has no terminal, sets CodeTinder up with two commands that never ask anything,
[`status` and `init`](#commands-for-coding-agents), then hands one step to a person:
[`connect-agent`](#connect-agent). The whole guide for agents is at
<https://codetinder.dev/install.md>. Run bare without a terminal, the wizard lists these commands
instead.

## What it offers

It looks at CodeTinder's files on your GitHub remote's default branch, as your clone last fetched it.
Your working tree and the branch you have checked out play no part. With several GitHub remotes it asks
which one, starting from the one your branch tracks.

| Your repository | The wizard |
| --- | --- |
| doesn't have CodeTinder | [sets it up](#set-up), then offers to [connect your agent](#connect-your-agent) |
| has a setup pull request waiting | points you to it, and can connect your agent with the `publicKey` it adds |
| lacks a `publicKey`, or has settings CodeTinder can't read | says what is wrong, and offers to add a key, update the setup files, connect your agent or remove CodeTinder |
| is set up | offers to connect or switch your agent, update the workflow and setup files, [rotate the encryption key](#rotate-the-encryption-key) or [remove CodeTinder](#remove-codetinder) |
| hasn't been fetched here | offers to fetch it and continue |

Outside a clone, it can still connect your agent: enter the repository and its `publicKey`. For a remote
with an SSH host alias, such as `git@github-work:owner/repo.git`, pick the remote and enter the
repository it leads to.

## Set up

The wizard opens a pull request that adds CodeTinder's GitHub Actions workflow, its settings
(`.codetinder/config.json`) and an empty principles document. Before opening the pull request, it shows
the guessed `install`, `proposal`, and `tone` values alongside the optional `test` override (auto by
default, where the agent picks minimal targeted tests and your repository's CI runs full checks) so you
can keep or edit them.

It then shows the pointer it would add to your agents' instruction files (`AGENTS.md`, `CLAUDE.md`,
`GEMINI.md`, `.github/copilot-instructions.md`) as the lines it appends to each, and asks before
including it. Where the repository has none of them, it offers to create `AGENTS.md`, which is no by
default. Declined, the pull request leaves your agent rules alone, and the wizard prints the rule to add
wherever your agents do read rules from (such as `.cursor/rules/`, `.claude/rules/`, or a style guide).

Install the [CodeTinder GitHub App](https://github.com/apps/codetinder) on the repository as well so
CodeTinder can comment with round links and open proposal pull requests.

It also makes the repository's X25519 key pair on your computer. The public key is `publicKey` in
`.codetinder/config.json`, safe to commit. The private key is saved once, as the GitHub Actions secret
`CODETINDER_REPO_PRIVATE_KEY`, and kept nowhere else.

The branch is made in a temporary clone and pushed with your own git, so your working tree and current
branch stay as they are. A branch that is already there is never pushed over.

With the [GitHub CLI](https://cli.github.com) signed in, the wizard saves the private key and opens the
pull request itself. Without it, the wizard copies the key to your clipboard for you to paste into
GitHub, clears it after, and gives you a link that fills the pull request in. It prints the key only if
you ask for that, and opens your browser only when you choose to.

## Commands for coding agents

`status` and `init` work with or without a terminal, and print plain text, or JSON with `--json`.
Neither prints a secret or a remote's URL.

### `status`

```sh
npx @codetinder/wizard@latest status [--json] [--remote <name>]
```

Changes nothing. It reports the GitHub remote (the only one, the one your branch tracks, or `--remote`),
what its fetched default branch has of CodeTinder (`NotFetched`, `Fresh`, `Partial` or `Ready`, with
its `publicKey`), the working tree's workflow, `.codetinder/config.json` and principles document
(missing, a file, a symlink, or not UTF-8 text), the guessed install command, which agent instruction
files there are and whether each points at `.codetinder/principles.md`, and whether `gh` is signed in.

### `init`

```sh
npx @codetinder/wizard@latest init [--install <cmd>] [--test <cmd>] [--proposal pull-request|push] \
  [--tone mischievous|plain] [--remote <name>] [--repo owner/repo] [--no-key] [--force] [--json]
```

Writes CodeTinder's files into the working tree, for the agent to review and commit:

| File | `init` |
| --- | --- |
| `.github/workflows/codetinder.yml` | creates it; one that differs from the current workflow stays as it is (`outdated`), unless `--force` |
| `.codetinder/config.json` | creates it from the flags over guessed settings; adds `publicKey` to one without; fails on one it can't read |
| `.codetinder/principles.md` | creates an empty one; never overwrites one |

It never clones, commits, pushes, opens a pull request, or edits an agent instruction file: it prints
the rule for the agent to add where this repository keeps its agents' rules. It never writes through a
symlink.

For a config without a `publicKey`, with `gh` signed in, it makes the key pair and pipes the private key
straight to `gh secret set CODETINDER_REPO_PRIVATE_KEY` over stdin. The public key is written only once
that has worked. The key's state is `keyStatus` in the output:

| `keyStatus` | Meaning |
| --- | --- |
| `saved` | a new key pair: the secret is saved, `publicKey` is in the config |
| `existing` | the config has a `publicKey`, which is kept |
| `skipped` | `--no-key` |
| `needs-human` | `gh` isn't signed in, or there is no GitHub repository to save it to (pass `--repo`) |

Over several GitHub remotes the branch doesn't track, pass `--repo` or `--remote`. Where the
repository already has a `publicKey` on its fetched default branch or already has
`CODETINDER_REPO_PRIVATE_KEY` in GitHub Secrets, `init` stops rather than replace it.

With `--json`, the output has `files` (each `created`, `updated`, `unchanged` or `outdated`),
`isWorkflowOutdated`, `repo`, `keyStatus`, `keyNote` (when `needs-human`), `publicKey`, `notes`,
`agentNextSteps` and `humanNextSteps`.

### `connect-agent`

```sh
npx @codetinder/wizard@latest connect-agent [--repo owner/repo] [--public-key v1....] [--remote <name>]
```

[Connects your agent](#connect-your-agent), interactively: a person runs it in their own terminal. It
encrypts with `--public-key`, else the key on the repository's fetched default branch, else the one in
the working tree's `.codetinder/config.json` (a setup that isn't merged yet). When those two differ, it
asks which to use. With neither, it asks you to paste one.

## Connect your agent

The bare wizard offers this, and so does `connect-agent`. It works before the setup pull request is
merged, and needs no GitHub CLI. The wizard:

1. asks which agent CodeTinder runs and how it signs in, and shows the public key it encrypts with and
   where that key is from;
2. takes your agent's credential and encrypts it on your computer with that key (X25519, HKDF-SHA-256
   and AES-256-GCM);
3. uploads the ciphertext and shows a link to approve it on codetinder.dev, with a confirmation code.
   Check that the code there matches, and press **Approve**. The link lasts 10 minutes, and approving
   takes write access to the repository.

codetinder.dev stores only the ciphertext. The private key that opens it is in your GitHub Secrets, which
codetinder.dev never sees. Rejected or left to expire, an upload changes nothing. Approved, it replaces
the stored credential.

| Agent | With your subscription | With an API key |
| --- | --- | --- |
| Claude | a token from `claude setup-token`, or `CODETINDER_CLAUDE_CODE_OAUTH_TOKEN` | `CODETINDER_ANTHROPIC_API_KEY` |
| Codex | a `codex login` | `CODETINDER_OPENAI_API_KEY` |
| Grok | a `grok login` | `CODETINDER_XAI_API_KEY` |
| Antigravity | an `agy acp --login` | `CODETINDER_GEMINI_API_KEY` |

The names in capitals are environment variables the wizard reads when they are set. Otherwise it asks for
the value, which stays hidden as you paste it.

Codex, Grok and Antigravity renew a subscription's login by trading its refresh token for a new one, so
GitHub Actions needs a login that nothing else uses. The wizard has you sign in for it in a temporary
home that it deletes after. The login on your computer stays as it is.

The wizard looks for the agent's CLI on your `PATH`, then where its installer puts it (`~/.local/bin`
and `~/.grok/bin`; on Windows `%USERPROFILE%\.local\bin`, `%USERPROFILE%\.grok\bin`, and the Codex
and Antigravity folders under `%LOCALAPPDATA%`).
When you choose your subscription and the CLI isn't there, it says so in plain words before showing the
plan, and **Show details** prints the exact commands for your platform. Nothing runs until you confirm.

- **Codex, Grok and Antigravity:** **Continue** runs a temporary copy just for this sign-in: Codex and
  Grok through `npx` with a cache in the temporary home, and Antigravity via Google's installer into that home.
  It is deleted with that home, and nothing is installed.
- **Claude:** **Install Claude Code and sign in** runs Anthropic's official installer, which installs
  `claude` for your user in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows; no sudo or
  administrator rights), then runs `claude setup-token`. **Paste a token I already have** asks for the token instead.
  `CODETINDER_CLAUDE_CODE_OAUTH_TOKEN`, when set, is used without looking for `claude`.
- **Use an API key instead** switches to an API key before the plan is shown.

Installers and logins run without CodeTinder credentials or your agent API keys in their
environment.

## Rotate the encryption key

For a private key that was lost or leaked. The wizard makes a new key pair, replaces
`CODETINDER_REPO_PRIVATE_KEY`, and opens a pull request that changes only `publicKey`. The new key can't
open the stored credential, so connect your agent again when the wizard offers to. If you do that later,
merge the pull request and run `git fetch` first, or the wizard encrypts with the old key. If the old key
leaked, also revoke or renew your agent's token.

## Remove CodeTinder

The wizard opens a pull request that removes the workflow and the settings. Your
`.codetinder/principles.md` stays. Delete the secret `CODETINDER_REPO_PRIVATE_KEY` in the
repository's settings yourself.

## License

MIT ([LICENSE](https://github.com/codetinder/codetinder/blob/main/apps/wizard/LICENSE)). The source is at
[codetinder/codetinder](https://github.com/codetinder/codetinder), whose server and web apps are
AGPL-3.0.
