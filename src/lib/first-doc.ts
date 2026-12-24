import { rm } from "node:fs/promises";
import { DEFAULT_CONFIG, type PlanConfig } from "../types";
import { writeConfig } from "./config";
import { BUILTIN_TYPES, type DocType } from "./doc-types";
import { AgentPlanError } from "./errors";
import { fileExists } from "./fs";
import { branchExists, createOrphanBranch, execGit } from "./git";
import { createStore } from "./new-store";
import { hint } from "./output";
import { getConfigPath, getGitCommonDir } from "./paths";
import {
  COMMAND_FETCH,
  fetchDocsBranch,
  isDocsHistory,
  missingRemoteMessage,
  remoteState,
  upstreamRef,
} from "./remote";
import { assertOnlyDocsStray, assertStorePathsFree } from "./stray-files";
import { ensureStore } from "./worktree";

/**
 * Returns the store for a command that writes a doc, creating the docs branch
 * when the repo has none. The remote is asked first, and an answer is required:
 * a branch created next to one that couldn't be seen would start an unrelated
 * history. `validate` checks the request against the types a new store has, so
 * that a mistyped command doesn't leave an empty branch for the next sync to
 * publish. Docs that already lie in `.apl/` are taken in, but anything else
 * there is refused, unless it is one of the `requested` files. Docs that start
 * here stay in the clone until someone shares them, unless `apl init` chose a
 * remote. Callers hold the store lock, and read `config` while they do.
 */
export async function ensureStoreForNewDoc(
  repoRoot: string,
  config: PlanConfig,
  validate: (types: DocType[]) => void,
  requested: string[] = [],
): Promise<string> {
  const { branch } = config;
  if (await branchExists(repoRoot, branch)) return ensureStore(repoRoot, config, { requested });

  const configPath = getConfigPath(await getGitCommonDir(repoRoot));
  const hadConfig = await fileExists(configPath);
  // Docs that an earlier, interrupted run kept local weren't anyone's choice.
  const chosen = hadConfig && !config.notChosen;
  const asked = config.notChosen ? { branch, remote: DEFAULT_CONFIG.remote } : config;
  const remote = await remoteState(repoRoot, asked);
  if (remote.kind === "missing") throw new AgentPlanError(missingRemoteMessage(remote.name));
  await assertStorePathsFree(repoRoot);

  if (remote.kind === "ready" && (await remoteHasDocs(repoRoot, remote.name, asked))) {
    const upstream = upstreamRef(remote.name, asked);
    await assertOnlyDocsStray(repoRoot, requested, upstream);
    await execGit(["branch", branch, upstream], repoRoot);
    return createStore(repoRoot, asked, { requested });
  }

  validate(BUILTIN_TYPES);
  const staysLocal = !chosen || config.remote === null;
  await assertOnlyDocsStray(repoRoot, requested, null, { staysLocal });
  const saved = chosen ? config : { branch, remote: null, notChosen: true };
  // Before the branch exists: a branch without a config syncs with origin.
  await writeConfig(repoRoot, saved);
  let storeDir: string;
  try {
    await createOrphanBranch(repoRoot, branch);
    storeDir = await createStore(repoRoot, saved, { requested });
  } catch (err) {
    if (!hadConfig && !(await branchExists(repoRoot, branch)))
      await rm(configPath, { force: true });
    throw err;
  }
  const whereTheyGo =
    chosen && remote.kind === "ready"
      ? `The next sync pushes it to '${remote.name}'.`
      : chosen
        ? "Docs stay in this clone, with no backup."
        : await unsharedNote(repoRoot);
  hint(`Created branch '${branch}' for this repo's first doc. ${whereTheyGo}`);
  return storeDir;
}

/** Tells the agent that wrote the first doc what to ask the user. */
async function unsharedNote(repoRoot: string): Promise<string> {
  const remotes = (await execGit(["remote"], repoRoot)).split("\n").filter(Boolean);
  const [first] = remotes;
  if (first === undefined) return "Docs stay in this clone, with no backup.";
  const command = remotes.includes("origin") ? "apl share" : `apl share --remote ${first}`;
  return (
    `Docs stay in this clone, with no backup, until they are shared with '${command}'. ` +
    "Ask the user now whether to share them, history included, with everyone who can read the repository."
  );
}

async function remoteHasDocs(
  repoRoot: string,
  remote: string,
  config: PlanConfig,
): Promise<boolean> {
  const found = await fetchDocsBranch(repoRoot, remote, config, COMMAND_FETCH).catch(
    (err: Error) => {
      throw new AgentPlanError(
        `Can't tell whether '${remote}' already has docs: ${err.message}. ` +
          "Try again when it can be reached, or run 'apl init --local' to keep docs in this clone.",
      );
    },
  );
  if (found && !(await isDocsHistory(repoRoot, remote, config, COMMAND_FETCH))) {
    throw new AgentPlanError(
      `Branch '${config.branch}' on '${remote}' wasn't created by apl. ` +
        "Run 'apl init --branch <name>' to keep docs on another branch.",
    );
  }
  return found;
}
