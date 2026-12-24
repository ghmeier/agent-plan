# agent-plan

`apl` keeps your agents' plans, research, and handoffs in git without cluttering your code. Docs live on their own
branch, appear at `.apl/` in every worktree, and sync with your team.

## Install

On macOS or Linux, with [Homebrew](https://brew.sh):

```bash
brew install --cask ghmeier/tap/apl
```

Or with npm (Node 22+) or Bun:

```bash
npm i -g @ghmeier/agent-plan
bun i -g @ghmeier/agent-plan
```

Or download [`install.sh`](https://github.com/ghmeier/agent-plan/releases/latest/download/install.sh) and run
`sh install.sh`, which verifies the release binary and puts it in `~/.local/bin`.

Then set up your agents:

```bash
apl setup
```

It installs the plugin in Claude Code and Codex, whichever you have, which teaches them to use `apl` and syncs docs after
each turn. It also asks whether each may run `apl` without your permission. Codex needs that, because its sandbox
otherwise blocks `apl` from committing and syncing docs. They still ask you before `apl share` and `apl init`, which can
publish docs. Then start a new session. Codex asks you to review the plugin's
hooks first.

In a script, such as a cloud environment's setup script, run `apl setup --yes`. If something does not work,
`apl setup --check` shows what is missing.

## Set up a repository

There's nothing to do. The first doc you or an agent creates starts the `apl` branch, which stays in your clone, with no
backup, until you share it. Everyone who can read the repository can then read the docs and their history, including
earlier versions and deleted docs. Until then they are on an ordinary local branch, so `git push --all` publishes them
too. To share them:

```bash
apl share                 # sync docs with origin from now on
apl share --remote mine   # or with another git remote
```

In a clone of a repository that already has docs, the plugin brings them in when the first session starts, and they sync.

Run `apl init` only to choose where docs are kept before there is a doc:

```bash
apl init                  # sync docs with origin
apl init --remote mine    # or with another git remote
apl init --local          # or keep them in this clone only, with no backup
```

The choice applies to this clone only. Run `apl init` again to change it.

## Usage

```bash
apl new plan auth-rewrite                               # create a doc and print its path
apl add notes.md                                        # store an existing file
apl ls                                                  # list docs
apl show plan/auth-rewrite.md                           # read one
apl search auth rewrite                                 # search docs and notes
apl set plan/auth-rewrite.md --status completed         # change its status
apl log plan/auth-rewrite.md -m "Kept session cookies"  # record a note without editing the doc
apl log plan/auth-rewrite.md                            # read its notes
apl link plan/auth-rewrite.md --branch auth-rewrite     # link it to a code branch
apl links                                               # list links
apl share                                               # start syncing docs with origin
apl sync                                                # commit, pull, and push docs
```

You can also edit files in `.apl/` directly. A doc that names a local branch, or the ticket key that starts the
branch's name, is linked to it automatically.

`apl <command> --help` lists every option, and most read commands take `--json`. `apl completion --install` adds tab
completion for bash, zsh, or fish.

## Document types

A doc's type is its folder. The defaults are:

| Type | Statuses |
| --- | --- |
| `plan` | `draft`, `active`, `completed`, `archived` |
| `research` | `draft`, `final`, `archived` |
| `handoff` | `open`, `picked-up`, `closed` |

To define your own, add `.apl/config.json`:

```json
{
  "types": {
    "plan": { "description": "Implementation plans" },
    "adr": {
      "description": "Decision records",
      "statuses": ["proposed", "accepted", "superseded"]
    }
  }
}
```

`apl new` starts a doc from `.apl/.templates/<type>.md`, which can use `{{title}}`, `{{status}}`, `{{type}}`,
`{{name}}`, `{{date}}`, and `{{branch}}`.

## Development

Requires [Bun](https://bun.sh).

```bash
bun install
bun run src/index.ts --help
bun run test
bun run typecheck
bun run lint
```

To release, bump `version` in `package.json` and push a matching `v*` tag. The workflow publishes to GitHub and npm,
and updates the Homebrew tap with the `HOMEBREW_TAP_TOKEN` secret.
