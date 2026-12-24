import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { text as readStream } from "node:stream/consumers";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { readDocTypes } from "../lib/doc-types";
import { AgentPlanError, SyncError } from "../lib/errors";
import { parseFrontmatter } from "../lib/frontmatter";
import { readTextIfExists } from "../lib/fs";
import { branchExists } from "../lib/git";
import { currentBranch, currentLinkOfBranch, readRecordedLinks } from "../lib/links";
import { StoreBusyError, withStoreLock } from "../lib/lock";
import { findRepoRoot, getGitCommonDir, getStoreDir } from "../lib/paths";
import { isRemembered, remember } from "../lib/remembered-remotes";
import { didNotAnswer, remoteState, sessionNetwork, UNATTENDED_FETCH } from "../lib/remote";
import { clearReportedFailures, markReported } from "../lib/reported-failures";
import { findCloneToSetUp, setUpFromOrigin } from "../lib/self-setup";
import { ensureStore, storeBranch } from "../lib/worktree";
import { findDocs } from "./ls";
import { pullDocs } from "./pull";
import { syncPlans } from "./sync";

/**
 * The plugin enables these hooks in every repo, so they act only where the
 * docs branch exists locally. At session start `setUpFromOrigin` runs first and
 * creates it when origin has one.
 */
async function docsEnabledIn(directory: string): Promise<boolean> {
  try {
    const repoRoot = await findRepoRoot(directory);
    return await branchExists(repoRoot, (await readConfig(repoRoot)).branch);
  } catch {
    return false;
  }
}

/** A session start waits this long for another apl command, and then goes without the lock's work. */
const SESSION_LOCK_WAIT_MS = 1_000;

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
    if (!(await setUpFromOrigin(repoRoot, SESSION_LOCK_WAIT_MS))) return "not needed";
    print("apl set itself up from origin's docs branch.");
    return "done";
  } catch (err) {
    // Whoever holds the lock is setting it up.
    if (err instanceof StoreBusyError) return "not needed";
    print(`apl could not set itself up from origin's docs branch: ${reasonOf(err)}`);
    return "failed";
  }
}

/** Records a fetch or push that the remote never answered, so that session starts stop waiting for it. */
async function rememberIfUnanswered(repoRoot: string, err: unknown): Promise<void> {
  if (!(err instanceof SyncError) || !didNotAnswer(err.message)) return;
  if (err.fingerprint !== "fetch failed" && err.fingerprint !== "push failed") return;
  const { remote } = await readConfig(repoRoot);
  if (remote) await remember(repoRoot, remote, "remote-not-answering");
}

/**
 * Pulls, unless the remote didn't answer a short while ago, since each session
 * would otherwise wait for the time limit again, or another apl command is busy
 * with the store.
 */
async function pullAtSessionStart(repoRoot: string): Promise<void> {
  const state = await remoteState(repoRoot, await readConfig(repoRoot));
  const remote = state.kind === "ready" ? state.name : null;
  if (remote && (await isRemembered(repoRoot, remote, "remote-not-answering"))) return;
  try {
    await pullDocs({
      cwd: repoRoot,
      quiet: true,
      fetch: sessionNetwork(),
      lockWaitMs: SESSION_LOCK_WAIT_MS,
    });
  } catch (err) {
    if (err instanceof StoreBusyError) return;
    await rememberIfUnanswered(repoRoot, err);
    throw err;
  }
}

/**
 * The store, for reading what is there. Null when there is none yet and another
 * apl command is busy, perhaps checking it out.
 */
async function storeToRead(repoRoot: string): Promise<string | null> {
  const config = await readConfig(repoRoot);
  const ensure = () => ensureStore(repoRoot, config);
  if ((await storeBranch(repoRoot, await getStoreDir(repoRoot))) !== null) return ensure();
  return withStoreLock(repoRoot, ensure, SESSION_LOCK_WAIT_MS).catch((err) => {
    if (err instanceof StoreBusyError) return null;
    throw err;
  });
}

/**
 * Prints a pointer to the plugin's skill and the open handoffs, which Claude
 * Code and Codex add to the session's context. Without the pointer, agents that
 * see `.apl/` mentioned elsewhere learn the CLI from `--help` and miss the
 * skill's conventions.
 */
async function printDocsContext(repoRoot: string, print: Print): Promise<void> {
  print(
    "This repo keeps plans, research, and handoffs in .apl/. Load the agent-plan:apl skill before reading or writing them.",
  );

  const storeDir = await storeToRead(repoRoot);
  if (storeDir === null) return;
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
async function printLinkedDocs(repoRoot: string, print: Print): Promise<void> {
  const branch = await currentBranch(repoRoot);
  if (!branch) return;

  const storeDir = await storeToRead(repoRoot);
  if (storeDir === null) return;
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
    await rememberIfUnanswered(repoRoot, err);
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

/** Prints each clone's context, in the order of the clones. */
async function sessionStart(): Promise<void> {
  const { clones, inFolder } = await sessionClones();
  const distinct = await withoutSharedDocs(clones);
  const output = new Map<string, string[]>();
  // A failure in one clone is part of its context, because an agent drops the
  // output of a hook that fails, and with it the other clones'.
  const start = async (clone: string) => {
    const lines: string[] = [];
    output.set(clone, lines);
    const print = (line: string) => lines.push(line);
    try {
      if (distinct.has(clone)) await startIn(clone, print);
      else if (await docsEnabledIn(clone)) await printLinkedDocs(await findRepoRoot(clone), print);
    } catch (err) {
      print(`apl could not read this repo's docs: ${reasonOf(err)}`);
    }
  };
  // All at once, so that several origins that don't answer cost one time limit.
  await Promise.all([...distinct].map(start));
  // These read the store that one of those above may just have set up.
  for (const clone of clones.filter((clone) => !distinct.has(clone))) await start(clone);

  for (const clone of clones) {
    const lines = output.get(clone) ?? [];
    if (lines.length === 0) continue;
    if (inFolder) console.log(`In ${basename(clone)}/:`);
    console.log(lines.join("\n"));
  }
}

/** Runs the session-start hook for the clone at `directory`. */
async function startIn(directory: string, print: Print): Promise<void> {
  const cloneToSetUp = await findCloneToSetUp(directory);
  const setUp = cloneToSetUp === null ? "not needed" : await setUpNewClone(cloneToSetUp, print);
  if (setUp === "failed" || !(await docsEnabledIn(directory))) return;

  const repoRoot = await findRepoRoot(directory);
  // A clone that was just set up has what origin has. A failed pull is
  // reported in the output, so the session still starts with the list.
  if (setUp !== "done") {
    await pullAtSessionStart(repoRoot).catch((err) => {
      const message = err instanceof AgentPlanError ? err.message : String(err);
      print(`apl could not pull teammates' doc changes: ${message}`);
    });
  }
  await printDocsContext(repoRoot, print);
  await printLinkedDocs(repoRoot, print);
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
async function stop(): Promise<void> {
  const sessionId = await readSessionId();
  const { clones, inFolder } = await sessionClones();
  const failures: string[] = [];
  for (const clone of await withoutSharedDocs(clones)) {
    try {
      process.chdir(clone);
      if (await docsEnabledIn(clone)) await publishDocs(sessionId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push(inFolder ? `${basename(clone)}: ${message}` : message);
    }
  }
  if (failures.length > 0) throw new AgentPlanError(failures.join("\n"), 2);
}

const HOOKS = new Map([
  ["session-start", sessionStart],
  ["stop", stop],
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
