# agent-plan (`apl`)

A TypeScript CLI, developed with Bun and published for Node, that stores agent-written markdown (plans, research, handoffs) on an orphan git branch (`apl`), so it never touches the code branch. README.md covers setup and everyday use, and `apl <command> --help` covers every option; keep both in sync when commands or flags change.

## Commands

```bash
bun run test             # end-to-end CLI tests, one per CPU core at a time
bun test test/sync.test.ts -t "conflicting"   # one file or test name
bun run typecheck        # tsc --noEmit
bun run lint             # biome check; lint:fix to autoformat
bun src/index.ts <cmd>   # run the CLI from source
bun run test:dist        # build dist/apl.js and run the tests against it under Node
bun run test:binary      # build the standalone dist/apl and run the tests against it
```

Run all three (test, typecheck, lint) before calling work done. Run the full suite with `bun run test`, not bare `bun test`: Bun runs 20 tests at once regardless of cores, and on a machine with fewer cores each test slows until it passes the 5s timeout.

Releases are published to npm as `@ghmeier/agent-plan`, as standalone binaries on a GitHub release, and as a cask in `ghmeier/homebrew-tap`, by `.github/workflows/publish.yml` when a `v*` tag is pushed. `scripts/homebrew-cask.sh` writes the cask, and the workflow pushes it with the `HOMEBREW_TAP_TOKEN` secret. The binaries are native code from `bun compile`, which can't cross-compile, so `.github/workflows/binaries.yml` builds and tests each one on its own platform. The npm package is `dist/apl.js`, a single Node bundle built by `scripts/build.ts` with no runtime dependencies, so every package in `package.json` is a devDependency. `install.sh` installs a release binary; keep it POSIX `sh`. Workflow actions are locked in `.github/workflows/actions.lock` by [`gh actions-lock`](https://github.com/github/gh-actions-lock); rerun it after changing any `uses:`, and the `verify-lockfile` workflow fails CI if you don't. CI runs on Linux, where git versions can differ from local macOS, so be careful with git behavior that varies across versions.

## Layout

- `src/index.ts`: commander setup. Each command lives in `src/commands/<name>.ts` and exports `register<Name>(program)`.
- `src/lib/worktree.ts`: `ensureStore`, the core invariant. The docs branch is checked out once, at `.apl` in the main checkout (the store), and every other checkout gets a `.apl` symlink to it. It stays out of `.git/` because Claude Code prompts on every write there; bare repos fall back to `<git-common-dir>/agent-plan/worktree`. Commands call `ensureStore` first and use the path it returns, never the `.apl` link. It asks git inside `.apl` whether the docs branch is checked out there, and `runGit` keeps git from looking above `.apl`: in a plain folder of that name, git would commit and rebase the user's code.
- `src/lib/paths.ts`: repo root discovery (which maps the store itself back to a checkout), store paths, and `resolvePlanPath` (maps a user path to its path in the store).
- `src/lib/config.ts`: config is JSON at `<git-common-dir>/agent-plan/config.json`, shared by all checkouts and never committed.
- `src/lib/doc-types.ts`: doc types. A doc's type is its top-level directory in the store; types come from a `config.json` committed on the docs branch, or the built-ins (`plan`, `research`, `handoff`). Also templates for `apl new`. Status validity depends on the type, so it's checked at display time (`withValidStatus`), never while parsing.
- `src/lib/frontmatter.ts`: YAML frontmatter parsing, and `setFrontmatterFields`, which edits only the lines for the keys it sets so everything else in a user's frontmatter survives. Never re-serialize a whole frontmatter block.
- `src/lib/hooks.ts`: the optional post-commit auto-commit hook. It appends a marked section to an existing hook rather than overwriting it.
- `src/lib/links.ts`: links between docs and the code branches that implement them. The working link is git config in the code repo (`branch.<name>.apl-doc`); the record is an empty commit on the docs branch with `Linked-Doc`, `Code-Branch`, and `Code-Commit` trailers. `recordLinks` runs on every commit and sync; it links each local branch to the docs in git config and to the docs that name it (full name or leading ticket key), skipping pairs whose latest record is an unlink. Queries read only the docs-branch log, never a file.
- `src/lib/first-doc.ts`: creates the docs branch when `new` or `add` writes the first doc of a repo, only after the remote answers that it has none. That branch stays in the clone (`remote: null`) until `apl share`, unless `apl init` chose a remote. The config, marked `notChosen`, is written before the branch, because a branch without a config syncs with origin. It takes in the docs that agents already wrote in `.apl/`, and refuses when anything else is there, such as a `.env`, because the next sync would publish it.
- `src/lib/stray-files.ts`: files in `.apl/` that no apl command has moved into the store yet, in any checkout, and the checks on them before they are. Only docs, `config.json`, and templates are taken in, except by `apl init`.
- `src/lib/new-store.ts`: checks out a docs branch that was just created, and undoes that when it fails, except when the store already has files that aren't committed.
- `src/lib/self-setup.ts`: sets up a new clone at session start when origin has the docs branch. It must stay silent when origin has none or can't be reached, and it never creates a docs branch of its own. It refuses, with a message, when any checkout's `.apl/` already has files, because apl would move them into the docs and publish them.
- `src/lib/agents.ts`: where Claude Code and Codex keep the plugin's state and command permissions, for `apl setup`, which prepares a machine and never needs a repo. Allowing `apl` always comes with rules that make the agent ask before `ASKED_COMMANDS` (`share`, `init`), which can publish docs; `index.ts` refuses those unless they directly follow `apl`, so that the rules match. These are the user's own files: `json-edit.ts` only inserts text into `settings.json`, and a file that can't be understood is left alone. `apl setup` matches `ase setup` of agent-session in options, exit codes, and wording; keep them in step.
- `src/lib/remote.ts`: fetch, rebase, and ahead/behind helpers shared by `sync`, `share`, `pull`, and `status`, and the time limits for unattended git.
- `src/lib/remembered-remotes.ts`: what a session start or Stop hook learned about a remote (no docs, or no answer), so that later session starts skip the network for a while.
- `src/lib/reported-failures.ts`: which sync failures the Stop hook already reported to which session, as empty marker files in `<git-common-dir>/agent-plan/reported-failures/`, so a failure wakes a session once instead of at every turn. A successful sync from the hook clears them.
- `plugins/agent-plan/`: the Claude Code and Codex plugin (skill and hooks) that teams enable to teach agents the tool. Both agents share the skill. Claude Code reads `.claude-plugin/plugin.json` and `hooks/hooks.json`, listed by `.claude-plugin/marketplace.json`; Codex reads the root `plugin.json` and `hooks/codex-hooks.json`, listed by `.agents/plugins/marketplace.json`. Codex rejects unknown manifest fields and has no `asyncRewake`, which is why each agent has its own manifest and hooks file; keep the two hooks files in step. Their commands check that the directory still exists, because the binary can fail before any of our code runs in one that was deleted. They run anyway when there is no `pwd` program, so that an unusual system never skips them silently. Update the skill when a command agents use changes, and check it with `claude plugin validate .`. The plugin has no `version` on purpose, so every commit reaches users.
- `src/commands/complete.ts` is the hidden backend for shell completion; `completion.ts` emits the bash/zsh/fish scripts that call it.

