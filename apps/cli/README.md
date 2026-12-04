# @codetinder/cli

The `codetinder` command, for [CodeTinder](https://codetinder.dev). CodeTinder eases the review
bottleneck of agent-written code by sampling it: on each pull request it deals you one function as
cards, learns your taste from your swipes, and proposes the code rewritten your way. Also published
as [`codetinder`](https://www.npmjs.com/package/codetinder).

Your coding agent runs in your own GitHub Actions job, on your own subscription or API key. Its
credential is encrypted on your computer with your repository's public key. codetinder.dev stores only
the ciphertext; the private key that opens it is a GitHub Actions secret that codetinder.dev never sees.

## Set a repository up

In a clone of your GitHub repository, with Node.js 26 or later:

```sh
npx codetinder setup
```

It opens a pull request that adds CodeTinder's GitHub Actions workflow, its settings
(`.codetinder/config.json`), an empty principles document, and a pointer to that document in your
agents' instruction files. It shows everything first and asks before it pushes.

It also makes the repository's X25519 key pair on your computer. The public key is `publicKey` in
`.codetinder/config.json`, safe to commit. The private key is saved once, as the GitHub Actions secret
`CODETINDER_REPO_PRIVATE_KEY`, and kept nowhere else. A repository that has a `publicKey` keeps its pair.

Then it offers to connect your coding agent, which works before you merge the pull request.

The branch, `codetinder/setup`, is made in a temporary clone and pushed with your own git, so your
working tree and current branch stay as they are, and a branch that is already there is never pushed
over. With the [GitHub CLI](https://cli.github.com) signed in, `setup` saves the private key and opens
the pull request itself. Without it, `setup` copies the key to your clipboard for you to paste into
GitHub and clears it after, then gives you a link that fills the pull request in. It prints the key only
if you ask for that, and opens your browser only when you choose to.

| Flag | What it does |
| --- | --- |
| `--repo owner/repo`, `--remote name` | which repository; with several GitHub remotes it asks, starting from the one your branch tracks |
| `--skip-auth` | don't offer to connect an agent |
| `--dry-run` | show what the pull request would change, then stop |
| `--yes` | don't ask; saving a new key this way needs the GitHub CLI. Connect an agent afterwards with `npx codetinder auth` |
| `--rotate-key` | replace the key pair instead (below) |
| `--uninstall` | remove CodeTinder instead (below) |

`npx codetinder setup --rotate-key` makes a new key pair, for a private key that was lost or leaked. It
replaces `CODETINDER_REPO_PRIVATE_KEY` and opens a pull request that changes only `publicKey`. The new
key can't open the stored credential, so connect your agent again: `setup` offers to. If the old key
leaked, also revoke or renew your agent's token.

`npx codetinder setup --uninstall` opens a pull request that removes the workflow and the settings.
Your `.codetinder/principles.md` stays. Delete the secret `CODETINDER_REPO_PRIVATE_KEY` in the
repository's settings yourself.

## Connect your agent

`setup` offers this; run it again at any time to switch agent or sign in anew:

```sh
npx codetinder auth
```

It shows what it will do and asks first. Then it:

1. takes your agent's credential and encrypts it on your computer with the repository's public key
   (X25519, HKDF-SHA-256 and AES-256-GCM);
2. uploads the ciphertext and shows a link to approve it on codetinder.dev, with a confirmation code.
   Open it from the prompt or anywhere else, check that the code there matches, and press **Approve**.
   The link lasts 10 minutes, and approving takes write access to the repository.

It needs no GitHub CLI and changes nothing on GitHub. Rejected or left to expire, the upload changes
nothing. Approved, it replaces the stored credential.

The public key is read from the selected remote's fetched default branch (`.codetinder/config.json`,
never the checked-out working tree), so run `git fetch` first if it was just added or rotated.
Outside a clone of the repository, or before a setup or rotation pull request is merged, pass
`--repo owner/repo --public-key v1.…`.

| `--agent` | `--mode subscription` | `--mode api-key` |
| --- | --- | --- |
| `claude` | a token from `claude setup-token`, or `CODETINDER_CLAUDE_CODE_OAUTH_TOKEN` | `CODETINDER_ANTHROPIC_API_KEY` |
| `codex` | a `codex login` | `CODETINDER_OPENAI_API_KEY` |
| `grok` | a `grok login` | `CODETINDER_XAI_API_KEY` |
| `agy` | an `agy acp --login` | `CODETINDER_GEMINI_API_KEY` |

The names in capitals are environment variables `auth` reads on your computer. Without one, it asks for
the value.

Codex, Grok and Antigravity renew a subscription's login by trading its refresh token for a new one, so
GitHub Actions needs a login that nothing else uses. `auth` has you sign in for it in a temporary home
that it deletes after. The login on your computer stays as it is.

`auth` also runs in a script. You still approve the upload in a browser, at the link it prints:

```sh
CODETINDER_OPENAI_API_KEY=… npx codetinder auth --agent codex --mode api-key --yes
npx codetinder auth --agent codex --mode subscription --dry-run   # what it would do
```

## In GitHub Actions

The workflow runs the other three commands:

- `codetinder prepare` installs the connected agent's CLI when npm doesn't have it. That is only
  Antigravity's `agy`, from `https://antigravity.google/cli/install.sh`. It runs in a step without
  `CODETINDER_REPO_PRIVATE_KEY`, gives the installer none of the job's tokens, and never fails the job.
- `codetinder generate` makes a round for a pull request. The agent picks a function and writes small
  changes to it, and the cards your project's tests pass on go up to swipe.
- `codetinder learn --round <id> --ask <id>` learns from a round when you press Done. It proposes your
  updated `.codetinder/principles.md`, with the pull request's code rewritten to follow it when your
  tests pass on that.

The agent runs through [acpx](https://github.com/openclaw/acpx) in a copy of the pull request without
its agent configuration. It may read the copy, and edit it for a rewrite, but is refused commands. It
gets its own credential and no other secret of the job, and your install and test commands get none.
Those run from the repository's root with the files under test in `CODETINDER_TARGET_FILES` (a JSON
array) and, when there is one, its path in `CODETINDER_TARGET_FILE`.

Each run fetches the ciphertext, and with it which agent to run, from codetinder.dev, proving which
repository it is with GitHub's OIDC token, and decrypts it with `CODETINDER_REPO_PRIVATE_KEY` inside the
job. The decrypted credential is masked in the job's log (`::add-mask::`). When an agent renews its
login, the new one is encrypted and saved straight after that prompt, so a run that fails later doesn't
lose it. The public key for that comes from the private key, never from the pull request's files.

This package is MIT-licensed ([LICENSE](https://github.com/codetinder/codetinder/blob/main/apps/cli/LICENSE)); source lives at [codetinder/codetinder](https://github.com/codetinder/codetinder) (server and web apps are AGPL-3.0).
