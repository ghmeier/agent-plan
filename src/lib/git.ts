import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { STORE_LINK_NAME } from "../types";
import { AgentPlanError } from "./errors";

export interface GitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Set on every git process apl spawns. Commits apl makes inside the store
 * run the repo's shared post-commit hook, and the auto-commit hook
 * checks this variable so it doesn't start another `apl commit` from inside one.
 */
export const INTERNAL_ENV_VAR = "APL_INTERNAL";

/**
 * Passed to every commit and push apl makes. The store shares the code
 * repo's hooks, and hooks written for code, such as the pre-commit
 * framework's, fail or do pointless work on the docs branch.
 */
export const SKIP_CODE_HOOKS = "--no-verify";

export interface GitOptions {
  /** Kills git after this long, which then counts as a failed command. */
  timeoutMs?: number;
  /**
   * Makes git fail instead of asking for credentials, a passphrase, or a host
   * key, in the terminal or in a window.
   */
  noPrompts?: boolean;
  /** Lets git use the repo around `cwd` when `cwd` is an `.apl` that isn't the store. */
  anyFolder?: boolean;
  /** Uses this index file instead of the checkout's own. */
  index?: string;
}

/**
 * When the store was deleted and `.apl` made again, git would use the code repo
 * around it, and commit or rebase the user's code. This stops git at `.apl`.
 */
function keptInStore(cwd: string): Record<string, string> {
  if (path.basename(cwd) !== STORE_LINK_NAME) return {};
  return { GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
}

/** Written by macOS in every folder that someone opens. */
export const FINDER_FILE = ".DS_Store";

/** The untracked files in the store that apl commits. */
export const DOCS_PATHSPEC = [".", `:(exclude,glob)**/${FINDER_FILE}`];

/** Runs git in `cwd` and returns its output without throwing on a non-zero exit. */
export async function runGit(
  args: string[],
  cwd: string,
  options: GitOptions = {},
): Promise<GitResult> {
  const { timeoutMs, noPrompts = false, anyFolder = false, index } = options;
  // Its own process group, so that a timeout also ends the ssh or
  // git-remote-https child that git is waiting for. Such a group can't read
  // from the terminal, so it is only for commands that never ask.
  const detached = timeoutMs !== undefined && noPrompts;
  const proc = spawn("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...(anyFolder ? {} : keptInStore(cwd)),
      ...(index ? { GIT_INDEX_FILE: index } : {}),
      ...(noPrompts ? await promptFreeEnvironment(cwd) : {}),
      // apl reads git's messages, which are otherwise in the user's language.
      LC_ALL: "C",
      [INTERNAL_ENV_VAR]: "1",
    },
    detached,
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<number>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve(code ?? 1));
  });
  if (timeoutMs === undefined) return { exitCode: await closed, stdout, stderr };

  const exitCode = await endAfter(proc, closed, timeoutMs, detached);
  if (exitCode === null) {
    return {
      exitCode: 1,
      stdout,
      stderr: `git ${args[0]} took longer than ${Math.round(timeoutMs / 100) / 10}s`,
    };
  }
  return { exitCode, stdout, stderr };
}

const KILL_GRACE_MS = 1_000;
const TERMINATING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Waits for a git command, and ends it after `timeoutMs`, returning null, or
 * when apl itself is told to stop, together with its process group when it has
 * its own. In that case git doesn't get the terminal's signals.
 */
async function endAfter(
  proc: ChildProcess,
  closed: Promise<number>,
  timeoutMs: number,
  hasOwnGroup: boolean,
): Promise<number | null> {
  let wake = () => {};
  let received: NodeJS.Signals | undefined;
  const interrupted = new Promise<null>((resolve) => {
    wake = () => resolve(null);
  });
  const onSignal = (signal: NodeJS.Signals) => {
    received = signal;
    wake();
  };
  const timer = setTimeout(wake, timeoutMs);
  for (const signal of TERMINATING_SIGNALS) process.on(signal, onSignal);

  try {
    const exitCode = await Promise.race([closed, interrupted]);
    if (exitCode !== null) return exitCode;

    // Git removes its lock files on SIGTERM but not on SIGKILL, and a lock file
    // left behind makes later git commands fail.
    end(proc, "SIGTERM", hasOwnGroup);
    const grace = new AbortController();
    await Promise.race([
      closed,
      sleep(KILL_GRACE_MS, undefined, { signal: grace.signal }).catch(() => {}),
    ]);
    grace.abort();
    end(proc, "SIGKILL", hasOwnGroup);
    // A process that left the group could still hold the pipes open.
    proc.stdout?.destroy();
    proc.stderr?.destroy();
    return null;
  } finally {
    clearTimeout(timer);
    for (const signal of TERMINATING_SIGNALS) process.off(signal, onSignal);
    if (received !== undefined) process.kill(process.pid, received);
  }
}

