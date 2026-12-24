import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { PlanConfig } from "../types";
import { writeConfig } from "./config";
import { AgentPlanError, StorePathOccupiedError } from "./errors";
import { fileExists, readTextIfExists } from "./fs";
import { runGit } from "./git";
import { getConfigPath, getGitCommonDir, getStoreDir, getStoreLink, realpathSafe } from "./paths";
import { isDocPath } from "./plan-files";
import { assertNoConflicts, ensureStore, listFilesRecursive, listWorktrees } from "./worktree";

/**
 * Checks out the docs branch that the caller has just created. When that
 * fails, the branch is removed again: the clone would otherwise look set up,
 * and its hooks would fail on it or publish an empty branch.
 */
export async function createStore(repoRoot: string, config: PlanConfig): Promise<string> {
  const configPath = getConfigPath(await getGitCommonDir(repoRoot));
  const hadConfig = await fileExists(configPath);
  try {
    // First, because nothing has been moved into the store yet if it fails.
    await writeConfig(repoRoot, config);
    return await ensureStore(repoRoot, config);
  } catch (err) {
    if (!hadConfig) await rm(configPath, { force: true }).catch(() => {});
    await removeStore(repoRoot, config);
    throw err;
  }
}

/** Without --force, git keeps a store that has gained files since, and then its branch too. */
async function removeStore(repoRoot: string, { branch }: PlanConfig): Promise<void> {
  const storeDir = await realpathSafe(await getStoreDir(repoRoot));
  // The branch is new, so a store that has it checked out is new as well.
  for (const worktree of await listWorktrees(repoRoot)) {
    if (worktree.branch === branch && (await realpathSafe(worktree.path)) === storeDir) {
      await runGit(["worktree", "remove", worktree.path], repoRoot);
    }
  }
  await runGit(["branch", "-D", branch], repoRoot);
}

/** Refuses when a file sits where the store or this checkout's link to it belongs. */
export async function assertStorePathsFree(repoRoot: string): Promise<void> {
  for (const storePath of await neededPaths(repoRoot)) {
    const existing = await lstat(storePath).catch(() => null);
    if (existing && !existing.isDirectory() && !existing.isSymbolicLink()) {
      throw new StorePathOccupiedError(storePath);
    }
  }
}

/** Refuses when a checkout has any files in `.apl/`. */
export async function assertNoStrayFiles(repoRoot: string): Promise<void> {
  for (const directory of await strayDirectories(repoRoot)) {
    if ((await readdir(directory)).length > 0) {
      throw new AgentPlanError(
        `${directory} already has files. Run 'apl init' in ${path.dirname(directory)} to move them into the docs`,
      );
    }
  }
}

const MAX_NAMED_FILES = 5;

/**
 * Refuses when a checkout has something other than docs in `.apl/`, such as a
 * `.env`, except for `requested`, the files the user asked to store. Also
 * refuses docs that couldn't be moved into the store, because of another
 * version of them in another checkout or at `upstream`.
 */
export async function assertOnlyDocsStray(
  repoRoot: string,
  requested: string[],
  upstream: string | null,
): Promise<void> {
  const requestedPaths = await Promise.all(requested.map(realpathSafe));
  const [storeDir = ""] = await neededPaths(repoRoot);
  for (const directory of await strayDirectories(repoRoot)) {
    const files = await listFilesRecursive(directory);
    const others: string[] = [];
    for (const file of files) {
      const absolutePath = path.join(directory, file);
      if (requestedPaths.includes(await realpathSafe(absolutePath))) continue;
      const isRegularFile = (await lstat(absolutePath)).isFile();
      if (!isRegularFile || !isDocPath(file)) others.push(file);
    }
    if (others.length > 0) {
      const named = others.sort().slice(0, MAX_NAMED_FILES).join(", ");
      const hidden = others.length - MAX_NAMED_FILES;
      throw new AgentPlanError(
        `${directory} has files that are not docs, and the next sync would publish them: ` +
          `${named}${hidden > 0 ? ` and ${hidden} more` : ""}. Move them somewhere else, ` +
          `or run 'apl init' in ${path.dirname(directory)} to store them with the docs.`,
      );
    }

    await assertNoConflicts(directory, files, async (file) => {
      if (upstream !== null) {
        const stored = await runGit(["show", `${upstream}:${file}`], repoRoot);
        if (stored.exitCode === 0) return stored.stdout;
      }
      return directory === storeDir ? null : readTextIfExists(path.join(storeDir, file));
    });
  }
}

/** The store's path and this checkout's link to it, which are the same in the main checkout. */
async function neededPaths(repoRoot: string): Promise<string[]> {
  return [await getStoreDir(repoRoot), getStoreLink(repoRoot)];
}

/** Every checkout's `.apl` that is a directory of its own. Commands run there move its files into the store. */
async function strayDirectories(repoRoot: string): Promise<string[]> {
  const checkouts = (await listWorktrees(repoRoot)).map((worktree) => getStoreLink(worktree.path));
  const directories: string[] = [];
  for (const candidate of new Set([...(await neededPaths(repoRoot)), ...checkouts])) {
    const existing = await lstat(candidate).catch(() => null);
    if (existing?.isDirectory()) directories.push(candidate);
  }
  return directories;
}
