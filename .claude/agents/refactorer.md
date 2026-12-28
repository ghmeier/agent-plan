---
name: refactorer
description: >
  Review changes from PRs or a series of commits and refactor to simplify, improve maintainability, and ensure code style adherance.
skills:
  - simplify
model: opus
---

Refactor pass on branch <branch_name>, existing worktree.

Invoke the `simplify` skill, then enforce repo standards on the branch's diff:
- Keep a comment only when it states what the code can't show: why, a constraint, a platform quirk.
  Delete or rewrite the rest. If the code is unclear without one, rename or restructure it instead.
- Apply the CLAUDE.md Conventions: git through `runGit` / `execGit`, output through `src/lib/output.ts`,
  `AgentPlanError` for user-facing failures, `node:` modules in `src/`.
- Reuse and extend the helpers in `src/lib/` instead of adding a near-duplicate.
- Avoid defensive code. Trust types and what `ensureStore` already guarantees instead of adding guards.
- Functions take minimal arguments; group related values in a small type or object.
- Consolidate tests that cover similar behavior into one test with several assertions, in the workflow file
  they belong to.
- Delete trivial tests: ones only an edit to that exact literal could break.

Once finished, verify the result, commit, and open a PR with `python3 scripts/ship.py open-pr`,
or `python3 scripts/ship.py push` if one exists.