function end(proc: ChildProcess, signal: NodeJS.Signals, hasOwnGroup: boolean): void {
  if (hasOwnGroup && proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // The group is already gone, or the platform has no process groups.
    }
  }
  proc.kill(signal);
}

/** Keeps the ssh command that is configured for the repo at `cwd`, which often selects a key. */
async function promptFreeEnvironment(cwd: string): Promise<Record<string, string>> {
  const { GIT_SSH_COMMAND, GIT_SSH } = process.env;
  const configured = (await runGit(["config", "core.sshCommand"], cwd)).stdout.trim();
  const program = GIT_SSH ? `'${GIT_SSH.replaceAll("'", "'\\''")}'` : "ssh";
  return {
    GIT_TERMINAL_PROMPT: "0",
    // A GIT_ASKPASS from the environment usually supplies a token, as on CI. Empty
    // turns off core.askPass and SSH_ASKPASS, which usually open a window.
    GIT_ASKPASS: process.env.GIT_ASKPASS ?? "",
    // Git Credential Manager opens a window unless told not to.
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: `${GIT_SSH_COMMAND || configured || program} -o BatchMode=yes`,
  };
}

const NO_IDENTITY =
  /Please tell me who you are|empty ident name|unable to auto-detect email address|no (?:name|email) was given/;

function assertIdentityKnown(stderr: string): void {
  if (!NO_IDENTITY.test(stderr)) return;
  throw new AgentPlanError(
    "Git doesn't know who you are, so apl can't commit docs. Set both of these, then run the command again: " +
      "git config --global user.name 'Your Name' and git config --global user.email you@example.com",
  );
}

/** Throws when git has no name or email to commit with in `repoRoot`. */
export async function assertCanCommit(repoRoot: string): Promise<void> {
  assertIdentityKnown((await runGit(["var", "GIT_COMMITTER_IDENT"], repoRoot)).stderr);
  assertIdentityKnown((await runGit(["var", "GIT_AUTHOR_IDENT"], repoRoot)).stderr);
}

/** Runs git in `cwd` and returns trimmed stdout. Throws on a non-zero exit. */
export async function execGit(
  args: string[],
  cwd: string,
  options: GitOptions = {},
): Promise<string> {
  const { exitCode, stdout, stderr } = await runGit(args, cwd, options);
  if (exitCode !== 0) {
    assertIdentityKnown(stderr);
    throw new Error(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
  }
  return stdout.trim();
}

export async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const { exitCode } = await runGit(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    repoRoot,
  );
  return exitCode === 0;
}

/** Subject of the docs branch's first commit, which tells it from a code branch of the same name. */
export const DOCS_ROOT_SUBJECT = "Initialize docs";

/** Creates an empty orphan branch using plumbing commands, without touching the working tree. */
export async function createOrphanBranch(repoRoot: string, branch: string): Promise<void> {
  const tree = await execGit(["hash-object", "-t", "tree", "/dev/null"], repoRoot);
  const commit = await execGit(["commit-tree", tree, "-m", DOCS_ROOT_SUBJECT], repoRoot);
  await execGit(["update-ref", `refs/heads/${branch}`, commit], repoRoot);
}

/** Absolute path of a file inside the git directory, as resolved by `git rev-parse --git-path`. */
export async function gitPath(repoRoot: string, name: string): Promise<string> {
  return execGit(["rev-parse", "--path-format=absolute", "--git-path", name], repoRoot);
}
