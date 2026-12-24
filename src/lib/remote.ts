import { isatty } from "node:tty";
import { DEFAULT_CONFIG, type PlanConfig } from "../types";
import { AgentPlanError, SyncError } from "./errors";
import { DOCS_ROOT_SUBJECT, execGit, FINDER_FILE, type GitOptions, runGit } from "./git";

export function upstreamRef(remote: string, config: PlanConfig): string {
  return `${remote}/${config.branch}`;
}

export async function remoteExists(repoRoot: string, remote: string): Promise<boolean> {
  return (await runGit(["remote", "get-url", remote], repoRoot)).exitCode === 0;
}

/**
 * Where docs sync. `local`: the clone keeps docs to itself. `none`: the
 * default remote doesn't exist yet, as in a repo that was never pushed.
 * `missing`: a remote someone chose with `apl init --remote` is gone, which
 * is a mistake to report rather than skip, since they expect a backup.
 */
export type RemoteState =
  | { kind: "local" }
  | { kind: "none" }
  | { kind: "missing"; name: string }
  | { kind: "ready"; name: string };

export async function remoteState(repoRoot: string, config: PlanConfig): Promise<RemoteState> {
  if (config.remote === null) return { kind: "local" };
  if (await remoteExists(repoRoot, config.remote)) return { kind: "ready", name: config.remote };
  if (config.remote === DEFAULT_CONFIG.remote) return { kind: "none" };
  return { kind: "missing", name: config.remote };
}

export function missingRemoteMessage(name: string): string {
  return (
    `Remote '${name}' does not exist, so docs can't sync with it. Add it back with ` +
    `'git remote add ${name} <url>', or choose again with 'apl init --remote <name>' or 'apl init --local'.`
  );
}

const FETCH_TIMEOUT_MS = Number(process.env.APL_FETCH_TIMEOUT_MS) || 45_000;

/** For a fetch or push that holds the store lock while nobody can answer git's questions. */
export const UNATTENDED_FETCH: GitOptions = { timeoutMs: FETCH_TIMEOUT_MS, noPrompts: true };

const SESSION_BUDGET_MS = Math.min(5_000, FETCH_TIMEOUT_MS);

let sessionDeadline: number | undefined;

/**
 * For the network at session start, which the session waits for. Every call
 * gets what is left of one limit, which starts with the first call.
 */
export function sessionNetwork(): GitOptions {
  sessionDeadline ??= Date.now() + SESSION_BUDGET_MS;
  return { timeoutMs: Math.max(1, sessionDeadline - Date.now()), noPrompts: true };
}

const NO_ANSWER =
  /took longer than|Could not resolve (?:host|hostname|proxy)|Failed to connect|Couldn't connect|unable to connect to |unable to look up |(?:Connection|Operation|Resolving) timed out|Connection (?:refused|reset)|Network is unreachable|No route to host|Empty reply from server|kex_exchange_identification/;

/** Whether git failed because the remote never answered, rather than because it said no. */
export function didNotAnswer(failure: string): boolean {
  return NO_ANSWER.test(failure);
}

/** Removes the user name and password or token from any URL in `text`. */
export function withoutCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]+@/gi, "$1");
}

/** Throws when `name` isn't a remote of the repo. `command` is what to run once it is. */
export async function assertRemoteExists(
  repoRoot: string,
  name: string,
  command: string,
): Promise<void> {
  if (await remoteExists(repoRoot, name)) return;
  const shown = withoutCredentials(name);
  throw new AgentPlanError(
    `Remote '${shown}' does not exist. Add it with 'git remote add ${shown} <url>', ` +
      `then run '${withoutCredentials(command)}' again.`,
  );
}

/** For a fetch by a command that a person may have typed. APL_FETCH_TIMEOUT_MS overrides the limit. */
export const COMMAND_FETCH: GitOptions = {
  timeoutMs: FETCH_TIMEOUT_MS,
  noPrompts: !isatty(0),
};

/**
 * Fetches the docs branch. Returns false when the remote doesn't have it yet.
 * Runs from the checkout rather than the store so that relative remote URLs
 * (like ../remote.git) resolve against the checkout, as they do for git itself.
 * The refspec is spelled out because a clone made with --single-branch or
 * --depth has none for the docs branch, and would leave `<remote>/<branch>` unset.
 */
