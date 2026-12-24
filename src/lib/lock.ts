import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentPlanError } from "./errors";
import { getGitCommonDir } from "./paths";

const WAIT_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 100;
/** A holder writes its pid right after creating the lock, so a lock this old with no pid was abandoned. */
const MISSING_PID_GRACE_MS = 10_000;

/**
 * The pid of the apl process that holds the lock, for the processes it starts.
 * `git worktree add` runs the repo's post-checkout hook, and a hook that calls
 * apl would otherwise wait for a lock that is only released once it returns.
 * INTERNAL_ENV_VAR can't stand in for this: git gets it without the lock too.
 */
const HOLDER_ENV_VAR = "APL_LOCK_HOLDER";

/** A session start holds the locks of several clones at once. */
let locksHeld = 0;

export class StoreBusyError extends AgentPlanError {}

/**
 * Runs `fn` while holding the lock for the docs store, which every checkout of a
 * repo shares. The plugin's Stop hook runs in the background, so a sync can still
 * be running when the next turn ends, and other sessions in the same repo sync or
 * pull too. Overlapping commits and rebases in one store fail on git's index lock.
 * Commands wait rather than skip, so the latest edits are always published.
 * A session start passes a short `waitMs` and goes without.
 */
export async function withStoreLock<T>(
  repoRoot: string,
  fn: () => Promise<T>,
  waitMs = WAIT_TIMEOUT_MS,
): Promise<T> {
  const lockDir = path.join(await getGitCommonDir(repoRoot), "agent-plan", "store.lock");
  if (await heldByParent(lockDir)) return fn();

  await acquire(lockDir, waitMs);
  locksHeld++;
  process.env[HOLDER_ENV_VAR] = String(process.pid);
  try {
    return await fn();
  } finally {
    if (--locksHeld === 0) delete process.env[HOLDER_ENV_VAR];
    await rm(lockDir, { recursive: true, force: true });
  }
}

/** Compares with the lock itself, so another repo's lock, or one released since, doesn't count. */
async function heldByParent(lockDir: string): Promise<boolean> {
  const holder = process.env[HOLDER_ENV_VAR];
  return holder !== undefined && holder === (await readHolder(lockDir));
}

function readHolder(lockDir: string): Promise<string> {
  return readFile(path.join(lockDir, "pid"), "utf8").catch(() => "");
}

async function acquire(lockDir: string, waitMs: number): Promise<void> {
  await mkdir(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      await mkdir(lockDir);
      await writeFile(path.join(lockDir, "pid"), String(process.pid));
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (await holderIsGone(lockDir)) {
      await rm(lockDir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new StoreBusyError(
        `Another apl command has held ${lockDir} for over ${waitMs / 1000}s. If no apl process is running, delete that directory and try again.`,
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function holderIsGone(lockDir: string): Promise<boolean> {
  const pid = Number.parseInt(await readHolder(lockDir), 10);
  if (Number.isNaN(pid)) {
    const created = await stat(lockDir).catch(() => null);
    return created === null || Date.now() - created.mtimeMs > MISSING_PID_GRACE_MS;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}
