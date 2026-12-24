import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError, SyncError } from "../lib/errors";
import { type GitOptions, runGit, SKIP_CODE_HOOKS } from "../lib/git";
import { withStoreLock } from "../lib/lock";
import { info, success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import {
  aheadBehind,
  fetchDocsBranch,
  missingRemoteMessage,
  type RemoteState,
  rebaseOntoRemote,
  remoteState,
  upstreamRef,
} from "../lib/remote";
import { ensureStore } from "../lib/worktree";
import type { PlanConfig } from "../types";
import { commitPlans } from "./commit";

export interface SyncOptions {
  cwd?: string;
  /** Skip the network entirely when there's nothing local to publish. */
  ifChanged?: boolean;
  /** Limits on the fetch and the push. */
  network?: GitOptions;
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

    // Commit pending edits in .apl/ first: they travel with this push, and a
    // clone without a remote still keeps them in its history.
    const committed = await commitPlans({ cwd, quiet: true });

    const state = await remoteState(repoRoot, config);
    if (state.kind === "missing") {
      // Hooks run this after every turn; only fail when something new is stuck.
      if (options.ifChanged && !committed) return;
      throw new AgentPlanError(missingRemoteMessage(state.name));
    }
    if (state.kind !== "ready") {
      if (!options.ifChanged) info(skipMessage(state, "sync"));
      return;
    }
    const remote = state.name;
    const upstream = upstreamRef(remote, config);

    if (options.ifChanged && !committed && (await aheadBehind(storeDir, upstream))?.ahead === 0) {
      return;
    }

    await publishBranch(repoRoot, storeDir, remote, config, {
      network: options.network,
      pushAdvice:
        `If you can't push to '${remote}', keep docs in this repo with 'apl init --local', ` +
        "or sync with a remote you own with 'apl init --remote <name>'.",
    });

    success(`Synced docs with ${remote}`);
  });
}

/** Rebases the committed docs onto the remote's, and pushes them. */
export async function publishBranch(
  repoRoot: string,
  storeDir: string,
  remote: string,
  config: PlanConfig,
  options: { network?: GitOptions; pushAdvice: string; retry?: string },
): Promise<void> {
  if (await fetchDocsBranch(repoRoot, remote, config, options.network)) {
    await rebaseOntoRemote(storeDir, upstreamRef(remote, config), options.retry);
  }

  const push = await runGit(
    ["push", SKIP_CODE_HOOKS, remote, `refs/heads/${config.branch}:refs/heads/${config.branch}`],
    repoRoot,
    options.network,
  );
  if (push.exitCode !== 0) {
    throw new SyncError(`push failed: ${push.stderr.trim()}\n${options.pushAdvice}`, "push failed");
  }
}

/** Why `sync` or `pull` has nothing to talk to. */
export function skipMessage(
  state: Extract<RemoteState, { kind: "local" | "none" }>,
  command: "sync" | "pull",
): string {
  return state.kind === "local"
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
