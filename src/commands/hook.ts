import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { readDocTypes } from "../lib/doc-types";
import { AgentPlanError } from "../lib/errors";
import { parseFrontmatter } from "../lib/frontmatter";
import { readTextIfExists } from "../lib/fs";
import { branchExists, type GitOptions } from "../lib/git";
import { currentBranch, currentLinkOfBranch, readRecordedLinks } from "../lib/links";
import { findRepoRoot } from "../lib/paths";
import { FIRST_FETCH, setUpFromOrigin } from "../lib/self-setup";
import { ensureStore } from "../lib/worktree";
import { findDocs } from "./ls";
import { pullDocs } from "./pull";
import { syncPlans } from "./sync";

/**
 * The plugin enables these hooks in every repo, so they act only where the
 * docs branch exists locally. At session start `setUpFromOrigin` runs first and
 * creates it when origin has one.
 */
async function docsEnabledHere(): Promise<boolean> {
  try {
    const repoRoot = await findRepoRoot();
    return await branchExists(repoRoot, (await readConfig(repoRoot)).branch);
  } catch {
    return false;
  }
}

/**
 * Sets up a new clone, so that nobody has to run `apl init` in a repo that
 * already keeps docs. The note says so, or why it failed.
 */
async function setUpNewClone(): Promise<{
  result: "done" | "not needed" | "failed";
  note?: string;
}> {
  try {
    if (!(await setUpFromOrigin())) return { result: "not needed" };
    return { result: "done", note: "apl set itself up from origin's docs branch." };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      result: "failed",
      note: `apl could not set itself up from origin's docs branch: ${message.trim().replace(/\s*\n\s*/g, " ")}`,
    };
  }
}

/**
 * Brings in teammates' docs and prints a pointer to the plugin's skill and
 * the open handoffs, which Claude Code and Codex add to the session's context. Without
 * the pointer, agents that see `.apl/` mentioned elsewhere learn the CLI from
 * `--help` and miss the skill's conventions. A failed pull is reported in
 * that output rather than failing the hook, so the session still starts with
 * the list.
 */
async function sessionStart(options: { fetch?: GitOptions }): Promise<void> {
  try {
    await pullDocs({ quiet: true, fetch: options.fetch });
  } catch (err) {
    const message = err instanceof AgentPlanError ? err.message : String(err);
    console.log(`apl could not pull teammates' doc changes: ${message}`);
  }

  console.log(
    "This repo keeps plans, research, and handoffs in .apl/. Load the agent-plan:apl skill before reading or writing them.",
  );

  const repoRoot = await findRepoRoot();
  const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
  const handoff = (await readDocTypes(storeDir)).find((t) => t.name === "handoff");
  if (!handoff) return;

  const open = await findDocs(storeDir, { type: handoff.name, status: handoff.defaultStatus });
  if (open.length === 0) return;

  console.log("Open handoffs in .apl/ (read one with `apl show <path>`):");
  for (const doc of open) {
    console.log(`- ${doc.file}${doc.meta.title ? `: ${doc.meta.title}` : ""}`);
  }
}

/**
 * Lists the docs linked to the branch this checkout is on, so a session that
 * starts on a work branch is pointed at its plan. Only reads: it records no
 * link.
 */
async function printLinkedDocs(): Promise<void> {
  const repoRoot = await findRepoRoot();
  const branch = await currentBranch(repoRoot);
  if (!branch) return;

  const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
  const link = currentLinkOfBranch(await readRecordedLinks(storeDir), branch);

  const lines: string[] = [];
  for (const doc of link?.docs ?? []) {
    const content = await readTextIfExists(join(storeDir, doc));
    // A doc can be deleted after it was linked.
    if (content === null) continue;
    const { title } = parseFrontmatter(content).meta;
    lines.push(`- ${doc}${title ? `: ${title}` : ""}`);
  }
  if (lines.length === 0) return;

  console.log("Docs linked to this branch (read them with `apl show --branch`):");
  for (const line of lines) console.log(line);
}

/**
 * Publishes doc edits made during the turn. The Claude Code plugin runs this
 * hook with `asyncRewake`, which drops a background hook's output unless it
 * exits with code 2, so every failure exits 2 to reach the agent, which then
 * tells the user about a conflict instead of leaving it unnoticed. Codex has
 * no equivalent for background hooks, so there a conflict surfaces at the
 * next session start, when the pull fails.
 */
async function stop(): Promise<void> {
  try {
    await syncPlans({ ifChanged: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AgentPlanError(`apl could not publish doc edits: ${message}`, 2);
  }
}

const HOOK_EVENTS = ["session-start", "stop"];

/** More clones than this look like a folder of all someone's projects, not the work of one session. */
const MAX_CLONES = 10;

/**
 * The clones a session works in: the one it runs in or, as in a cloud session
 * with several repos, those directly inside the folder it runs in.
 */
async function sessionClones(): Promise<string[]> {
  const cwd = process.cwd();
  const isInRepo = await findRepoRoot().then(
    () => true,
    () => false,
  );
  if (isInRepo) return [cwd];

  const clones: string[] = [];
  for (const entry of await readdir(cwd, { withFileTypes: true })) {
    const directory = join(cwd, entry.name);
    const hasGit = () => stat(join(directory, ".git")).then(Boolean, () => false);
    if (entry.isDirectory() && (await hasGit())) clones.push(directory);
  }
  return clones.length > MAX_CLONES ? [] : clones.sort();
}

/** Runs the hook in the current directory. `heading` goes above its output, if it has any. */
async function runHook(event: string, heading?: string): Promise<void> {
  if (event === "stop") {
    if (await docsEnabledHere()) await stop();
    return;
  }
  const { result, note } = await setUpNewClone();
  const enabled = result !== "failed" && (await docsEnabledHere());
  if (heading && (note || enabled)) console.log(heading);
  if (note) console.log(note);
  if (!enabled) return;
  await sessionStart({ fetch: result === "done" ? FIRST_FETCH : undefined });
  await printLinkedDocs();
}

/** Runs the hook in each clone, so that a failure in one doesn't keep it from the others. */
async function runHookInClones(event: string, clones: string[]): Promise<void> {
  const failures: string[] = [];
  for (const clone of clones) {
    process.chdir(clone);
    try {
      await runHook(event, `In ${basename(clone)}/:`);
    } catch (err) {
      failures.push(`${basename(clone)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0) throw new AgentPlanError(failures.join("\n"), 2);
}

export function registerHook(program: Command): void {
  program
    .command("hook <event>", { hidden: true })
    .description("Run the agent plugin's hook for an event (session-start or stop)")
    .action(async (event: string) => {
      if (!HOOK_EVENTS.includes(event)) {
        throw new AgentPlanError(`Unknown hook event "${event}". Use session-start or stop.`);
      }
      const clones = await sessionClones();
      if (clones[0] === process.cwd()) return runHook(event);
      await runHookInClones(event, clones);
    });
}
