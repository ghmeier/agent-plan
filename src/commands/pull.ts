import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { execGit, type GitOptions } from "../lib/git";
import { withStoreLock } from "../lib/lock";
import { info, success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import {
  fetchDocsBranch,
  missingRemoteMessage,
  rebaseOntoRemote,
  remoteState,
  upstreamRef,
} from "../lib/remote";
import { ensureStore } from "../lib/worktree";
import { commitPlans } from "./commit";
import { skipMessage } from "./sync";

/**
 * Brings in teammates' doc changes without publishing anything. Pending
 * edits are committed locally first, because rebasing needs a clean store.
 */
export async function pullDocs(
  options: { cwd?: string; quiet?: boolean; fetch?: GitOptions; lockWaitMs?: number } = {},
): Promise<void> {
  const repoRoot = await findRepoRoot(options.cwd);
  const pull = async () => {
    const config = await readConfig(repoRoot);

    // Sets up the store first, which in a fresh clone fetches the docs branch.
    const storeDir = await ensureStore(repoRoot, config);

    const state = await remoteState(repoRoot, config);
    if (state.kind === "missing") throw new AgentPlanError(missingRemoteMessage(state.name));
    if (state.kind !== "ready") {
      if (!options.quiet) info(skipMessage(state, "pull"));
      return;
    }
    const remote = state.name;
    await commitPlans({ cwd: repoRoot, quiet: true });

    const before = await execGit(["rev-parse", "HEAD"], storeDir);
    if (await fetchDocsBranch(repoRoot, remote, config, options.fetch)) {
      await rebaseOntoRemote(storeDir, upstreamRef(remote, config));
    }
    const after = await execGit(["rev-parse", "HEAD"], storeDir);

    if (options.quiet) return;
    if (before === after) {
      info(`Already up to date with ${remote}`);
    } else {
      success(`Pulled doc changes from ${remote}`);
    }
  };
  await withStoreLock(repoRoot, pull, options.lockWaitMs);
}

export function registerPull(program: Command): void {
  program
    .command("pull")
    .description("Rebase onto teammates' doc changes from the remote, without pushing")
    .option("-q, --quiet", "Print nothing unless something goes wrong")
    .action(async (options: { quiet?: boolean }) => {
      await pullDocs(options);
    });
}
