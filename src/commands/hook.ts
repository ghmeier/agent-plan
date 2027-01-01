import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { text as readStream } from "node:stream/consumers";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { readDocTypes } from "../lib/doc-types";
import { AgentPlanError, SyncError } from "../lib/errors";
import { parseFrontmatter } from "../lib/frontmatter";
import { readTextIfExists } from "../lib/fs";
import { branchExists } from "../lib/git";
import { currentBranch, currentLinkOfBranch, readRecordedLinks } from "../lib/links";
import { findRepoRoot, getGitCommonDir } from "../lib/paths";
import { SESSION_FETCH, UNATTENDED_FETCH } from "../lib/remote";
import { clearReportedFailures, markReported } from "../lib/reported-failures";
import { findCloneToSetUp, setUpFromOrigin } from "../lib/self-setup";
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

/** Receives the lines that a hook adds to the session's context. */
type Print = (line: string) => void;

function reasonOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).trim().replace(/\s*\n\s*/g, " ");
}

/**
 * Sets up a new clone, so that nobody has to run `apl init` in a repo that
 * already keeps docs. Says so, or why it failed.
 */
async function setUpNewClone(
  repoRoot: string,
  print: Print,
): Promise<"done" | "not needed" | "failed"> {
  try {
    if (!(await setUpFromOrigin(repoRoot))) return "not needed";
    print("apl set itself up from origin's docs branch.");
    return "done";
  } catch (err) {
    print(`apl could not set itself up from origin's docs branch: ${reasonOf(err)}`);
    return "failed";
  }
}

const SKIP_PULL_MS = 10 * 60 * 1000;

