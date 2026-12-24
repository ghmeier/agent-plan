import {
  appendFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { type PlanConfig, STORE_LINK_NAME } from "../types";
import { AgentPlanError, NotInitializedError, StorePathOccupiedError } from "./errors";
import { readTextIfExists } from "./fs";
import { branchExists, execGit, gitPath, runGit } from "./git";
import { withStoreLock } from "./lock";
import { warn } from "./output";
import { getGitCommonDir, getStoreDir, getStoreLink, listWorktrees, realpathSafe } from "./paths";
import { fetchDocsBranch, upstreamRef } from "./remote";
import {
  assertNoConflicts,
  assertOnlyDocsIn,
  assertOnlyDocsStray,
  assertStorePathsFree,
  listFilesRecursive,
} from "./stray-files";

async function lstatSafe(p: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
}

async function pathExists(p: string): Promise<boolean> {
  return (await lstatSafe(p)) !== null;
}

/** Adds `.apl` to `<git-common-dir>/info/exclude` if not already present.
 * This keeps the entry out of the committed `.gitignore` and ensures it is
 * shared across all worktrees via the common git directory. */
async function ensureInfoExclude(gitCommonDir: string): Promise<void> {
  const excludePath = path.join(gitCommonDir, "info", "exclude");

  let contents = "";
  try {
    contents = await readFile(excludePath, "utf8");
  } catch {
    await mkdir(path.dirname(excludePath), { recursive: true });
  }

  if (contents.split("\n").some((l) => l.trim() === STORE_LINK_NAME)) return;

  const suffix = contents.length === 0 || contents.endsWith("\n") ? "" : "\n";
  await appendFile(excludePath, `${suffix}${STORE_LINK_NAME}\n`);
}

export interface StoreOptions {
  /** For `apl init`, which has created the branch, and takes in every file it finds in `.apl/`. */
  isInit?: boolean;
  /** Files in `.apl/` that the user asked to store, and that needn't be docs. */
  requested?: string[];
  /** How long to wait for another apl command when the store has to be made or finished. */
  lockWaitMs?: number;
}

/** Checks out the docs branch at the store path, fetching it from the remote if needed. */
async function addStoreWorktree(
  repoRoot: string,
  storeDir: string,
  config: PlanConfig,
  options: StoreOptions,
): Promise<void> {
  if (!options.isInit && !(await branchExists(repoRoot, config.branch))) {
    if (config.remote === null) throw new NotInitializedError();
    const found = await fetchDocsBranch(repoRoot, config.remote, config).catch(() => false);
    if (!found) throw new NotInitializedError();
    const upstream = upstreamRef(config.remote, config);
    await assertStorePathsFree(repoRoot);
    await assertOnlyDocsStray(repoRoot, [], upstream);
    await execGit(["branch", config.branch, upstream], repoRoot);
  }

  // Drops registrations whose directories were deleted, so a store removed
  // by hand can be recreated instead of failing as "already registered".
  await runGit(["worktree", "prune"], repoRoot);

  const holder = (await listWorktrees(repoRoot)).find((w) => w.branch === config.branch);
  if (holder) {
    throw new AgentPlanError(
      `Branch '${config.branch}' is already checked out at ${holder.path}. ` +
        `Remove that worktree with 'git worktree remove ${holder.path}', then run the command again.`,
    );
  }

  const existing = await lstatSafe(storeDir);
  if (existing?.isSymbolicLink()) {
    // A link here points at some other store. Only the link itself is removed.
    await rm(storeDir);
  } else if (existing?.isDirectory() && !(await pathExists(path.join(storeDir, ".git")))) {
    if (!options.isInit) {
      await assertOnlyDocsIn(repoRoot, storeDir, options.requested ?? [], config.branch);
    }
    await checkOutOverStrayDirectory(repoRoot, storeDir, config.branch);
    return;
  } else if (existing) {
    throw new StorePathOccupiedError(storeDir);
  }

  await mkdir(path.dirname(storeDir), { recursive: true });
  await execGit(["worktree", "add", "--quiet", storeDir, config.branch], repoRoot);
}

/**
 * Checks the docs branch out at the store path when a plain directory is
 * already there, keeping the files in it. Agents write into `.apl/` in the
 * main checkout before any apl command has created the store, and git
 * refuses to check out into a non-empty directory. Refuses before moving
 * anything when a file would overwrite different content on the branch.
 */
async function checkOutOverStrayDirectory(
  repoRoot: string,
  storeDir: string,
  branch: string,
): Promise<void> {
  const files = await listFilesRecursive(storeDir);
  await assertNoConflicts(storeDir, files, async (file) => {
    const { exitCode, stdout } = await runGit(["show", `${branch}:${file}`], repoRoot);
    return exitCode === 0 ? stdout : null;
  });

  const asideDir = await mkdtemp(path.join(await getGitCommonDir(repoRoot), "apl-stray-"));
  const strayDir = path.join(asideDir, STORE_LINK_NAME);
  await rename(storeDir, strayDir);
  try {
    await execGit(["worktree", "add", "--quiet", storeDir, branch], repoRoot);
    await cp(strayDir, storeDir, { recursive: true, force: true });
  } catch (err) {
    // Nothing is lost with --force: the checkout has only what the branch and
    // the set-aside directory have. It exists even after a failed `worktree
    // add`, when a post-checkout hook is what failed.
    await runGit(["worktree", "remove", "--force", storeDir], repoRoot);
    await rename(strayDir, storeDir).catch(() => {
      throw new AgentPlanError(
        `Could not put the files of ${storeDir} back. They are in ${strayDir}. ` +
          `This is what failed first: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    await rm(asideDir, { recursive: true });
    throw err;
  }

  await rm(asideDir, { recursive: true });
  if (files.length > 0) {
    warn(`Moved ${files.length} file(s) from ${storeDir} into the docs store`);
  }
}

/**
 * Moves files from a real `.apl/` directory into the store and replaces the
 * directory with the link. Agents write into `.apl/` in a fresh checkout
 * before any apl command has created the link there, and those files would
 * otherwise be stranded. Refuses when a file would overwrite different
 * content already in the store.
 */
async function adoptStrayDirectory(linkPath: string, storeDir: string): Promise<void> {
  if (await pathExists(path.join(linkPath, ".git"))) {
    throw new StorePathOccupiedError(linkPath);
  }

  const files = await listFilesRecursive(linkPath);
  await assertNoConflicts(linkPath, files, (file) => readTextIfExists(path.join(storeDir, file)));

  await cp(linkPath, storeDir, { recursive: true, force: true });
  await rm(linkPath, { recursive: true });
  if (files.length > 0) {
    warn(`Moved ${files.length} file(s) from ${linkPath} into the docs store`);
  }
}

async function ensureStoreLink(
  repoRoot: string,
  storeDir: string,
  config: PlanConfig,
  options: StoreOptions,
): Promise<void> {
  const linkPath = getStoreLink(repoRoot);
  // True in the main checkout, where `.apl` is the store itself, and in a
  // checkout whose link is already correct.
  if ((await realpathSafe(linkPath)) === (await realpathSafe(storeDir))) return;

  const existing = await lstatSafe(linkPath);
  if (existing?.isSymbolicLink()) {
    // Only the link itself is removed; the directory it pointed to is untouched.
    await rm(linkPath);
  } else if (existing?.isDirectory()) {
    if (!options.isInit) {
      await assertOnlyDocsIn(repoRoot, linkPath, options.requested ?? [], config.branch);
    }
    await adoptStrayDirectory(linkPath, storeDir);
  } else if (existing) {
    throw new StorePathOccupiedError(linkPath);
  }

  await symlink(storeDir, linkPath);
}

/**
 * The branch checked out in the store, "HEAD" when it is on none, or null when
 * there is no store. Asks git in the store, because `git worktree list` still
 * has a store that was deleted, also when a plain directory has taken its place.
 */
export async function storeBranch(repoRoot: string, storeDir: string): Promise<string | null> {
  // A symlink at the store's path, such as one to a store elsewhere, isn't it.
  if (!(await lstatSafe(storeDir))?.isDirectory()) return null;

  const { stdout } = await runGit(
    [
      "rev-parse",
      "--path-format=absolute",
      ...["--show-toplevel", "--git-common-dir", "--symbolic-full-name", "HEAD"],
    ],
    storeDir,
  );
  const [root = "", gitDir = "", head = ""] = stdout.split("\n");
  if ((await realpathSafe(root)) !== (await realpathSafe(storeDir))) return null;
  if ((await realpathSafe(gitDir)) !== (await realpathSafe(await getGitCommonDir(repoRoot)))) {
    return null;
  }
  return head.replace("refs/heads/", "");
}

/** Whether the store is there. Throws when another branch than the docs branch is checked out. */
async function isStore(repoRoot: string, storeDir: string, branch: string): Promise<boolean> {
  const current = await storeBranch(repoRoot, storeDir);
  if (current === null) return false;
  // No branch is checked out in the middle of a rebase.
  if (current === branch || (await operationInProgress(storeDir))) return true;
  // Git sets the branch shortly after it makes the worktree, and was killed in between.
  if (await isHalfMade(storeDir)) return true;
  throw new AgentPlanError(
    `${storeDir} is not on the docs branch '${branch}'. ` +
      `Run 'git -C ${storeDir} switch ${branch}', then run the command again.`,
  );
}

/**
 * Whether git was killed while it checked the docs out. It writes the index
 * last, and without one every doc looks deleted, so the next sync would delete
 * them for everyone.
 */
async function isHalfMade(storeDir: string): Promise<boolean> {
  return !(await pathExists(await gitPath(storeDir, "index")));
}

/** Writes the docs that are missing from a half-made store, and keeps files that someone put there. */
async function finishCheckout(repoRoot: string, storeDir: string, branch: string): Promise<void> {
  // Left by the git that was killed: the caller holds the store lock.
  for (const file of ["index.lock", "HEAD.lock"]) {
    await rm(await gitPath(storeDir, file), { force: true });
  }
  await runGit(["worktree", "unlock", storeDir], repoRoot);
  await execGit(["symbolic-ref", "HEAD", `refs/heads/${branch}`], storeDir);

  const listed = await execGit(["ls-tree", "-r", "-z", "--name-only", "HEAD"], storeDir);
  for (const file of listed.split("\0").filter(Boolean)) {
    const target = path.join(storeDir, file);
    const found = await readTextIfExists(target);
    if (found === null) continue;
    // Git was cut off while it wrote this one.
    const { stdout } = await runGit(["show", `HEAD:${file}`], storeDir);
    if (found !== stdout && stdout.startsWith(found)) await rm(target);
  }

  // The index comes last here too, so that this can be interrupted as well.
  const index = await gitPath(storeDir, "index");
  const unfinished = `${index}.unfinished`;
  await rm(unfinished, { force: true });
  await execGit(["read-tree", "HEAD"], storeDir, { index: unfinished });
  // Without --force it leaves files that are there, and counts them as a failure.
  await runGit(["checkout-index", "--all", "--quiet"], storeDir, { index: unfinished });
  await rename(unfinished, index);
}

/**
 * Ensures the docs store is ready and returns its path: the docs branch
 * checked out at `.apl` in the main checkout, and a `.apl` link to it in
 * every other checkout. Throws NotInitializedError when the branch doesn't exist and
 * cannot be fetched from the configured remote.
 */
export async function ensureStore(
  repoRoot: string,
  config: PlanConfig,
  options: StoreOptions = {},
): Promise<string> {
  const storeDir = await getStoreDir(repoRoot);

  await ensureInfoExclude(await getGitCommonDir(repoRoot));

  const exists = () => isStore(repoRoot, storeDir, config.branch);
  if (!(await exists()) || (await isHalfMade(storeDir))) {
    // With the lock, because a store that another command is making looks half-made.
    const make = async () => {
      if (!(await exists())) await addStoreWorktree(repoRoot, storeDir, config, options);
      else if (await isHalfMade(storeDir)) await finishCheckout(repoRoot, storeDir, config.branch);
    };
    await withStoreLock(repoRoot, make, options.lockWaitMs);
  }

  await ensureStoreLink(repoRoot, storeDir, config, options);
  return storeDir;
}

const IN_PROGRESS_OPERATIONS = [
  { marker: "rebase-merge", name: "rebase", command: "rebase" },
  { marker: "rebase-apply", name: "rebase", command: "rebase" },
  { marker: "MERGE_HEAD", name: "merge", command: "merge" },
  { marker: "CHERRY_PICK_HEAD", name: "cherry-pick", command: "cherry-pick" },
] as const;

/** The git operation the store is in the middle of, if any. */
export async function operationInProgress(
  storeDir: string,
): Promise<(typeof IN_PROGRESS_OPERATIONS)[number] | null> {
  // One rev-parse resolves every marker, printing one path per line in order.
  const markerPaths = (
    await execGit(
      [
        "rev-parse",
        "--path-format=absolute",
        ...IN_PROGRESS_OPERATIONS.flatMap(({ marker }) => ["--git-path", marker]),
      ],
      storeDir,
    )
  ).split("\n");
  for (const [index, operation] of IN_PROGRESS_OPERATIONS.entries()) {
    const markerPath = markerPaths[index];
    if (markerPath && (await pathExists(markerPath))) return operation;
  }
  return null;
}

/**
 * Throws when the store is in the middle of a rebase, merge, or cherry-pick.
 * Committing then would record conflict markers as document content and
 * leave the operation half-finished.
 */
export async function assertNoOperationInProgress(storeDir: string): Promise<void> {
  const operation = await operationInProgress(storeDir);
  if (!operation) return;
  throw new AgentPlanError(
    `A ${operation.name} is in progress in ${storeDir}. Resolve the conflicts, stage the files, ` +
      `and run 'git -C ${storeDir} ${operation.command} --continue', or cancel with ` +
      `'git -C ${storeDir} ${operation.command} --abort'. Then run the command again.`,
  );
}
