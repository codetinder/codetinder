# @codetinder/cli

The `codetinder` command, for [CodeTinder](https://codetinder.dev). CodeTinder eases the review
bottleneck of agent-written code by sampling it: on each pull request it deals you one function as
cards, learns your taste from your swipes, and proposes the code rewritten your way. Also published
as [`codetinder`](https://www.npmjs.com/package/codetinder).

Your coding agent runs in your own GitHub Actions job, on your own subscription or API key. The
credential is a GitHub Actions secret: it never reaches codetinder.dev.

## Set a repository up

Add the repository at [codetinder.dev](https://codetinder.dev), merge the pull request it opens, then
give the repository your agent's credential:

```sh
npx codetinder auth
```

It shows every secret, variable and `gh` command that changes the repository and asks before it runs
one. It needs the [GitHub CLI](https://cli.github.com), signed in; without it, it prints how to do the
same by hand.

| Agent | Subscription | API key |
| --- | --- | --- |
| `claude` | `CODETINDER_CLAUDE_CODE_OAUTH_TOKEN`, from `claude setup-token` | `CODETINDER_ANTHROPIC_API_KEY` |
| `codex` | `CODETINDER_CODEX_AUTH_JSON` and `CODETINDER_SECRETS_PAT` | `CODETINDER_OPENAI_API_KEY` |
| `grok` | `CODETINDER_GROK_AUTH_JSON` and `CODETINDER_SECRETS_PAT` | `CODETINDER_XAI_API_KEY` |
| `agy` | `CODETINDER_AGY_AUTH_JSON` and `CODETINDER_SECRETS_PAT` | `CODETINDER_GEMINI_API_KEY` |

`auth` takes a token or key from the environment variable of its secret's name, else asks for it.

Run it again to switch agent or sign in anew. It says what the repository already has, asks which you
want, and can keep the `CODETINDER_SECRETS_PAT` that is there. Once the new credential and the
`CODETINDER_AGENT` variable are set, it removes the CodeTinder secrets the new setup has no use for.
It lists and removes only the secrets named above, never another.

Codex, Grok and Antigravity renew a subscription's login by trading its refresh token for a new one,
so GitHub Actions needs a login that nothing else uses. `auth` makes one for it, in a temporary home
it deletes after (for Antigravity, with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so the login stays in
a file rather than your OS keychain). The workflow stores each renewed login with
`CODETINDER_SECRETS_PAT`, a fine-grained GitHub token for that one repository with
"Secrets: Read and write" and nothing else.

`auth` also runs in a script (`--yes` keeps an existing `CODETINDER_SECRETS_PAT` unless set in the
environment, and deletes stale managed secrets after writing the new ones):

```sh
CODETINDER_CLAUDE_CODE_OAUTH_TOKEN=… npx codetinder auth --repo owner/repo --agent claude --mode subscription --yes
npx codetinder auth --agent codex --mode subscription --dry-run   # what it would set, and how by hand
```

## In GitHub Actions

The workflow in the setup pull request runs these; there is nothing to call yourself.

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

`agy` isn't on npm: when `CODETINDER_AGENT` is set to `agy`, the generated workflow installs it
automatically from `https://antigravity.google/cli/install.sh` before running CodeTinder.

This package is MIT-licensed ([LICENSE](https://github.com/codetinder/codetinder/blob/main/apps/cli/LICENSE)); source lives at [codetinder/codetinder](https://github.com/codetinder/codetinder) (server and web apps are AGPL-3.0).
