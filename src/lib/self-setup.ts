import { DEFAULT_CONFIG } from "../types";
import { AgentPlanError } from "./errors";
import { fileExists } from "./fs";
import { branchExists, execGit, runGit } from "./git";
import { withStoreLock } from "./lock";
import { createStore } from "./new-store";
import { findRepoRoot, getConfigPath, getGitCommonDir } from "./paths";
import { isRemembered, remember } from "./remembered-remotes";
import {
  didNotAnswer,
  fetchDocsBranch,
  isDocsHistory,
  sessionNetwork,
  upstreamRef,
} from "./remote";
import { assertNoStrayFiles, assertStorePathsFree } from "./stray-files";

const REMOTE = "origin";

/**
 * Returns the root of the checkout at `directory` when nobody has set up docs
 * in that clone and origin has them. Any reason not to, including an origin
 * that can't be reached, is a silent null.
 */
export async function findCloneToSetUp(directory: string): Promise<string | null> {
  try {
    const repoRoot = await findRepoRoot(directory);
    if (!(await isNewClone(repoRoot))) return null;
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
export async function setUpFromOrigin(repoRoot: string, lockWaitMs: number): Promise<boolean> {
  const setUp = async () => {
    // Another session may have set the clone up while this one waited.
    if (!(await isNewClone(repoRoot))) return false;
    const found = await fetchedDocs(repoRoot).catch(async (err: Error) => {
      if (!didNotAnswer(err.message)) throw err;
      await remember(repoRoot, REMOTE, "remote-not-answering");
      // A command someone types has a longer limit.
      throw new AgentPlanError(`${err.message}. Run 'apl pull' in ${repoRoot} to finish.`);
    });
    if (!found) {
      await remember(repoRoot, REMOTE, "origin-without-docs");
      return false;
    }
    await assertStorePathsFree(repoRoot);
    await assertNoStrayFiles(repoRoot);
    const { branch } = DEFAULT_CONFIG;
    await execGit(["branch", branch, upstreamRef(REMOTE, DEFAULT_CONFIG)], repoRoot);
    await createStore(repoRoot, DEFAULT_CONFIG);
    return true;
  };
  return withStoreLock(repoRoot, setUp, lockWaitMs);
}

async function isNewClone(repoRoot: string): Promise<boolean> {
  if (await fileExists(getConfigPath(await getGitCommonDir(repoRoot)))) return false;
  return !(await branchExists(repoRoot, DEFAULT_CONFIG.branch));
}

/**
 * Asks origin for the docs branch. The plugin runs this in every repo, so a
 * "no" is remembered for a day, together with a hash of the URL that gave it,
 * and no answer at all for a few minutes. Other failures to ask aren't.
 */
async function originHasDocs(repoRoot: string): Promise<boolean> {
  if (await isRemembered(repoRoot, REMOTE, "origin-without-docs")) return false;
  if (await isRemembered(repoRoot, REMOTE, "remote-not-answering")) return false;

  const { exitCode, stdout, stderr } = await runGit(
    ["ls-remote", REMOTE, `refs/heads/${DEFAULT_CONFIG.branch}`],
    repoRoot,
    sessionNetwork(),
  );
  if (exitCode !== 0) {
    if (didNotAnswer(stderr)) await remember(repoRoot, REMOTE, "remote-not-answering");
    return false;
  }
  if (stdout.trim() !== "") return true;

  await remember(repoRoot, REMOTE, "origin-without-docs");
  return false;
}

/** Fetches origin's docs branch. Returns false when that branch holds something else, such as code. */
async function fetchedDocs(repoRoot: string): Promise<boolean> {
  return (
    (await fetchDocsBranch(repoRoot, REMOTE, DEFAULT_CONFIG, sessionNetwork())) &&
    (await isDocsHistory(repoRoot, REMOTE, DEFAULT_CONFIG, sessionNetwork()))
  );
}
