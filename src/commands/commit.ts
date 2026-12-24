import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { stampTimestamps } from "../lib/frontmatter";
import { readTextIfExists } from "../lib/fs";
import { DOCS_PATHSPEC, execGit, runGit, SKIP_CODE_HOOKS } from "../lib/git";
import { recordLinks } from "../lib/links";
import { withStoreLock } from "../lib/lock";
import { info, success, warn } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import { assertNoOperationInProgress, ensureStore } from "../lib/worktree";

/**
 * The store is for prose. Hooks commit and push after every agent turn, so
 * without a limit a data dump an agent saves next to its notes would be
 * pushed to the shared remote, where it stays in history for good.
 */
const MAX_COMMITTED_FILE_BYTES = 1024 * 1024;

/** Staged paths, NUL-delimited so paths with spaces or special characters survive. */
async function stagedPaths(storeDir: string, diffArgs: string[] = []): Promise<string[]> {
  const { stdout } = await runGit(["diff", "--cached", "--name-only", "-z", ...diffArgs], storeDir);
  return stdout.split("\0").filter(Boolean);
}

/** Unstages added or modified files over the size limit, and returns the rest of them. */
async function unstageLargeFiles(storeDir: string): Promise<string[]> {
  const kept: string[] = [];
  const large: string[] = [];
  for (const relPath of await stagedPaths(storeDir, ["--diff-filter=AM"])) {
    const size = (await stat(join(storeDir, relPath)).catch(() => null))?.size ?? 0;
    (size > MAX_COMMITTED_FILE_BYTES ? large : kept).push(relPath);
  }
  if (large.length > 0) {
    await execGit(["reset", "-q", "--", ...large], storeDir);
    warn(`Files over 1 MB are excluded by default: ${large.join(", ")}. `);
  }
  return kept;
}

/**
 * Stages all changes, except new files that the Finder wrote, stamps updated timestamps into
 * modified markdown files that already have frontmatter, then re-stages them.
 * Returns the staged paths, which are empty when there is nothing to commit.
 */
async function stageAndStamp(storeDir: string): Promise<string[]> {
  // Tracked files first, whatever they are: a change left out would stop the next rebase.
  await execGit(["add", "-u"], storeDir);
  await execGit(["add", "-A", "--", ...DOCS_PATHSPEC], storeDir);
  const addedOrModified = await unstageLargeFiles(storeDir);

  const toRestage: string[] = [];

  for (const relPath of addedOrModified.filter((p) => p.endsWith(".md"))) {
    const fullPath = join(storeDir, relPath);
    const raw = await readTextIfExists(fullPath);
    if (raw === null) continue;

    const stamped = stampTimestamps(raw);
    if (stamped !== raw) {
      await writeFile(fullPath, stamped);
      toRestage.push(relPath);
    }
  }

  if (toRestage.length > 0) {
    await execGit(["add", "--", ...toRestage], storeDir);
  }

  return stagedPaths(storeDir);
}

const MAX_PATHS_IN_MESSAGE = 3;

/** Names the staged files, so the docs branch history shows what each commit touched. */
function defaultMessage(paths: string[]): string {
  const shown = paths.slice(0, MAX_PATHS_IN_MESSAGE).join(", ");
  const hidden = paths.length - MAX_PATHS_IN_MESSAGE;
  return hidden > 0 ? `Update ${shown} and ${hidden} more` : `Update ${shown}`;
}

export interface CommitOptions {
  message?: string;
  cwd?: string;
  /** Print nothing, for callers that commit as one step of a larger command. */
  quiet?: boolean;
}

/**
 * Commits pending changes in the store, then records linked code branches
 * that are new or have moved. Returns whether either made a commit.
 */
export async function commitPlans(options: CommitOptions = {}): Promise<boolean> {
  const repoRoot = await findRepoRoot(options.cwd);
  const config = await readConfig(repoRoot);

  const storeDir = await ensureStore(repoRoot, config);

  await assertNoOperationInProgress(storeDir);
  const staged = await stageAndStamp(storeDir);
  const hasChanges = staged.length > 0;

  if (hasChanges) {
    const message = options.message ?? defaultMessage(staged);
    await execGit(["commit", SKIP_CODE_HOOKS, "-m", message], storeDir);
  }

  // After the doc commit, so the index is clean and the link commits are empty.
  const recordedLinks = await recordLinks(repoRoot, storeDir);

  if (!options.quiet) {
    if (hasChanges) success("Committed doc changes");
    if (recordedLinks > 0) {
      success(`Recorded links for ${recordedLinks} ${recordedLinks === 1 ? "branch" : "branches"}`);
    }
    if (!hasChanges && recordedLinks === 0) info("Nothing to commit");
  }
  return hasChanges || recordedLinks > 0;
}

export function registerCommit(program: Command): void {
  program
    .command("commit")
    .description("Commit pending changes in .apl/")
    .option("-m, --message <msg>", "Commit message")
    .action(async (opts) => {
      await withStoreLock(await findRepoRoot(), () => commitPlans(opts));
    });
}
