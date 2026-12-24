import { lstat, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../types";
import { writeConfig } from "./config";
import { AgentPlanError } from "./errors";
import { fileExists, readTextIfExists } from "./fs";
import { branchExists, execGit, forbidGitPrompts, isDocsHistory, runGit } from "./git";
import { withStoreLock } from "./lock";
import { findRepoRoot, getConfigPath, getGitCommonDir, getStoreDir, getStoreLink } from "./paths";
import { fetchDocsBranch, upstreamRef } from "./remote";
import { ensureStore } from "./worktree";

const REMOTE = "origin";
const CHECK_TIMEOUT_MS = 5_000;
const REMEMBER_MS = 24 * 60 * 60 * 1000;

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
    await assertNoStrayFiles(repoRoot);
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
 * "no" is remembered for a day, together with the URL that gave it. A failure
 * to ask isn't remembered.
 */
async function originHasDocs(repoRoot: string): Promise<boolean> {
  const url = await originUrl(repoRoot);
  const memory = await getMemoryPath(repoRoot);
  if ((await readTextIfExists(memory)) === url) {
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

function originUrl(repoRoot: string): Promise<string> {
  return execGit(["remote", "get-url", REMOTE], repoRoot);
}

async function getMemoryPath(repoRoot: string): Promise<string> {
  return path.join(await getGitCommonDir(repoRoot), "agent-plan", "origin-without-docs");
}

async function rememberNoDocs(repoRoot: string): Promise<void> {
  const memory = await getMemoryPath(repoRoot);
  await mkdir(path.dirname(memory), { recursive: true });
  await writeFile(memory, await originUrl(repoRoot));
}

/** Fetches origin's docs branch. Returns false when that branch holds something else, such as code. */
async function fetchedDocs(repoRoot: string): Promise<boolean> {
  return (
    (await fetchDocsBranch(repoRoot, REMOTE, DEFAULT_CONFIG)) &&
    (await isDocsHistory(repoRoot, upstreamRef(REMOTE, DEFAULT_CONFIG)))
  );
}

/** `apl init` moves such files into the docs, and the next sync publishes them. */
async function assertNoStrayFiles(repoRoot: string): Promise<void> {
  for (const directory of [await getStoreDir(repoRoot), getStoreLink(repoRoot)]) {
    const isDirectory = await lstat(directory).then(
      (entry) => entry.isDirectory(),
      () => false,
    );
    if (isDirectory && (await readdir(directory)).length > 0) {
      throw new AgentPlanError(
        `${directory} already has files. Run 'apl init' to move them into the docs`,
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
    // Without this the clone would look set up, and later sessions would fail
    // on it instead of trying again. Git refuses once the store is checked out.
    await runGit(["branch", "-D", branch], repoRoot);
    throw err;
  }
}
