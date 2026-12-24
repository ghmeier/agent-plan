import type { PlanConfig } from "../types";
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
 * there is refused, unless it is one of the `requested` files. The new branch
 * stays in the clone unless `apl init` chose a remote. Callers hold the store
 * lock, and read `config` while they do.
 */
export async function ensureStoreForNewDoc(
  repoRoot: string,
  config: PlanConfig,
  validate: (types: DocType[]) => void,
  requested: string[] = [],
): Promise<string> {
  const { branch } = config;
  if (await branchExists(repoRoot, branch)) return ensureStore(repoRoot, config, { requested });

  const remote = await remoteState(repoRoot, config);
  if (remote.kind === "missing") throw new AgentPlanError(missingRemoteMessage(remote.name));
  await assertStorePathsFree(repoRoot);

  if (remote.kind === "ready" && (await remoteHasDocs(repoRoot, remote.name, config))) {
    const upstream = upstreamRef(remote.name, config);
    await assertOnlyDocsStray(repoRoot, requested, upstream);
    const joinOrigin = () => execGit(["branch", branch, upstream], repoRoot);
    return createStore(repoRoot, config, joinOrigin, { requested });
  }

  validate(BUILTIN_TYPES);
  await assertOnlyDocsStray(repoRoot, requested, null);
  const isChosen = await fileExists(getConfigPath(await getGitCommonDir(repoRoot)));
  const saved = isChosen ? config : { branch, remote: null };
  const storeDir = await createStore(repoRoot, saved, () => createOrphanBranch(repoRoot, branch), {
    requested,
  });
  hint(
    `Created branch '${branch}' for this repo's first doc. ` +
      (saved.remote === null
        ? "Docs stay in this clone, with no backup. If the user wants to share them with everyone " +
          "who can read the repo, run 'apl init --remote origin' and 'apl sync'."
        : `The next sync pushes it to '${saved.remote}'.`),
  );
  return storeDir;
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
