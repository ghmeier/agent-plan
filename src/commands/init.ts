import type { Command } from "commander";
import { readConfig, writeConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { fileExists } from "../lib/fs";
import { branchExists, createOrphanBranch, execGit } from "../lib/git";
import { installAutoCommitHook, removeAutoCommitHook } from "../lib/hooks";
import { withStoreLock } from "../lib/lock";
import { info, success, warn } from "../lib/output";
import { findRepoRoot, getConfigPath, getGitCommonDir, getStoreDir } from "../lib/paths";
import {
  missingRemoteMessage,
  remoteExists,
  remoteHasDocsBranch,
  remoteState,
  upstreamRef,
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
  if (options.remote !== undefined && !(await remoteExists(repoRoot, options.remote))) {
    throw new AgentPlanError(
      `Remote '${options.remote}' does not exist. Add it with ` +
        `'git remote add ${options.remote} <url>', then run 'apl init --remote ${options.remote}' again.`,
    );
  }

  const existingConfig = await readConfig(repoRoot);
  const branch = options.branch ?? existingConfig.branch ?? DEFAULT_CONFIG.branch;
  let remote = options.local ? null : (options.remote ?? existingConfig.remote);
  const isChosen =
    options.local ||
    options.remote !== undefined ||
    (await fileExists(getConfigPath(await getGitCommonDir(repoRoot))));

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
    // Prefer building on an existing remote branch so that teammates who init
    // independently end up with shared history rather than unrelated orphans.
    // Asked before anything is written, because the remote may not answer.
    const upstream =
      remote !== null &&
      (await remoteExists(repoRoot, remote)) &&
      (await remoteHasDocsBranch(repoRoot, remote, { branch, remote }))
        ? upstreamRef(remote, { branch, remote })
        : null;

    // Before the branch, because a branch without a config syncs with origin.
    await writeConfig(repoRoot, { branch, remote: isChosen ? remote : null });

    if (upstream !== null) {
      await execGit(["branch", branch, upstream], repoRoot);
    } else {
      if (!isChosen) remote = null;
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
  } else if (options.remote !== undefined) {
    info(`Docs sync with remote '${remote}'`);
  }
}

export function registerInit(program: Command): void {
  program
    .command("init")
    .description("Initialize doc storage in the current repository")
    .option("--branch <name>", "Branch name for doc storage (default: apl)")
    .option("--remote <name>", "Sync docs with this git remote, such as origin")
    .option("--local", "Keep docs in this repo and never fetch or push them")
    .option("--auto-commit", "Install a post-commit hook that auto-commits doc changes")
    .option("--no-auto-commit", "Remove the auto-commit hook if one is installed")
    .action(async (opts) => {
      // A session starting in this repo may be setting it up at the same time.
      await withStoreLock(await findRepoRoot(), () => initPlans(opts));
    });
}
