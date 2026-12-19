---
title: "Local docs and personal remotes"
status: completed
tags: [cli, git, sync]
created: 2026-12-19
updated: 2026-12-19
---
# Local docs and personal remotes

## Goal

Today apl assumes the docs branch is pushed to `origin`, where the whole team shares it. An individual on a larger team often can't do that: they may lack permission to push new branches, or the team hasn't agreed to adopt apl and they don't want a stray `apl` branch on the shared remote. They should still get everything apl does locally (the store shared across worktrees, templates, search, notes, links) without touching the team's remote.

Out of scope: a docs store that lives outside the code repo (one personal repo for all projects), and hiding the docs branch under a non-branch ref. Both were considered; see Alternatives.

## Approach

The remote is already a per-clone setting: config lives at `<git-common-dir>/agent-plan/config.json` and is never committed. This work makes the choice explicit instead of something you get by accident.

- `PlanConfig.remote` becomes `string | null`. `null` means local: docs are committed but never fetched or pushed. Older config files without the key fall back to `origin`, because `readConfig` now merges with `DEFAULT_CONFIG`.
- `apl init --local` stores `null`. `init` then skips fetching from origin to seed the branch.
- `apl init --remote <name>` syncs with a remote you own, such as a private repo. It refuses a remote that doesn't exist and prints the `git remote add` command, so a typo can't quietly leave a clone local. `--local` together with `--remote` is an error. Running `apl init` again without either flag keeps the current choice.
- `src/lib/remote.ts` gains `remoteState(repoRoot, config)`: `local`, `none` (the default `origin` doesn't exist yet), `missing` (a remote chosen with `--remote` is gone) or `ready`. `sync`, `pull`, `status` and `init` use it.
- `sync` commits pending edits before it looks at the remote, so a local clone and the Stop hook still record history. A `missing` remote is an error with how to fix it, not a skip: the user thinks they have a backup. Under `--if-changed` (the Stop hook) it only fails when something new was committed, so it doesn't wake the agent every turn. A plain warning wouldn't work there, because `asyncRewake` drops a hook's output unless it exits 2.
- A failed push suggests `apl init --local` or `--remote`, since that's how the target user first runs into the problem.
- In local mode `sync` and `pull` print "Docs are local to this repo, skipping …", which tells it apart from a clone that simply has no remote yet. `status` says "local to this repo, never synced", and `status --json` gains `remote` (`null` when local), alongside the existing fields.
- `ensureStore` in a secondary checkout with no docs branch fails with "not initialized" in local mode instead of trying to fetch.

### Default branch

`defaultBranch` (src/lib/links.ts) used to read the HEAD of the docs remote. A personal remote that holds only docs has `apl` as its default branch, and newer git sets a remote's HEAD on fetch, so the code's default branch would be reported as `apl`. That lets `apl link` run on `main` and makes `recordLinks` treat `main` as a work branch. It now checks `origin` first, then the docs remote, and skips any HEAD equal to the docs branch before falling back to `init.defaultBranch` and `main`/`master`.

### Switching modes

Starting local and later running `apl init --remote mine`, where `mine` already has docs from another machine, works without special handling. The two docs branches share no commit, but `sync` rebases, which replays the local commits onto the remote branch without needing a common ancestor. Docs and notes from both sides survive. Only a doc that both sides changed conflicts, which gives the usual conflict message with steps to fix it. The cost is cosmetic: the history has two "Initialize docs" commits. Covered by a test in `test/sync.test.ts`.

## Alternatives

- **Rely on a missing remote.** This already worked when `origin` didn't exist. On a repo where `origin` exists but rejects the push, the plugin's Stop hook would fail a push after every turn.
- **Hidden ref (`refs/apl/docs`).** This keeps the docs out of `git branch` and out of `git push --all`/`--mirror`, and avoids a clash if the team later adopts apl under the same branch name. Git worktrees need a branch, so `ensureStore` would need a detached checkout and manual ref updates, and the links code reads the branch log. Revisit only if someone actually pushes the docs branch by accident.
- **A separate personal docs repo.** This gives a natural home for one person's docs across all projects, but it gives up apl's core idea: the docs share the code repo's history and are shared with the team at no extra cost. If it's ever built, it should be a separate feature.

## Risks

- Local docs exist only in one clone. Deleting it deletes them. The README says so and points to a personal remote for backup.
- Docs about unreleased code pushed to a personal account may break company policy. The README warns; apl can't check.
- The agent skill tells agents not to claim teammates can see a doc when sync says docs are local.

## Status

- [x] `init --local` / `--remote`, `remoteState`, status output, `defaultBranch` fix, README and skill (branch `claude/wizardly-cerf-tiwi3i`, commit 933c00a)
- [x] Review fixes: commit before skipping sync, error on a vanished chosen remote, push-failure hint, README note on new clones (commit c8d42dd)
- [x] Test: switching from local to a personal remote that already has docs keeps both sides
- [x] PR #15, squash-merged to main as 39e6d27
