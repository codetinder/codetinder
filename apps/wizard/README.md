# @codetinder/wizard

The setup wizard for [CodeTinder](https://codetinder.dev). CodeTinder eases the review bottleneck of
agent-written code by sampling it: on each pull request it deals you one function as cards, learns your
taste from your swipes, and proposes the code rewritten your way.

In a clone of your GitHub repository, with Node.js 26 or later:

```sh
npx @codetinder/wizard@latest
```

The wizard needs an interactive terminal. It asks for everything, so there are no subcommands, and no
flags but `--help` and `--version`. It shows each change first and asks before making it. Ctrl+C stops
it at any question.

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
(`.codetinder/config.json`), a workspace test helper (`.codetinder/test.mjs`) in pnpm, npm, or Yarn
monorepos so each card runs only the affected package's tests, an empty principles document, and a
pointer to that document in your agents' instruction files. Before opening the pull request, it
shows the guessed `install`, `test`, `proposal`, and `tone` values so you can keep or edit them.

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

## Connect your agent

This works before the setup pull request is merged, and needs no GitHub CLI. The wizard:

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

## Rotate the encryption key

For a private key that was lost or leaked. The wizard makes a new key pair, replaces
`CODETINDER_REPO_PRIVATE_KEY`, and opens a pull request that changes only `publicKey`. The new key can't
open the stored credential, so connect your agent again when the wizard offers to. If you do that later,
merge the pull request and run `git fetch` first, or the wizard encrypts with the old key. If the old key
leaked, also revoke or renew your agent's token.

## Remove CodeTinder

The wizard opens a pull request that removes the workflow, the settings, and `.codetinder/test.mjs`
if present. Your `.codetinder/principles.md` stays. Delete the secret `CODETINDER_REPO_PRIVATE_KEY`
in the repository's settings yourself.

## License

MIT ([LICENSE](https://github.com/codetinder/codetinder/blob/main/apps/wizard/LICENSE)). The source is at
[codetinder/codetinder](https://github.com/codetinder/codetinder), whose server and web apps are
AGPL-3.0.