/** Pulls, unless origin ran into the time limit a short while ago. */
async function pullAtSessionStart(): Promise<void> {
  const marker = join(await getGitCommonDir(await findRepoRoot()), "agent-plan", "pull-timed-out");
  const timedOutAt = await stat(marker).then(
    ({ mtimeMs }) => mtimeMs,
    () => 0,
  );
  if (Date.now() - timedOutAt < SKIP_PULL_MS) return;
  try {
    await pullDocs({ quiet: true, fetch: SESSION_FETCH });
  } catch (err) {
    if (err instanceof SyncError && err.message.includes("took longer than")) {
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, "");
    }
    throw err;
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
async function printDocsContext(print: Print): Promise<void> {
  try {
    await pullAtSessionStart();
  } catch (err) {
    const message = err instanceof AgentPlanError ? err.message : String(err);
    print(`apl could not pull teammates' doc changes: ${message}`);
  }

  print(
    "This repo keeps plans, research, and handoffs in .apl/. Load the agent-plan:apl skill before reading or writing them.",
  );

  const repoRoot = await findRepoRoot();
  const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
  const handoff = (await readDocTypes(storeDir)).find((t) => t.name === "handoff");
  if (!handoff) return;

  const open = await findDocs(storeDir, { type: handoff.name, status: handoff.defaultStatus });
  if (open.length === 0) return;

  print("Open handoffs in .apl/ (read one with `apl show <path>`):");
  for (const doc of open) {
    print(`- ${doc.file}${doc.meta.title ? `: ${doc.meta.title}` : ""}`);
  }
}

/**
 * Lists the docs linked to the branch this checkout is on, so a session that
 * starts on a work branch is pointed at its plan. Only reads: it records no
 * link.
 */
async function printLinkedDocs(print: Print): Promise<void> {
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

  print("Docs linked to this branch (read them with `apl show --branch`):");
  for (const line of lines) print(line);
}

/**
 * Publishes doc edits made during the turn. The Claude Code plugin runs this
 * hook with `asyncRewake`, which drops a background hook's output unless it
 * exits with code 2, so every failure exits 2 to reach the agent, which then
 * tells the user about a conflict instead of leaving it unnoticed. Codex has
 * no equivalent for background hooks, so there a conflict surfaces at the
 * next session start, when the pull fails.
 */
async function publishDocs(sessionId: string | null): Promise<void> {
  const repoRoot = await findRepoRoot();
  try {
    await syncPlans({ ifChanged: true, network: UNATTENDED_FETCH });
    await clearReportedFailures(repoRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fingerprint = err instanceof SyncError ? err.fingerprint : message;
    if (sessionId && (await markReported(repoRoot, sessionId, fingerprint)) === "already-reported")
      return;
    throw new AgentPlanError(`apl could not publish doc edits: ${message}`, 2);
  }
}

/** More clones than this look like a folder of all someone's projects, not the work of one session. */
const MAX_CLONES = 10;

/**
 * The clones a session works in: the one it runs in or, as in a cloud session
 * with several repos, those directly inside the folder it runs in. None when
 * the folder is gone, as after an agent removed the worktree it ran in.
 */
async function sessionClones(): Promise<{ clones: string[]; inFolder: boolean }> {
  try {
    const cwd = process.cwd();
    const isInRepo = await findRepoRoot().then(
      () => true,
      () => false,
    );
    if (isInRepo) return { clones: [cwd], inFolder: false };

    const clones: string[] = [];
    for (const entry of await readdir(cwd, { withFileTypes: true })) {
      const directory = join(cwd, entry.name);
      const hasGit = () => stat(join(directory, ".git")).then(Boolean, () => false);
      if (entry.isDirectory() && (await hasGit())) clones.push(directory);
    }
    return { clones: clones.length > MAX_CLONES ? [] : clones.sort(), inFolder: true };
  } catch {
    return { clones: [], inFolder: false };
  }
}

/** The clones without those that share their docs with one before them, as worktrees of one repo do. */
async function withoutSharedDocs(clones: string[]): Promise<Set<string>> {
  const byGitDir = new Map<string, string>();
  for (const clone of clones) {
    const gitDir = await getGitCommonDir(clone).catch(() => clone);
    if (!byGitDir.has(gitDir)) byGitDir.set(gitDir, clone);
  }
  return new Set(byGitDir.values());
}

/**
 * Prints each clone's context. A failure in one is part of it, because an
 * agent drops the output of a hook that fails, and with it the other clones'.
 */
async function sessionStart(output: Print = console.log): Promise<void> {
  const { clones, inFolder } = await sessionClones();
  const distinct = await withoutSharedDocs(clones);
  // All at once, so that several origins that don't answer cost one time limit.
  const toSetUp = new Map(
    await Promise.all(
      [...distinct].map(async (clone) => [clone, await findCloneToSetUp(clone)] as const),
    ),
  );

  for (const clone of clones) {
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    try {
      process.chdir(clone);
      if (distinct.has(clone)) await startIn(toSetUp.get(clone) ?? null, print);
      else if (await docsEnabledHere()) await printLinkedDocs(print);
    } catch (err) {
      print(`apl could not read this repo's docs: ${reasonOf(err)}`);
    }
    if (lines.length === 0) continue;
    if (inFolder) output(`In ${basename(clone)}/:`);
    output(lines.join("\n"));
  }
}

/** Runs the session-start hook in the current directory. */
async function startIn(cloneToSetUp: string | null, print: Print): Promise<void> {
  const setUp = cloneToSetUp === null ? "not needed" : await setUpNewClone(cloneToSetUp, print);
  if (setUp === "failed" || !(await docsEnabledHere())) return;
  await printDocsContext(print);
  await printLinkedDocs(print);
}

async function readSessionId(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  try {
    const { session_id } = JSON.parse(await readStream(process.stdin)) as { session_id?: unknown };
    return typeof session_id === "string" ? session_id : null;
  } catch {
    return null;
  }
}

/** Publishes each clone's docs. A failure in one doesn't keep the others from being published. */
async function publishSession(sessionId: string | null): Promise<void> {
  const { clones, inFolder } = await sessionClones();
  const failures: string[] = [];
  for (const clone of await withoutSharedDocs(clones)) {
    try {
      process.chdir(clone);
      if (await docsEnabledHere()) await publishDocs(sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(inFolder ? `${basename(clone)}: ${message}` : message);
    }
  }
  if (failures.length > 0) throw new AgentPlanError(failures.join("\n"), 2);
}

async function antigravity(): Promise<void> {
  const event = JSON.parse(await readStream(process.stdin));
  const steps: { userMessage: string }[] = [];
  if (
    event.cwd &&
    (!event.rootConversationId || event.rootConversationId === event.conversationId)
  ) {
    process.chdir(event.cwd);
    if (event.hookEventName === "SessionStart") {
      await sessionStart((line) =>
        steps.push({ userMessage: line.replaceAll("agent-plan:apl", "apl") }),
      );
    } else if (event.hookEventName === "Stop") {
      try {
        await publishSession(event.conversationId ?? null);
      } catch (err) {
        if (event.continuationActive) throw err;
        console.log(JSON.stringify({ decision: "continue", reason: reasonOf(err) }));
        return;
      }
    }
  }
  console.log(JSON.stringify(steps.length ? { injectSteps: steps } : {}));
}

const HOOKS = new Map<string, () => Promise<void>>([
  ["antigravity", antigravity],
  ["session-start", sessionStart],
  ["stop", async () => publishSession(await readSessionId())],
]);

export function registerHook(program: Command): void {
  program
    .command("hook <event>", { hidden: true })
    .description("Run the agent plugin's hook for an event (session-start or stop)")
    .action(async (event: string) => {
      const hook = HOOKS.get(event);
      if (!hook) {
        throw new AgentPlanError(`Unknown hook event "${event}". Use session-start or stop.`);
      }
      await hook();
    });
}
