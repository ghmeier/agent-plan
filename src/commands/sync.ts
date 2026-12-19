import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { runGit, SKIP_CODE_HOOKS } from "../lib/git";
import { withStoreLock } from "../lib/lock";
import { info, success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import {
  aheadBehind,
  fetchDocsBranch,
  rebaseOntoRemote,
  syncRemote,
  upstreamRef,
} from "../lib/remote";
import { ensureStore } from "../lib/worktree";
import type { PlanConfig } from "../types";
import { commitPlans } from "./commit";

export interface SyncOptions {
  cwd?: string;
  /** Skip the network entirely when there's nothing local to publish. */
  ifChanged?: boolean;
}

/**
 * Syncs the docs branch: commits pending worktree changes, rebases them onto
 * the remote branch, then pushes. Skips gracefully when no remote is configured.
 */
export async function syncPlans(options: SyncOptions = {}): Promise<void> {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = await findRepoRoot(cwd);
  await withStoreLock(repoRoot, async () => {
    const config = await readConfig(repoRoot);

    // Sets up the store first, which in a fresh clone fetches the docs branch.
    const storeDir = await ensureStore(repoRoot, config);

    const remote = await syncRemote(repoRoot, config);
    if (remote === null) {
      if (!options.ifChanged) info(noRemoteMessage(config, "sync"));
      return;
    }
    const upstream = upstreamRef(remote, config);

    // Commit any pending edits in .apl/ before syncing, so they travel with this push.
    const committed = await commitPlans({ cwd, quiet: true });

    if (options.ifChanged && !committed && (await aheadBehind(storeDir, upstream))?.ahead === 0) {
      return;
    }

    if (await fetchDocsBranch(repoRoot, remote, config)) {
      await rebaseOntoRemote(storeDir, upstream);
    }

    const push = await runGit(
      ["push", SKIP_CODE_HOOKS, remote, `refs/heads/${config.branch}:refs/heads/${config.branch}`],
      repoRoot,
    );
    if (push.exitCode !== 0) {
      throw new AgentPlanError(`push failed: ${push.stderr.trim()}`);
    }

    success(`Synced docs with ${remote}`);
  });
}

/** Why `sync` or `pull` has nothing to talk to. */
export function noRemoteMessage(config: PlanConfig, command: "sync" | "pull"): string {
  return config.remote === null
    ? `Docs are local to this repo, skipping ${command}`
    : `No remote configured, skipping ${command}`;
}

export function registerSync(program: Command): void {
  program
    .command("sync")
    .description("Commit pending changes, rebase onto the remote, and push")
    .option(
      "--if-changed",
      "Do nothing unless there are local changes to publish (for hooks that run often)",
    )
    .action(async (options: { ifChanged?: boolean }) => {
      await syncPlans(options);
    });
}
