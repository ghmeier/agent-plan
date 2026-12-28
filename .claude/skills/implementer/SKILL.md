---
name: implementer
description: >
  Implement a single, focused task in a git worktree. Use when asked to "work on this task", "fix this bug",
  "add this feature", or when a project lead delegates one. Writes the code and tests, verifies, and pushes or
  opens a PR. Works on one PR at a time with minimal, focused changes.
---

CLAUDE.md has the invariants, conventions and test guidance. This skill covers the order of work and what
CLAUDE.md, the linters and the hooks don't.

## 1. Set up

```bash
git fetch origin
wt switch --create descriptive-name --base origin/main   # or the parent branch, for a stacked PR
```

Never use `git checkout -b` in the main checkout, and never edit it. If the task is unclear after reading the
files it names, ask before starting.

## 2. Explore and implement

Find the closest existing command and follow it. Search `src/lib/` before writing a helper, and read each file
once. Use an `Explore` agent for a question that spans more than about 5 files.

Change only what the task needs. A new command or flag also needs its README entry and, if agents use it, its
line in the plugin skill (`plugins/agent-plan/skills/`).

## 3. Test

Write the test first when you can, in the workflow file the behavior belongs to, copying the nearest existing
test. Test the behavior through the CLI, with `await using repo = ...` and no shared state.

- Give related docs different names and contents, so a test fails when the code returns the wrong one.
- Git behavior differs between the local machine and Linux CI. Don't assert on git's own message text.
- Run one file while iterating (`bun test test/sync.test.ts`). `scripts/ship.py verify` runs the full suite.
- Try the change by hand too: run `bun src/index.ts <cmd>` in a scratch git repo from `mktemp -d`.

## 4. Verify and finish

1. If a project lead didn't dispatch you, run the `simplify` skill on your diff.
2. Run `python3 scripts/ship.py verify`, fix what it reports, and commit.
3. If a project lead dispatched you, run `python3 scripts/ship.py push`: the refactorer opens the PR.
   Otherwise run `python3 scripts/ship.py open-pr --title "<plain sentence>" --notes <file>`, with the notes
   in prose: what changed and why.
4. Report the branch, the PR URL if you opened one, and a one-paragraph summary. Then end your run.

Never tag, publish or bump the version.

## Review comments

Read the whole thread first, and check with the PR owner before acting on anyone else's comment. Reply only to
a question that hasn't been answered, and answer it even if your code change does too:

```bash
gh api repos/{owner}/{repo}/pulls/{pr_number}/comments --method POST -F in_reply_to={comment_id} -f body="<your reply>"
```