export async function fetchDocsBranch(
  repoRoot: string,
  remote: string,
  config: PlanConfig,
  options: GitOptions = {},
): Promise<boolean> {
  const fetch = await runGit(["fetch", remote, docsRefspec(remote, config)], repoRoot, options);
  if (fetch.exitCode === 0) return true;
  if (fetch.stderr.includes("couldn't find remote ref")) return false;
  throw new SyncError(`fetch failed: ${fetch.stderr.trim()}`, "fetch failed");
}

function docsRefspec(remote: string, config: PlanConfig): string {
  return `+refs/heads/${config.branch}:refs/remotes/${upstreamRef(remote, config)}`;
}

/**
 * Whether the fetched docs branch grew from one apl made, rather than being
 * code under the same name. A clone made with --depth can have the branch
 * without its first commit, so there the rest of its history is fetched
 * before answering no.
 */
export async function isDocsHistory(
  repoRoot: string,
  remote: string,
  config: PlanConfig,
  options: GitOptions = {},
): Promise<boolean> {
  const upstream = upstreamRef(remote, config);
  if (await startsWithDocsRoot(repoRoot, upstream)) return true;
  if ((await execGit(["rev-parse", "--is-shallow-repository"], repoRoot)) !== "true") return false;

  const deepen = await runGit(
    ["fetch", `--depth=${WHOLE_HISTORY_DEPTH}`, remote, docsRefspec(remote, config)],
    repoRoot,
    options,
  );
  if (deepen.exitCode !== 0) throw new AgentPlanError(`fetch failed: ${deepen.stderr.trim()}`);
  return startsWithDocsRoot(repoRoot, upstream);
}

/**
 * More commits than any docs branch has. Not --unshallow, nor the 2147483647 it
 * stands for: git then fetches the full history of the code as well.
 */
const WHOLE_HISTORY_DEPTH = 1_000_000;

async function startsWithDocsRoot(repoRoot: string, ref: string): Promise<boolean> {
  const roots = await execGit(["log", "--max-parents=0", "--format=%s", ref], repoRoot);
  return roots.split("\n").includes(DOCS_ROOT_SUBJECT);
}

/** Creates the local docs branch from the remote's. Returns false when the remote has none. */
export async function createBranchFromRemote(
  repoRoot: string,
  remote: string,
  config: PlanConfig,
): Promise<boolean> {
  if (!(await fetchDocsBranch(repoRoot, remote, config))) return false;
  await execGit(["branch", config.branch, upstreamRef(remote, config)], repoRoot);
  return true;
}

/**
 * Rebases local doc commits onto the remote branch. Callers commit pending
 * edits first, since rebasing needs a clean store. On a conflict the rebase
 * is aborted, so the store is never left mid-rebase, and the error names the
 * conflicting files and the steps to resolve them by hand.
 */
export async function rebaseOntoRemote(
  storeDir: string,
  upstream: string,
  retry = "apl sync",
): Promise<void> {
  // Git won't overwrite an untracked file, and a teammate may have published
  // one of these. The Finder writes it again.
  await runGit(["clean", "-fxq", "--", `:(glob)**/${FINDER_FILE}`], storeDir);

  const rebase = await runGit(["rebase", upstream], storeDir);
  if (rebase.exitCode === 0) return;

  const conflicted = await runGit(["diff", "--name-only", "--diff-filter=U"], storeDir);
  const conflictingBlobs = await runGit(["ls-files", "--unmerged"], storeDir);
  await runGit(["rebase", "--abort"], storeDir);

  const files = conflicted.stdout.trim().split("\n").filter(Boolean);
  if (files.length === 0) {
    throw new Error(`git rebase ${upstream} failed: ${rebase.stderr.trim()}`);
  }

  throw new SyncError(
    `Your doc changes conflict with ${upstream} in: ${files.join(", ")}. ` +
      "Nothing was pushed and your local commits are unchanged. To resolve: " +
      `run 'git -C ${storeDir} rebase ${upstream}', fix the conflicts, ` +
      `'git -C ${storeDir} add' the files, 'git -C ${storeDir} rebase --continue', ` +
      `then '${retry}' again.`,
    conflictingBlobs.stdout,
  );
}

/**
 * Commits on each side of the last-fetched remote branch, or null when it
 * has never been fetched. Uses no network, so it reflects the last fetch.
 */
export async function aheadBehind(
  storeDir: string,
  upstream: string,
): Promise<{ ahead: number; behind: number } | null> {
  const counts = await runGit(
    ["rev-list", "--left-right", "--count", `HEAD...refs/remotes/${upstream}`],
    storeDir,
  );
  if (counts.exitCode !== 0) return null;
  const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map(Number);
  return { ahead, behind };
}
