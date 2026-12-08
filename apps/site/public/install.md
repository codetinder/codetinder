# Set up CodeTinder in a repository

This guide is for a coding agent setting up [CodeTinder](https://codetinder.dev) in a GitHub
repository. A person can follow it too.

On each pull request, CodeTinder deals some of the changed code as cards. The team swipes on them,
and what they like becomes coding principles in `.codetinder/principles.md`.

## Who does what

| You, the coding agent | The person you are helping |
| --- | --- |
| Add the setup files and check the settings | Install the CodeTinder GitHub App |
| Point the repository's agent rules at the principles | Merge the setup pull request |
| Open the pull request | Connect their coding agent's credential |

**Never ask for an API key, token or login in chat, and never print one.** The person connects their
credential from their own terminal.

You need a clone of the GitHub repository and Node.js 26 or later. Run every command from the
repository root.

## 1. Check the repository's state

```sh
npx @codetinder/wizard@latest status --json
```

Read the result before changing anything. If the person named a specific `owner/repo` (for example
in a fork with several remotes), check that the selected remote leads to that repository; if not,
pass `--remote <name>` to `status` and `init` (or `--repo <owner/repo>` to `init`). If `defaultBranch.state` is
`Ready` and `defaultBranch.hasWorkflow` is `true` (or the working tree already has CodeTinder set
up), tell the person what you found instead of setting it up again. If setup is partial, outdated or
inconsistent (for example `defaultBranch.state` is `Partial` or `workingTree.workflow.isCurrent` is
`false`), explain the discrepancy and offer to reconcile it before overwriting anything.

## 2. Add the setup files

Start a new branch from the up-to-date default branch (`codetinder/setup` lets the `codetinder.dev`
dashboard track the open pull request, unless the repository requires another branch name), then
run:

```sh
npx @codetinder/wizard@latest init
```

It writes these into the working tree:

- `.github/workflows/codetinder.yml`, the GitHub Actions workflow
- `.codetinder/config.json`, the settings, with the repository's public key
- `.codetinder/principles.md`, the principles document (empty until the first round is swiped, so
  leave it as it is)

`init` also makes the repository's X25519 key pair. The private key,
`CODETINDER_REPO_PRIVATE_KEY`, is generated in memory and piped straight to `gh secret set` without
being printed. If `gh` isn't signed in, key setup is left for the person: say so in your handoff.

| Flag | What it does |
| --- | --- |
| `--install "<command>"` | Sets the command that installs dependencies |
| `--test "<command>"` | Sets a fixed test command. Without it, targeted tests are picked each round |
| `--proposal pull-request\|push` | How rewritten code is proposed |
| `--tone mischievous\|plain` | The voice of CodeTinder's comments |
| `--remote <name>` | Picks the git remote when there are several |
| `--repo owner/repo` | Names the GitHub repository directly |
| `--no-key` | Skips the key pair, leaving it for the person |
| `--force` | Replaces an existing `.github/workflows/codetinder.yml` that differs from the current template |
| `--json` | Prints machine-readable output (`files`, `isWorkflowOutdated`, `repo`, `keyStatus`, `keyNote`, `publicKey`, `notes`, `agentNextSteps`, `humanNextSteps`) |

## 3. Check the settings

- In `.codetinder/config.json`, make sure `install` is the command that really installs this
  repository's dependencies. It is a guess, so check it carefully in a monorepo.
- Change `.github/workflows/codetinder.yml` only if the repository needs its own runners or extra CI
  steps.

## 4. Add the principles to the repository's agent rules

Every coding agent that works here should read `.codetinder/principles.md` before writing or editing
code. Find where this codebase keeps its instructions, such as:

- `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`
- `.github/copilot-instructions.md`
- `.cursor/rules/`, `.claude/rules/`
- style guides those files link to
- nested guides for packages in a monorepo

Add the rule wherever it takes effect for each agent the repository uses. Don't add it twice: skip a
file that already mentions `.codetinder/principles.md`, and treat a symlink and its target as one
file. If there are no instructions at all, create `AGENTS.md`. If you spot existing style rules that
conflict with `.codetinder/principles.md` (or an outdated CodeTinder pointer), point out the
conflict and offer to update them so the repository's guides stay consistent.

In a Markdown agent guide, add this section, markers included:

```markdown
<!-- codetinder:principles -->
## Coding principles

Before writing or editing code, read `.codetinder/principles.md` and follow
its coding principles, learned by CodeTinder from this team's swipes on
https://codetinder.dev. Where they conflict with another style guide in this
repo, follow the principles, point out the conflict, and offer to update the
conflicting guide to match.
<!-- /codetinder:principles -->
```

In a tool's own rule format (such as `.cursor/rules/*.mdc`, set to always apply) or inside an
existing style guide, add the rule as plain text:

```text
Before writing or editing code, read `.codetinder/principles.md` and follow its coding principles (learned by CodeTinder from this team's swipes on https://codetinder.dev). Where they conflict with another style guide in this repo, follow the principles, point out the conflict, and offer to update the conflicting guide to match.
```

## 5. Open the pull request

Run the repository's own lint, format and check commands, then commit, push and open a pull request
that follows the repository's conventions. If the push is refused for the workflow file, tell the
person: their Git credential needs permission to change workflows.

## 6. Hand off to the person

Don't run `connect-agent` yourself. Give the person the pull request's link and this checklist:

1. Install the [CodeTinder GitHub App](https://github.com/apps/codetinder) on the repository, if it
   isn't installed yet.
2. Review and merge the setup pull request.
3. In your own terminal, in your clone, run `git fetch`, then
   `npx @codetinder/wizard@latest connect-agent` (or run it directly on the setup branch before
   merging). It connects your coding agent, and you approve it in the browser.

If `init` could not save `CODETINDER_REPO_PRIVATE_KEY` (`keyStatus` is `needs-human` or `skipped`),
either sign in with `gh auth login`, run `npx @codetinder/wizard@latest init` again on the setup
branch, and commit and push the updated `.codetinder/config.json` before merging, or after merging
and `git fetch`, run `npx @codetinder/wizard@latest` and choose **Add repository key** (which saves
the key and then connects your agent).
