import { describe, expect, test } from "bun:test";
import { chmod, mkdir, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  apl,
  type CommandResult,
  createInitializedRepo,
  createRemote,
  createRepo,
  createSecondaryCheckout,
  createTempDir,
  git,
  type Repo,
  type TempDir,
} from "./harness";

const REMOTE_TEST_TIMEOUT_MS = 20_000;

const SET_UP_LINE = "apl set itself up from origin's docs branch.\n";
const HANDOFF = "handoff/search.md";
const SESSION_OUTPUT =
  "This repo keeps plans, research, and handoffs in .apl/. Load the agent-plan:apl skill before reading or writing them.\n" +
  `Open handoffs in .apl/ (read one with \`apl show <path>\`):\n- ${HANDOFF}: Search ranking\n`;
const NOTHING: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

function startSession(cwd: string, env: Record<string, string> = {}): Promise<CommandResult> {
  return apl(cwd, ["hook", "session-start"], { env });
}

/** Publishes the code branch and a docs branch with one open handoff to `remote`. */
async function publishDocs(remote: TempDir): Promise<void> {
  await using publisher = await createInitializedRepo();
  await addOrigin(publisher, remote);
  await git(publisher.dir, ["push", "origin", "main"]);
  await apl(publisher.dir, ["new", "handoff", "search", "--title", "Search ranking"]);
  const result = await apl(publisher.dir, ["sync"]);
  if (result.exitCode !== 0) throw new Error(`apl sync failed: ${result.stderr}`);
}

async function createRepoWithOrigin(remote: TempDir): Promise<Repo> {
  const repo = await createRepo();
  await addOrigin(repo, remote);
  return repo;
}

