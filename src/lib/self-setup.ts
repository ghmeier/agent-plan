import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../types";
import { writeConfig } from "./config";
import { AgentPlanError, StorePathOccupiedError } from "./errors";
import { fileExists, readTextIfExists } from "./fs";
import { branchExists, execGit, forbidGitPrompts, type GitOptions, runGit } from "./git";
import { withStoreLock } from "./lock";
import {
  findRepoRoot,
  getConfigPath,
  getGitCommonDir,
  getStoreDir,
  getStoreLink,
  realpathSafe,
} from "./paths";
import { fetchDocsBranch, isDocsHistory, upstreamRef } from "./remote";
import { ensureStore, listWorktrees } from "./worktree";

const REMOTE = "origin";
const CHECK_TIMEOUT_MS = 5_000;
const REMEMBER_MS = 24 * 60 * 60 * 1000;

/**
 * Limits each fetch at the first session start, which holds the store lock and
 * keeps the session waiting. APL_FETCH_TIMEOUT_MS overrides it.
 */
export const FIRST_FETCH: GitOptions = {
  timeoutMs: Number(process.env.APL_FETCH_TIMEOUT_MS) || 45_000,
};

/**
 * Sets up docs in a clone that has never been set up, when origin has the docs
 * branch. Returns whether it did. Any reason not to, including an origin that
 * can't be reached, is a silent false. It throws when setting up fails, or when
 * it would publish files that someone keeps in `.apl/` without having asked.
 */
export async function setUpFromOrigin(): Promise<boolean> {
  const repoRoot = await findNewCloneOfDocsRepo().catch(() => null);
  if (repoRoot === null) return false;

  return withStoreLock(repoRoot, async () => {
    // Another session may have set the clone up while this one waited.
    if (!(await isNewClone(repoRoot))) return false;
    if (!(await fetchedDocs(repoRoot))) {
      await rememberNoDocs(repoRoot);
      return false;
    }
    await assertNothingInTheWay(repoRoot);
    await setUp(repoRoot);
    return true;
  });
}

async function findNewCloneOfDocsRepo(): Promise<string | null> {
  const repoRoot = await findRepoRoot();
  if (!(await isNewClone(repoRoot))) return null;
  return (await originHasDocs(repoRoot)) ? repoRoot : null;
}

async function isNewClone(repoRoot: string): Promise<boolean> {
  if (await fileExists(getConfigPath(await getGitCommonDir(repoRoot)))) return false;
  return !(await branchExists(repoRoot, DEFAULT_CONFIG.branch));
}

/**
 * Asks origin for the docs branch. The plugin runs this in every repo, so a
 * "no" is remembered for a day, together with a hash of the URL that gave it. A failure
 * to ask isn't remembered.
 */
async function originHasDocs(repoRoot: string): Promise<boolean> {
  const origin = await originId(repoRoot);
  const memory = await getMemoryPath(repoRoot);
  if ((await readTextIfExists(memory)) === origin) {
    const { mtimeMs } = await stat(memory);
    if (Date.now() - mtimeMs < REMEMBER_MS) return false;
  }

  await forbidGitPrompts(repoRoot);
  const { exitCode, stdout } = await runGit(
    ["ls-remote", REMOTE, `refs/heads/${DEFAULT_CONFIG.branch}`],
    repoRoot,
    { timeoutMs: CHECK_TIMEOUT_MS },
  );
  if (exitCode !== 0) return false;
  if (stdout.trim() !== "") return true;

  await rememberNoDocs(repoRoot);
  return false;
}

/** Hashed because the URL can hold a token. Read from config because `git remote get-url` can add one. */
async function originId(repoRoot: string): Promise<string> {
  const url = await execGit(["config", "--get", `remote.${REMOTE}.url`], repoRoot);
  return createHash("sha256").update(url).digest("hex");
}

async function getMemoryPath(repoRoot: string): Promise<string> {
  return path.join(await getGitCommonDir(repoRoot), "agent-plan", "origin-without-docs");
}

async function rememberNoDocs(repoRoot: string): Promise<void> {
  const memory = await getMemoryPath(repoRoot);
  await mkdir(path.dirname(memory), { recursive: true });
  await writeFile(memory, await originId(repoRoot));
}

/** Fetches origin's docs branch. Returns false when that branch holds something else, such as code. */
async function fetchedDocs(repoRoot: string): Promise<boolean> {
  return (
    (await fetchDocsBranch(repoRoot, REMOTE, DEFAULT_CONFIG, FIRST_FETCH)) &&
    (await isDocsHistory(repoRoot, REMOTE, DEFAULT_CONFIG, FIRST_FETCH))
  );
}

/**
 * Refuses when a checkout has files in `.apl/`, since apl moves them into the
 * docs once it runs there and the next sync publishes them. Also refuses when
 * the store or this checkout's link to it can't be created.
 */
async function assertNothingInTheWay(repoRoot: string): Promise<void> {
  const needed = [await getStoreDir(repoRoot), getStoreLink(repoRoot)];
  for (const storePath of needed) {
    const existing = await lstat(storePath).catch(() => null);
    if (existing && !existing.isDirectory() && !existing.isSymbolicLink()) {
      throw new StorePathOccupiedError(storePath);
    }
  }

  const checkouts = (await listWorktrees(repoRoot)).map((worktree) => getStoreLink(worktree.path));
  for (const directory of new Set([...needed, ...checkouts])) {
    const existing = await lstat(directory).catch(() => null);
    if (existing?.isDirectory() && (await readdir(directory)).length > 0) {
      throw new AgentPlanError(
        `${directory} already has files. Run 'apl init' in ${path.dirname(directory)} to move them into the docs`,
      );
    }
  }
}

async function setUp(repoRoot: string): Promise<void> {
  const { branch } = DEFAULT_CONFIG;
  await execGit(["branch", branch, upstreamRef(REMOTE, DEFAULT_CONFIG)], repoRoot);
  try {
    await ensureStore(repoRoot, DEFAULT_CONFIG);
    await writeConfig(repoRoot, DEFAULT_CONFIG);
  } catch (err) {
    // Otherwise the clone would look set up, and later sessions would fail on
    // it instead of trying again.
    await undoSetUp(repoRoot);
    throw err;
  }
}

/** Without --force, git keeps a store that has gained files since, and then its branch too. */
async function undoSetUp(repoRoot: string): Promise<void> {
  const { branch } = DEFAULT_CONFIG;
  const storeDir = await realpathSafe(await getStoreDir(repoRoot));
  // The branch is new, so a store that has it checked out is new as well.
  for (const worktree of await listWorktrees(repoRoot)) {
    if (worktree.branch === branch && (await realpathSafe(worktree.path)) === storeDir) {
      await runGit(["worktree", "remove", worktree.path], repoRoot);
    }
  }
  await runGit(["branch", "-D", branch], repoRoot);
}
