import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG } from "../types";
import { readConfig } from "./config";
import { fileExists, readTextIfExists } from "./fs";
import { branchExists, execGit, runGit } from "./git";
import { withStoreLock } from "./lock";
import { createStore } from "./new-store";
import { findRepoRoot, getConfigPath, getGitCommonDir } from "./paths";
import { fetchDocsBranch, isDocsHistory, UNATTENDED_FETCH, upstreamRef } from "./remote";
import { assertNoStrayFiles, assertStorePathsFree } from "./stray-files";

const REMOTE = "origin";
const CHECK_TIMEOUT_MS = 5_000;
const REMEMBER_MS = 24 * 60 * 60 * 1000;

/**
 * Returns the root of the checkout at `directory` when nobody has set up docs
 * in that clone and origin has them. Any reason not to, including an origin
 * that can't be reached, is a silent null.
 */
export async function findCloneToSetUp(directory: string): Promise<string | null> {
  try {
    const repoRoot = await findRepoRoot(directory);
    if (!(await isNewClone(repoRoot))) {
      await waitIfAnotherSessionHasYetToCreateTheBranch(repoRoot);
      return null;
    }
    return (await originHasDocs(repoRoot)) ? repoRoot : null;
  } catch {
    return null;
  }
}

/**
 * Sets up docs in a clone that `findCloneToSetUp` returned. Returns whether it
 * did. Throws when that fails, or when it would publish files that someone
 * keeps in `.apl/` without having asked.
 */
export async function setUpFromOrigin(repoRoot: string): Promise<boolean> {
  return withStoreLock(repoRoot, async () => {
    // Another session may have set the clone up while this one waited.
    if (!(await isNewClone(repoRoot))) return false;
    if (!(await fetchedDocs(repoRoot))) {
      await rememberNoDocs(repoRoot);
      return false;
    }
    await assertStorePathsFree(repoRoot);
    await assertNoStrayFiles(repoRoot);
    const { branch } = DEFAULT_CONFIG;
    await createStore(repoRoot, DEFAULT_CONFIG, () =>
      execGit(["branch", branch, upstreamRef(REMOTE, DEFAULT_CONFIG)], repoRoot),
    );
    return true;
  });
}

async function waitIfAnotherSessionHasYetToCreateTheBranch(repoRoot: string): Promise<void> {
  const { branch } = await readConfig(repoRoot);
  if (!(await branchExists(repoRoot, branch))) await withStoreLock(repoRoot, async () => {});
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

  const { exitCode, stdout } = await runGit(
    ["ls-remote", REMOTE, `refs/heads/${DEFAULT_CONFIG.branch}`],
    repoRoot,
    { timeoutMs: CHECK_TIMEOUT_MS, noPrompts: true },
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
    (await fetchDocsBranch(repoRoot, REMOTE, DEFAULT_CONFIG, UNATTENDED_FETCH)) &&
    (await isDocsHistory(repoRoot, REMOTE, DEFAULT_CONFIG, UNATTENDED_FETCH))
  );
}
