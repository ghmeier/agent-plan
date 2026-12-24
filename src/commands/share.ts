import type { Command } from "commander";
import { readConfig, writeConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { execGit, runGit } from "../lib/git";
import { withStoreLock } from "../lib/lock";
import { info, success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import {
  aheadBehind,
  assertRemoteExists,
  fetchDocsBranch,
  isDocsHistory,
  upstreamRef,
  withoutCredentials,
} from "../lib/remote";
import { ensureStore } from "../lib/worktree";
import { commitPlans } from "./commit";
import { publishBranch } from "./sync";

/**
 * Starts syncing this clone's docs with `remote`. The choice is saved only
 * once the docs are there, so that a failure leaves the clone as it was.
 */
export async function shareDocs(remote: string): Promise<void> {
  const repoRoot = await findRepoRoot();
  await withStoreLock(repoRoot, async () => {
    const config = await readConfig(repoRoot);
    const storeDir = await ensureStore(repoRoot, config);
    await assertRemoteExists(repoRoot, remote, "apl share");
    const shared = { branch: config.branch, remote };
    const hasSynced = async () =>
      (await aheadBehind(storeDir, upstreamRef(remote, shared))) !== null;
    if (config.remote === remote && (await hasSynced())) {
      info(`Docs are already shared with ${remote}`);
      return;
    }

    await commitPlans({ quiet: true });
    const before = await execGit(["rev-parse", "HEAD"], storeDir);
    const files = await execGit(["ls-tree", "-r", "-z", "--name-only", "HEAD"], storeDir);
    try {
      // Docs rebased onto a branch of code would be pushed to it.
      if (
        (await fetchDocsBranch(repoRoot, remote, shared)) &&
        !(await isDocsHistory(repoRoot, remote, shared))
      ) {
        throw new AgentPlanError(`Branch '${shared.branch}' on '${remote}' wasn't created by apl.`);
      }
      await publishBranch(repoRoot, storeDir, remote, shared, {
        pushAdvice: `Share with a remote you can push to with 'apl share --remote <name>'.`,
        retry: remote === "origin" ? "apl share" : `apl share --remote ${remote}`,
      });
    } catch (err) {
      // Takes a teammate's docs out again when they arrived but the push failed.
      await runGit(["reset", "-q", "--keep", before], storeDir);
      const message = err instanceof Error ? err.message : String(err);
      throw new AgentPlanError(`Docs were not shared. ${withoutCredentials(message)}`);
    }
    await writeConfig(repoRoot, shared);

    const paths = files.split("\0").filter(Boolean);
    if (paths.length === 0) {
      success(`Sharing docs with ${remote}, on branch '${shared.branch}'. There are none yet.`);
      return;
    }
    success(`Shared these docs with ${remote}, on branch '${shared.branch}':`);
    for (const file of paths) console.log(`  ${file}`);
  });
}

export function registerShare(program: Command): void {
  program
    .command("share")
    .description("Start syncing this repository's docs with a remote, and sync now")
    .option("--remote <name>", "Git remote to share them with", "origin")
    .addHelpText(
      "after",
      "\nEveryone who can read the remote can then read the docs. Until you share them,\n" +
        "the docs of a repository that had none stay in this clone, with no backup.",
    )
    .action(async (options: { remote: string }) => {
      await shareDocs(options.remote);
    });
}
