import type { Command } from "commander";
import { readConfig, writeConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { branchExists, createOrphanBranch } from "../lib/git";
import { installAutoCommitHook, removeAutoCommitHook } from "../lib/hooks";
import { withStoreLock } from "../lib/lock";
import { info, success, warn } from "../lib/output";
import { findRepoRoot, getStoreDir } from "../lib/paths";
import {
  assertRemoteExists,
  createBranchFromRemote,
  missingRemoteMessage,
  remoteExists,
  remoteState,
} from "../lib/remote";
import { ensureStore, storeBranch } from "../lib/worktree";
import { DEFAULT_CONFIG } from "../types";

export interface InitOptions {
  branch?: string;
  cwd?: string;
  autoCommit?: boolean;
  /** Remote to sync docs with instead of the configured one. */
  remote?: string;
  /** Keep docs in this repo and never fetch or push them. */
  local?: boolean;
}

export async function initPlans(options: InitOptions = {}): Promise<void> {
  const repoRoot = await findRepoRoot(options.cwd);

  if (options.local && options.remote !== undefined) {
    throw new AgentPlanError("Choose either --local or --remote, not both.");
  }
  if (options.remote !== undefined) {
    await assertRemoteExists(repoRoot, options.remote, `apl init --remote ${options.remote}`);
  }

  const existingConfig = await readConfig(repoRoot);
  const branch = options.branch ?? existingConfig.branch ?? DEFAULT_CONFIG.branch;
  // A first doc that was interrupted leaves a config and no branch: nothing was chosen.
  const interrupted =
    existingConfig.notChosen && !(await branchExists(repoRoot, existingConfig.branch));
  const configured = interrupted ? DEFAULT_CONFIG.remote : existingConfig.remote;
  const remote = options.local ? null : (options.remote ?? configured);

  const storeDir = await getStoreDir(repoRoot);
  if (branch !== existingConfig.branch) {
    const current = await storeBranch(repoRoot, storeDir);
    if (current !== null && current !== branch) {
      throw new AgentPlanError(
        `Docs in this clone are already on branch '${existingConfig.branch}'. To use '${branch}' instead, ` +
          `run 'apl commit' and 'git worktree remove ${storeDir}', then run the command again.`,
      );
    }
  }

  const alreadyExisted = await branchExists(repoRoot, branch);

  if (!alreadyExisted) {
    // Before the branch exists: a branch without a config syncs with origin.
    await writeConfig(repoRoot, { branch, remote });

    // Prefer building on an existing remote branch so that teammates who init
    // independently end up with shared history rather than unrelated orphans.
    const builtFromRemote =
      remote !== null &&
      (await remoteExists(repoRoot, remote)) &&
      (await createBranchFromRemote(repoRoot, remote, { branch, remote }).catch(() => false));

    // No remote, or the branch doesn't exist there yet: create a fresh orphan.
    if (!builtFromRemote) {
      await createOrphanBranch(repoRoot, branch);
    }
  }

  await ensureStore(repoRoot, { branch, remote }, { isInit: true });

  await writeConfig(repoRoot, { branch, remote });

  if (options.autoCommit === true) {
    await installAutoCommitHook(repoRoot);
  } else if (options.autoCommit === false) {
    await removeAutoCommitHook(repoRoot);
  }

  if (alreadyExisted) {
    success(`Doc storage already initialized (branch '${branch}' exists)`);
  } else {
    success(`Initialized doc storage on branch '${branch}'`);
  }
  const state = await remoteState(repoRoot, { branch, remote });
  if (state.kind === "local") {
    info("Docs stay in this repo: sync commits them but never fetches or pushes");
  } else if (state.kind === "missing") {
    warn(missingRemoteMessage(state.name));
  } else if (state.kind === "ready") {
    info(`Docs sync with remote '${remote}'`);
  }
}

export function registerInit(program: Command): void {
  program
    .command("init")
    .description("Initialize doc storage in the current repository")
    .option("--branch <name>", "Branch name for doc storage (default: apl)")
    .option("--remote <name>", "Sync docs with this git remote instead of origin")
    .option("--local", "Keep docs in this repo and never fetch or push them")
    .option("--auto-commit", "Install a post-commit hook that auto-commits doc changes")
    .option("--no-auto-commit", "Remove the auto-commit hook if one is installed")
    .action(async (opts) => {
      // A session starting in this repo may be setting it up at the same time.
      await withStoreLock(await findRepoRoot(), () => initPlans(opts));
    });
}