function docsBranch(repo: Repo): Promise<string> {
  return git(repo.dir, ["branch", "--list", "apl"]);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("session start in a new clone", () => {
  test(
    "a single-branch clone sets itself up from a subdirectory and pulls from then on",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using temp = await createTempDir();
      const clone = join(temp.dir, "clone");
      await git(temp.dir, ["clone", "--single-branch", "-b", "main", remote.dir, clone]);
      const subdir = join(clone, "src");
      await mkdir(subdir);

      const first = await startSession(subdir);

      expect(first).toEqual({ ...NOTHING, stdout: SET_UP_LINE + SESSION_OUTPUT });
      expect(await git(clone, ["status", "--porcelain"])).toBe("");

      await using teammate = await createRepoWithOrigin(remote);
      await apl(teammate.dir, ["init"]);
      await apl(teammate.dir, ["set", HANDOFF, "--status", "closed"]);
      await apl(teammate.dir, ["sync"]);

      const second = await startSession(clone);

      expect(second.stdout).toBe(`${SESSION_OUTPUT.split("\n")[0]}\n`);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sessions starting at once in two worktrees share one set-up",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      await using checkout = await createSecondaryCheckout(repo);

      const results = await Promise.all(
        [repo, checkout, repo, checkout].map(({ dir }) => startSession(dir)),
      );

      for (const result of results) {
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(result.stdout.replace(SET_UP_LINE, "")).toBe(SESSION_OUTPUT);
      }
      expect(results.filter(({ stdout }) => stdout.startsWith(SET_UP_LINE))).toHaveLength(1);
      expect(await Bun.file(join(checkout.storeDir, HANDOFF)).exists()).toBe(true);
      expect(await git(repo.dir, ["rev-parse", "apl"])).toBe(
        await git(remote.dir, ["rev-parse", "apl"]),
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a clone set up with --local or another remote is left as it is",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using other = await createRemote();
      await using repo = await createRepoWithOrigin(remote);
      await git(repo.dir, ["remote", "add", "other", other.dir]);

      for (const choice of [["--local"], ["--remote", "other"]]) {
        await apl(repo.dir, ["init", ...choice]);
        const before = await git(repo.dir, ["rev-parse", "apl"]);
        // Even without its branch, the saved choice says someone set this clone up.
        await git(repo.dir, ["worktree", "remove", "--force", repo.storeDir]);
        await git(repo.dir, ["branch", "-D", "apl"]);

        expect(await startSession(repo.dir)).toEqual(NOTHING);

        expect(await docsBranch(repo)).toBe("");
        await git(repo.dir, ["branch", "apl", before]);
        expect((await startSession(repo.dir)).stdout).not.toContain(HANDOFF);
      }
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "an origin without docs is asked once a day, and again when its URL changes",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepoWithOrigin(remote);
      const memory = join(repo.dir, ".git", "agent-plan", "origin-without-docs");

      expect(await startSession(repo.dir)).toEqual(NOTHING);
      expect(await docsBranch(repo)).toBe("");
      expect(await git(remote.dir, ["branch", "--list"])).toBe("");

      await publishDocs(remote);
      expect(await startSession(repo.dir)).toEqual(NOTHING);

      await using moved = await createRepoWithOrigin(remote);
      await mkdir(join(moved.dir, ".git", "agent-plan"));
      await Bun.write(
        join(moved.dir, ".git", "agent-plan", "origin-without-docs"),
        "https://example.com/old.git",
      );
      expect((await startSession(moved.dir)).stdout).toStartWith(SET_UP_LINE);

      const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(memory, yesterday, yesterday);
      expect((await startSession(repo.dir)).stdout).toBe(SET_UP_LINE + SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "apl init sets up from origin while origin is remembered as having no docs",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepoWithOrigin(remote);
      await startSession(repo.dir);
      await publishDocs(remote);

      const result = await apl(repo.dir, ["init"]);

      expect(result.stdout).toContain("Initialized doc storage on branch 'apl'");
      expect((await startSession(repo.dir)).stdout).toBe(SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "an unreachable origin is passed over silently and asked again next time",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      const away = `${remote.dir}-away`;
      await rename(remote.dir, away);

      expect(await startSession(repo.dir)).toEqual(NOTHING);
      expect(await docsBranch(repo)).toBe("");

      await rename(away, remote.dir);
      expect((await startSession(repo.dir)).stdout).toBe(SET_UP_LINE + SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "an origin that hangs is given up on, and its ssh process is told not to prompt and ended",
    async () => {
      await using repo = await createRepo();
      await using temp = await createTempDir();
      const ssh = join(temp.dir, "ssh");
      const log = join(temp.dir, "log");
      await Bun.write(
        ssh,
        `#!/bin/sh\necho "$$ prompt=$GIT_TERMINAL_PROMPT $*" >> ${log}\nexec sleep 60\n`,
      );
      await chmod(ssh, 0o755);
      await git(repo.dir, ["remote", "add", "origin", "ssh://git@example.com/repo.git"]);
      await git(repo.dir, ["config", "core.sshCommand", ssh]);
      await git(repo.dir, ["config", "ssh.variant", "ssh"]);

      const result = await startSession(repo.dir, { GIT_TERMINAL_PROMPT: "1" });

      expect(result).toEqual(NOTHING);
      const call = await Bun.file(log).text();
      expect(call).toContain("prompt=0 -o BatchMode=yes");
      // The killed process stays visible until init collects it.
      const deadline = Date.now() + 5_000;
      while (isRunning(Number.parseInt(call, 10)) && Date.now() < deadline) await Bun.sleep(50);
      expect(isRunning(Number.parseInt(call, 10))).toBe(false);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a set-up that fails says why in one line and is tried again next time",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      await Bun.write(repo.storeDir, "in the way");

      const failed = await startSession(repo.dir);

      expect(failed).toMatchObject({ exitCode: 0, stderr: "" });
      expect(failed.stdout).toMatch(
        /^apl could not set itself up from origin's docs branch: .+\n$/,
      );
      expect(await docsBranch(repo)).toBe("");

      await rm(repo.storeDir);
      expect((await startSession(repo.dir)).stdout).toBe(SET_UP_LINE + SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "files already in .apl/ stay there until someone runs apl init",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      const draft = join(repo.storeDir, "plan", "draft.md");
      await Bun.write(draft, "# Draft\n");

      const refused = await startSession(repo.dir);

      expect(refused).toMatchObject({ exitCode: 0, stderr: "" });
      expect(refused.stdout).toContain("already has files. Run 'apl init'");
      expect(await docsBranch(repo)).toBe("");
      expect(await Bun.file(draft).exists()).toBe(true);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a branch of code that is also named apl is not taken for docs",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepoWithOrigin(remote);
      await git(repo.dir, ["push", "origin", "HEAD:refs/heads/apl"]);

      expect(await startSession(repo.dir)).toEqual(NOTHING);

      expect(await docsBranch(repo)).toBe("");
      expect(await Bun.file(join(repo.dir, ".apl")).exists()).toBe(false);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});
