import { rm } from "node:fs/promises";
import type { PlanConfig } from "../types";
import { writeConfig } from "./config";
import { fileExists } from "./fs";
import { runGit } from "./git";
import { getConfigPath, getGitCommonDir, getStoreDir, listWorktrees, realpathSafe } from "./paths";
import { ensureStore, type StoreOptions } from "./worktree";

/**
 * Creates the docs branch with `createBranch` and checks it out. When that
 * fails, everything is undone: the clone would otherwise look set up, and its
 * hooks would fail on it or publish an empty branch. The exception is a store
 * that already has files of the user's in it, which stays, set up.
 */
export async function createStore(
  repoRoot: string,
  config: PlanConfig,
  createBranch: () => Promise<unknown>,
  options: StoreOptions = {},
): Promise<string> {
  const configPath = getConfigPath(await getGitCommonDir(repoRoot));
  const hadConfig = await fileExists(configPath);
  try {
    // First, because a branch without a config syncs with origin.
    await writeConfig(repoRoot, config);
    await createBranch();
    return await ensureStore(repoRoot, config, options);
  } catch (err) {
    if (await removeEmptyStore(repoRoot, config)) {
      await runGit(["branch", "-D", config.branch], repoRoot);
      if (!hadConfig) await rm(configPath, { force: true }).catch(() => {});
    }
    throw err;
  }
}

/** Removes the store unless it has files that aren't committed. Returns whether it is gone. */
async function removeEmptyStore(repoRoot: string, { branch }: PlanConfig): Promise<boolean> {
  const storeDir = await realpathSafe(await getStoreDir(repoRoot));
  // The branch is new, so a store that has it checked out is new as well.
  const store = (await listWorktrees(repoRoot)).find((worktree) => worktree.branch === branch);
  if (!store || (await realpathSafe(store.path)) !== storeDir) return true;

  // Git's own check doesn't count ignored files, or untracked ones when
  // status.showUntrackedFiles is off, and deletes them.
  const status = await runGit(
    ["status", "--porcelain", "--ignored", "--untracked-files=all"],
    store.path,
  );
  if (status.exitCode !== 0 || status.stdout !== "") return false;
  return (await runGit(["worktree", "remove", store.path], repoRoot)).exitCode === 0;
}