## Conventions

- Git calls go through `runGit` / `execGit` in `src/lib/git.ts`, never a git library or a direct `spawn`. Those helpers set `APL_INTERNAL`, which the auto-commit hook checks so apl's own commits don't trigger it. `.apl` is added to `<git-common-dir>/info/exclude`, not `.gitignore`.
- Git runs with `LC_ALL=C`, so that its messages can be matched. Pass `sessionNetwork()`, `UNATTENDED_FETCH`, or `COMMAND_FETCH` from `src/lib/remote.ts` to a fetch or push that must not hang or ask for a password. A session start takes at most about 5s however the remote behaves: its network calls get `sessionNetwork()`, which shares one limit between them, it waits 1s for the store lock and otherwise goes without, it works on several clones at once, and so nothing it runs may rely on the process's working directory.
- User-facing failures throw `AgentPlanError` (or a subclass in `src/lib/errors.ts`) with an actionable message; `index.ts` maps it to an exit code. Anything else exits 2 as "Unexpected error".
- Print through `src/lib/output.ts` (`success`, `warn`, `info`, `error`) so `NO_COLOR` / `--no-color` is respected. Read commands support `--json`; keep that output stable because agents parse it.
- Compare paths with `realpath` first. On macOS `/var` and `/tmp` are symlinks to `/private/...`, so plain string comparison of paths gives false mismatches.
- No migration code for old layouts: the tool is pre-release.
- `src/` runs on Node 22+, so it uses `node:` modules, never `Bun` APIs (lint enforces this). File helpers are in `src/lib/fs.ts`. Tests and `scripts/` run under Bun and use `Bun.*` and `bun:test` freely. Use `bun`/`bunx` for development, not `npm`/`npx`.

## Tests

Tests are end-to-end: they drive the real CLI as a subprocess against throwaway repos. Never let a test reach the developer's real `claude`, `codex`, or home directory (see `createMachine` in `machine-setup.test.ts`). Don't import command functions directly into tests.

- Use helpers from `test/harness.ts` (`repo.storeDir` is the checkout's `.apl` link): `createInitializedRepo`, `createRepo`, `createRemote` + `addOrigin`, `createSecondaryCheckout`, `addPlan`, `apl(cwd, args)`, `aplInTerminal(cwd, args, typed)`, `git(cwd, args)`, `planLogMessages`, and for links `startWorkBranch`, `commitCode`, `readLinks`. Clean up with `await using repo = ...`.
- The harness strips inherited `GIT_*` variables and global git config, and puts an `apl` shim first on `PATH` so hooks and completion scripts call the code under test. Don't bypass `run()` when spawning processes in tests.
- Tests run concurrently, so every test must build its own repos and share no state.
- Group tests by user workflow (`authoring`, `reading`, `sync`, `checkouts`, `init`, `machine-setup`, `types`, `completion`, `linking`), not by source file.
