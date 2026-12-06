# @codetinder/runner

The GitHub Actions runner of [CodeTinder](https://codetinder.dev). CodeTinder eases the review
bottleneck of agent-written code by sampling it: on each pull request it deals you one function as
cards, learns your taste from your swipes, and proposes the code rewritten your way.

## Set a repository up

In a clone of your GitHub repository, run:

```sh
npx @codetinder/wizard@latest
```

The wizard adds CodeTinder to the repository and connects your coding agent.

## Use the action

You don't install this package yourself. The composite action does, and your workflow uses the
action:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  codetinder:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - uses: codetinder/codetinder@v0
        with:
          repo-private-key: ${{ secrets.CODETINDER_REPO_PRIVATE_KEY }}
```

This shows only the job. The workflow the wizard adds also has the triggers, the conditions on who
may start a run, and a `concurrency` group that stops two runs from renewing one agent login at once.

| Input | Required | What it is |
| --- | --- | --- |
| `repo-private-key` | yes | the repository's X25519 private key, from the secret `CODETINDER_REPO_PRIVATE_KEY` |
| `codetinder-url` | no | the CodeTinder server; `https://codetinder.dev` by default |

The action sets up Node.js 26 and installs a pinned version of this package into the job's temporary
directory, outside your checkout and with the user npm configuration off.

## Commands

The package's bin is `codetinder-runner`. The action runs these:

| Command | What it does |
| --- | --- |
| `codetinder-runner prepare` | Installs the connected agent's CLI when npm doesn't have it. That is only Antigravity's `agy`, from `https://antigravity.google/cli/install.sh`. It never fails the job. |
| `codetinder-runner generate` | Makes a round for a pull request. The agent picks a function and writes small changes to it, and the cards your project's tests pass on go up to swipe. |
| `codetinder-runner learn --round <id> --ask <id>` | Learns from a round when you press Done. It proposes your updated `.codetinder/principles.md`, with the pull request's code rewritten to follow it when your tests pass on that. |

`generate` reads the pull request from the job's event. `--pr`, `--head-sha`, `--event` and
`--comment-id` name it instead.

## Configuration

The runner reads `.codetinder/config.json` from the repository root:

| Key | Required | What it is |
| --- | --- | --- |
| `version` | yes | config schema version (`1`) |
| `install` | yes | shell command that installs dependencies, run from the repository root |
| `test` | yes | shell command that runs tests, run from the repository root |
| `format` | no | shell command run after `learn` rewrites files and before `test`, with `CODETINDER_TARGET_FILES` / `CODETINDER_TARGET_FILE` set |
| `proposal` | yes | how `learn` delivers changes: `pull-request`, `merge-request`, or `push` |
| `tone` | yes | comment voice: `mischievous` or `plain` |
| `agent` | no | default agent CLI run through `acpx` (`claude`, `codex`, `grok`, or `agy`) |
| `publicKey` | no | versioned X25519 public key used to seal repository credentials locally |

## Isolation and credentials

- **Sealed to your repository.** Your agent's credential is stored on codetinder.dev as ciphertext,
  sealed to your repository's X25519 public key (with HKDF-SHA-256 and AES-256-GCM). The private key
  is a GitHub Actions secret that is never sent to codetinder.dev.
- **OIDC, not a shared token.** Each request to codetinder.dev proves which repository it comes from
  with a fresh GitHub OIDC token, so the job needs `id-token: write`.
- **Decrypted in the job.** Each run fetches the ciphertext, and with it which agent to run, and
  decrypts it with `CODETINDER_REPO_PRIVATE_KEY`. The credential is masked in the job's log
  (`::add-mask::`). When an agent renews its login, the new one is encrypted and saved straight after
  that prompt. The public key for that comes from the private key, never from the pull request's files.
- **`prepare` has no key.** It runs in a step without `CODETINDER_REPO_PRIVATE_KEY`, and gives a
  vendor's installer none of the job's tokens.
- **The agent is confined.** It runs through [acpx](https://github.com/openclaw/acpx) in a home of its
  own and a copy of the pull request without its agent configuration. It may read the copy, and edit it
  for a rewrite, but is refused commands. It gets its own credential and no other secret of the job.
- **Your commands get no secrets.** Your install, format and test commands run from the repository's root with
  no credential, GitHub token or OIDC variable. The files under format or test are in `CODETINDER_TARGET_FILES`
  (a JSON array) and, when there is one, its path is in `CODETINDER_TARGET_FILE`.

## License

MIT ([LICENSE](https://github.com/codetinder/codetinder/blob/main/apps/runner/LICENSE)). Source:
[codetinder/codetinder](https://github.com/codetinder/codetinder), where the server and web apps are
AGPL-3.0.
