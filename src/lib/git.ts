import { type ChildProcess, spawn } from "node:child_process";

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
}

/** Runs git in `cwd` and returns its output without throwing on a non-zero exit. */
export async function runGit(
  args: string[],
  cwd: string,
  options: GitOptions = {},
): Promise<GitResult> {
  const { timeoutMs } = options;
  const proc = spawn("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, [INTERNAL_ENV_VAR]: "1" },
    // Its own process group, so that a timeout also ends the ssh or
    // git-remote-https child that git is waiting for.
    detached: timeoutMs !== undefined,
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  let timer: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number>((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve(code ?? 1));
    if (timeoutMs === undefined) return;
    timer = setTimeout(() => {
      killGroup(proc);
      // A process that left the group could hold the pipes open, so this
      // doesn't wait for them to close.
      proc.stdout.destroy();
      proc.stderr.destroy();
      resolve(1);
    }, timeoutMs);
  }).finally(() => clearTimeout(timer));

  return { exitCode, stdout, stderr };
}

function killGroup(proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    // The group is already gone, or the platform has no process groups.
    proc.kill("SIGKILL");
  }
}

/**
 * Makes every git command this process runs from now on fail instead of
 * asking for credentials, a passphrase, or a host key, in the terminal or in a
 * window. Keeps the user's own ssh command, which often selects a key.
 */
export async function forbidGitPrompts(repoRoot: string): Promise<void> {
  const { GIT_SSH_COMMAND, GIT_SSH } = process.env;
  const configured = (await runGit(["config", "core.sshCommand"], repoRoot)).stdout.trim();
  const program = GIT_SSH ? `'${GIT_SSH.replaceAll("'", "'\\''")}'` : "ssh";
  Object.assign(process.env, {
    GIT_TERMINAL_PROMPT: "0",
    // Empty turns askpass programs off, including core.askPass and SSH_ASKPASS.
    GIT_ASKPASS: "",
    // Git Credential Manager opens a window unless told not to.
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: `${GIT_SSH_COMMAND || configured || program} -o BatchMode=yes`,
  });
}

/** Runs git in `cwd` and returns trimmed stdout. Throws on a non-zero exit. */
export async function execGit(args: string[], cwd: string): Promise<string> {
  const { exitCode, stdout, stderr } = await runGit(args, cwd);
  if (exitCode !== 0) {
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

const DOCS_ROOT_SUBJECT = "Initialize docs";

/** Creates an empty orphan branch using plumbing commands, without touching the working tree. */
export async function createOrphanBranch(repoRoot: string, branch: string): Promise<void> {
  const tree = await execGit(["hash-object", "-t", "tree", "/dev/null"], repoRoot);
  const commit = await execGit(["commit-tree", tree, "-m", DOCS_ROOT_SUBJECT], repoRoot);
  await execGit(["update-ref", `refs/heads/${branch}`, commit], repoRoot);
}

/** Whether `ref` grew from a branch that `createOrphanBranch` made, rather than being code under the same name. */
export async function isDocsHistory(repoRoot: string, ref: string): Promise<boolean> {
  const roots = await execGit(["log", "--max-parents=0", "--format=%s", ref], repoRoot);
  return roots.split("\n").includes(DOCS_ROOT_SUBJECT);
}

/** Absolute path of a file inside the git directory, as resolved by `git rev-parse --git-path`. */
export async function gitPath(repoRoot: string, name: string): Promise<string> {
  return execGit(["rev-parse", "--path-format=absolute", "--git-path", name], repoRoot);
}
