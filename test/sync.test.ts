import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  addOrigin,
  addPlan,
  apl,
  createInitializedRepo,
  createRemote,
  createRepo,
  createSecondaryCheckout,
  createSilentOrigin,
  createTempDir,
  git,
  planLogMessages,
  type Repo,
  run,
  type TempDir,
  writeScript,
} from "./harness";

/**
 * Tests that sync through a remote run git and the CLI many times, which can
 * pass bun's 5s default while every test file runs at once. Bun ignores
 * setDefaultTimeout for concurrent tests, so each one passes this instead.
 */
const REMOTE_TEST_TIMEOUT_MS = 20_000;

/** A repo that has run `apl init`, added a plan, and synced it to `remote`. */
async function createPublishingRepo(remote: TempDir): Promise<Repo> {
  const repo = await createInitializedRepo();
  await addOrigin(repo, remote);
  await addPlan(repo, "shared.md", "# Shared\n");
  const result = await apl(repo.dir, ["sync"]);
  if (result.exitCode !== 0) throw new Error(`apl sync failed: ${result.stderr}`);
  return repo;
}

/** A teammate's repo that points at `remote` and runs `apl init` after plans were published. */
async function createTeammateRepo(remote: TempDir): Promise<Repo> {
  const repo = await createRepo();
  await addOrigin(repo, remote);
  const result = await apl(repo.dir, ["init"]);
  if (result.exitCode !== 0) throw new Error(`apl init failed: ${result.stderr}`);
  return repo;
}

describe("apl sync", () => {
  test(
    "sync pushes committed plans to the remote",
    async () => {
      await using remote = await createRemote();
      await using repo = await createInitializedRepo();
      await addOrigin(repo, remote);
      await addPlan(repo, "plan.md", "# Plan\n");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Synced docs with origin");
      expect(await git(remote.dir, ["show", "apl:plan.md"])).toBe("# Plan");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync commits pending edits in .apl/ before pushing",
    async () => {
      await using remote = await createRemote();
      await using repo = await createInitializedRepo();
      await addOrigin(repo, remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      await apl(repo.dir, ["sync"]);

      expect(await git(remote.dir, ["show", "apl:draft.md"])).toBe("# Draft");
      expect(await planLogMessages(repo, { limit: 1 })).toEqual(["Update draft.md"]);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync works with a remote URL relative to the repo root",
    async () => {
      await using remote = await createRemote();
      await using repo = await createInitializedRepo();
      await git(repo.dir, ["remote", "add", "origin", `../${basename(remote.dir)}`]);
      await addPlan(repo, "plan.md", "# Plan\n");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["show", "apl:plan.md"])).toBe("# Plan");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync pushes even when the code repo has a failing pre-push hook",
    async () => {
      await using remote = await createRemote();
      await using repo = await createInitializedRepo();
      await addOrigin(repo, remote);
      await addPlan(repo, "plan.md", "# Plan\n");
      const hookPath = join(repo.dir, ".git", "hooks", "pre-push");
      await Bun.write(hookPath, "#!/bin/sh\nexit 1\n");
      await chmod(hookPath, 0o755);

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["show", "apl:plan.md"])).toBe("# Plan");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync without a remote skips cleanly",
    async () => {
      await using repo = await createInitializedRepo();

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("No remote configured, skipping sync");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync fails when the remote can't be fetched",
    async () => {
      await using repo = await createInitializedRepo();
      await git(repo.dir, ["remote", "add", "origin", "/nonexistent/remote.git"]);

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("fetch failed");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync fails without claiming success when the push is rejected",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await addPlan(repo, "new.md", "# New\n");
      await git(repo.dir, ["remote", "set-url", "--push", "origin", "/nonexistent/push.git"]);

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("push failed");
      expect(result.stdout).not.toContain("Synced docs");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("collaborating through a shared remote", () => {
  test(
    "a teammate's init picks up plans already on the remote",
    async () => {
      await using remote = await createRemote();
      await using _publisher = await createPublishingRepo(remote);

      await using teammate = await createTeammateRepo(remote);

      const result = await apl(teammate.dir, ["show", "shared.md", "--raw"]);
      expect(result.stdout).toBe("# Shared\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a fresh clone can read plans from the remote without running init",
    async () => {
      await using remote = await createRemote();
      await using _publisher = await createPublishingRepo(remote);
      await using clone = await createRepo();
      await addOrigin(clone, remote);

      const result = await apl(clone.dir, ["ls", "--short"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("shared.md\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "plans synced by each teammate reach the other",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using teammate = await createTeammateRepo(remote);
      await addPlan(teammate, "reply.md", "# Reply\n");

      const teammateSync = await apl(teammate.dir, ["sync"]);
      const publisherSync = await apl(publisher.dir, ["sync"]);

      expect(teammateSync.exitCode).toBe(0);
      expect(publisherSync.exitCode).toBe(0);
      expect((await apl(publisher.dir, ["show", "reply.md", "--raw"])).stdout).toBe("# Reply\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync rebases onto a teammate's changes to other files and pushes both",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using teammate = await createTeammateRepo(remote);
      await addPlan(publisher, "first.md", "# First\n");
      await apl(publisher.dir, ["sync"]);
      await addPlan(teammate, "second.md", "# Second\n");

      const result = await apl(teammate.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["ls-tree", "--name-only", "apl"])).toBe(
        "first.md\nsecond.md\nshared.md",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync with a conflicting edit names the file and pushes nothing",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using teammate = await createTeammateRepo(remote);
      await Bun.write(join(publisher.storeDir, "shared.md"), "# Publisher's version\n");
      await apl(publisher.dir, ["sync"]);
      await Bun.write(join(teammate.storeDir, "shared.md"), "# Teammate's version\n");

      const result = await apl(teammate.dir, ["sync"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("conflict with origin/apl in: shared.md");
      expect(await git(remote.dir, ["show", "apl:shared.md"])).toBe("# Publisher's version");
      expect((await apl(teammate.dir, ["show", "shared.md", "--raw"])).stdout).toBe(
        "# Teammate's version\n",
      );
      expect((await apl(teammate.dir, ["commit"])).exitCode).toBe(0);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("apl pull", () => {
  test(
    "pull brings in a teammate's docs without publishing local edits",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using teammate = await createTeammateRepo(remote);
      await addPlan(publisher, "first.md", "# First\n");
      await apl(publisher.dir, ["sync"]);
      await Bun.write(join(teammate.storeDir, "draft.md"), "# Draft\n");

      const result = await apl(teammate.dir, ["pull"]);

      expect(result.stdout).toContain("Pulled doc changes from origin");
      expect(await apl(teammate.dir, ["ls", "--short"]).then((r) => r.stdout)).toContain(
        "first.md",
      );
      expect(await git(remote.dir, ["ls-tree", "--name-only", "apl"])).toBe("first.md\nshared.md");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "pull in a fresh clone that never ran init sets up the teammate's docs",
    async () => {
      await using remote = await createRemote();
      await using _publisher = await createPublishingRepo(remote);
      await using clone = await createRepo();
      await addOrigin(clone, remote);

      const result = await apl(clone.dir, ["pull", "--quiet"]);

      expect(result.exitCode).toBe(0);
      expect((await apl(clone.dir, ["ls", "--short"])).stdout).toBe("shared.md\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "pull --quiet prints nothing when already up to date",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);

      const result = await apl(publisher.dir, ["pull", "--quiet"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("apl sync --if-changed", () => {
  test(
    "sync --if-changed skips the remote when there is nothing to publish",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await git(repo.dir, ["remote", "set-url", "origin", "/nonexistent/remote.git"]);

      const result = await apl(repo.dir, ["sync", "--if-changed"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "sync --if-changed publishes pending edits",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      await apl(repo.dir, ["sync", "--if-changed"]);

      expect(await git(remote.dir, ["show", "apl:draft.md"])).toBe("# Draft");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("apl status", () => {
  test(
    "status reports uncommitted files and commits not yet pushed",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await addPlan(repo, "local.md", "# Local\n");
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      const status = JSON.parse((await apl(repo.dir, ["status", "--json"])).stdout);

      expect(status.upstream).toEqual({ ref: "origin/apl", ahead: 1, behind: 0 });
      expect(status.pending).toEqual([{ path: "draft.md", status: "??" }]);
      expect(status.operation).toBeNull();
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "status without a remote reports no upstream",
    async () => {
      await using repo = await createInitializedRepo();

      const result = await apl(repo.dir, ["status"]);

      expect(result.stdout).toContain("not synced with a remote");
      expect(result.stdout).toContain("No uncommitted changes");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("apl hook", () => {
  test.each(["session-start", "stop"])(
    "hook %s does nothing in a repo without a docs branch",
    async (event) => {
      await using repo = await createRepo();

      const result = await apl(repo.dir, ["hook", event]);

      expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
      expect(await lstat(repo.storeDir).catch(() => null)).toBeNull();
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "hook session-start lists open handoffs with their titles",
    async () => {
      await using repo = await createInitializedRepo();
      await apl(repo.dir, ["new", "handoff", "search", "--title", "Search ranking"]);
      await apl(repo.dir, ["new", "plan", "unrelated"]);

      const result = await apl(repo.dir, ["hook", "session-start"]);

      expect(result.stdout).toEndWith(
        "Open handoffs in .apl/ (read one with `apl show <path>`):\n- handoff/search.md: Search ranking\n",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "hook session-start points at the skill and lists no handoffs when none are open",
    async () => {
      await using repo = await createInitializedRepo();

      const result = await apl(repo.dir, ["hook", "session-start"]);

      expect(result.stdout).toBe(
        "This repo keeps plans, research, and handoffs in .apl/. Load the agent-plan:apl skill before reading or writing them.\n",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "hook stop publishes pending doc edits",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      await apl(repo.dir, ["hook", "stop"]);

      expect(await git(remote.dir, ["show", "apl:draft.md"])).toBe("# Draft");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "hook stop exits 2 with the conflict so the plugin wakes the agent",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using teammate = await createTeammateRepo(remote);
      await Bun.write(join(publisher.storeDir, "shared.md"), "# Publisher's version\n");
      await apl(publisher.dir, ["sync"]);
      await Bun.write(join(teammate.storeDir, "shared.md"), "# Teammate's version\n");

      const result = await apl(teammate.dir, ["hook", "stop"]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("apl could not publish doc edits");
      expect(result.stderr).toContain("conflict with origin/apl in: shared.md");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a stop hook whose remote doesn't answer", () => {
  test.each(["fetch", "push"])(
    "gives up on a %s that hangs",
    async (step) => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await using temp = await createTempDir();
      const hang = join(temp.dir, "hang");
      await writeScript(hang, "exec sleep 60");
      const program = step === "fetch" ? "uploadpack" : "receivepack";
      await git(repo.dir, ["config", `remote.origin.${program}`, hang]);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      const result = await apl(repo.dir, ["hook", "stop"], {
        env: { APL_FETCH_TIMEOUT_MS: "2000" },
      });

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`git ${step} took longer than 2s`);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a stop hook and session starts", () => {
  test(
    "an origin that didn't answer the stop hook is skipped at session start, not by the next stop",
    async () => {
      await using repo = await createInitializedRepo();
      using origin = createSilentOrigin();
      await git(repo.dir, ["remote", "add", "origin", origin.url]);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");
      const env = { APL_FETCH_TIMEOUT_MS: "1000" };

      await apl(repo.dir, ["hook", "stop"], { env });
      await apl(repo.dir, ["hook", "session-start"], { env });

      expect(origin.connections()).toBe(1);
      await Bun.write(join(repo.storeDir, "more.md"), "# More\n");
      await apl(repo.dir, ["hook", "stop"], { env });
      expect(origin.connections()).toBe(2);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a stop hook that keeps failing", () => {
  function endTurn(repo: Repo, sessionId: string) {
    return apl(repo.dir, ["hook", "stop"], {
      stdin: JSON.stringify({ session_id: sessionId, hook_event_name: "Stop" }),
    });
  }

  async function publish(repo: Repo, file: string, content: string): Promise<void> {
    await Bun.write(join(repo.storeDir, file), content);
    const result = await apl(repo.dir, ["sync"]);
    if (result.exitCode !== 0) throw new Error(`apl sync failed: ${result.stderr}`);
  }

  async function createConflict(remote: TempDir) {
    const publisher = await createPublishingRepo(remote);
    const teammate = await createTeammateRepo(remote);
    await publish(publisher, "shared.md", "# Publisher's version\n");
    await Bun.write(join(teammate.storeDir, "shared.md"), "# Teammate's version\n");
    return { publisher, teammate };
  }

  test(
    "an unchanged conflict is reported once per session, even as other docs change",
    async () => {
      await using remote = await createRemote();
      const conflict = await createConflict(remote);
      await using publisher = conflict.publisher;
      await using teammate = conflict.teammate;

      const first = await endTurn(teammate, "session-a");
      const second = await endTurn(teammate, "session-a");
      await publish(publisher, "unrelated.md", "# Unrelated\n");
      await Bun.write(join(teammate.storeDir, "draft.md"), "# Draft\n");
      const afterUnrelatedEdits = await endTurn(teammate, "session-a");
      const otherSession = await endTurn(teammate, "session-b");

      expect(first.exitCode).toBe(2);
      expect(first.stderr).toContain("conflict with origin/apl in: shared.md");
      expect(second).toMatchObject({ exitCode: 0, stderr: "" });
      expect(afterUnrelatedEdits).toMatchObject({ exitCode: 0, stderr: "" });
      expect(otherSession.exitCode).toBe(2);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a conflict is reported again when the remote version of the doc changes",
    async () => {
      await using remote = await createRemote();
      const conflict = await createConflict(remote);
      await using publisher = conflict.publisher;
      await using teammate = conflict.teammate;
      await endTurn(teammate, "session-a");
      await publish(publisher, "shared.md", "# Publisher's second version\n");

      const changed = await endTurn(teammate, "session-a");
      const unchanged = await endTurn(teammate, "session-a");

      expect(changed.exitCode).toBe(2);
      expect(changed.stderr).toContain("conflict with origin/apl in: shared.md");
      expect(unchanged.exitCode).toBe(0);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a rejected push is reported once, and again if it recurs after a successful sync",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      const rejectPushes = join(remote.dir, "hooks", "pre-receive");
      await Bun.write(rejectPushes, "#!/bin/sh\necho rejected at $$ >&2\nexit 1\n");
      await chmod(rejectPushes, 0o755);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

      const first = await endTurn(repo, "session-a");
      const second = await endTurn(repo, "session-a");
      await chmod(rejectPushes, 0o644);
      const published = await endTurn(repo, "session-a");
      await chmod(rejectPushes, 0o755);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Second draft\n");
      const recurred = await endTurn(repo, "session-a");

      expect(first.exitCode).toBe(2);
      expect(first.stderr).toContain("push failed");
      expect(second.exitCode).toBe(0);
      expect(published.exitCode).toBe(0);
      expect(recurred.exitCode).toBe(2);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a new conflict in one clone of a folder is reported without repeating another clone's",
    async () => {
      await using remote = await createRemote();
      await using publisher = await createPublishingRepo(remote);
      await using folder = await createTempDir();
      const stores: string[] = [];
      for (const clone of ["one", "two"]) {
        const dir = join(folder.dir, clone);
        await git(folder.dir, ["clone", remote.dir, clone]);
        await apl(dir, ["init"]);
        stores.push(join(dir, ".apl"));
      }
      const [storeOne = "", storeTwo = ""] = stores;
      await publish(publisher, "shared.md", "# Publisher's version\n");
      const endFolderTurn = () =>
        apl(folder.dir, ["hook", "stop"], { stdin: JSON.stringify({ session_id: "session-a" }) });

      await Bun.write(join(storeOne, "shared.md"), "# Version one\n");
      const first = await endFolderTurn();
      await Bun.write(join(storeTwo, "shared.md"), "# Version two\n");
      const second = await endFolderTurn();
      const third = await endFolderTurn();

      expect(first.exitCode).toBe(2);
      expect(first.stderr).toContain("one: apl could not publish doc edits");
      expect(second.exitCode).toBe(2);
      expect(second.stderr).toContain("two: apl could not publish doc edits");
      expect(second.stderr).not.toContain("one: apl could not publish doc edits");
      expect(third).toMatchObject({ exitCode: 0, stderr: "" });
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a store that was deleted and made again as a plain folder", () => {
  /** A repo with published docs, and with staged, unstaged, and new code. */
  async function createWorkingRepo(remote: TempDir): Promise<Repo> {
    const repo = await createPublishingRepo(remote);
    await Bun.write(join(repo.dir, "staged.txt"), "staged\n");
    await git(repo.dir, ["add", "staged.txt"]);
    await Bun.write(join(repo.dir, "README.md"), "# Unfinished\n");
    await Bun.write(join(repo.dir, "new.txt"), "new\n");
    return repo;
  }

  async function codeState(repo: Repo) {
    const read = (file: string) => Bun.file(join(repo.dir, file)).bytes();
    return {
      head: await Bun.file(join(repo.dir, ".git", "HEAD")).text(),
      main: await git(repo.dir, ["rev-parse", "main"]),
      index: await read(".git/index"),
      files: await Promise.all(["staged.txt", "README.md", "new.txt"].map(read)),
    };
  }

  test.each(["main", "secondary"])(
    "the stop hook in the %s checkout publishes the docs in it and leaves the code alone",
    async (place) => {
      await using remote = await createRemote();
      await using repo = await createWorkingRepo(remote);
      await using checkout = await createSecondaryCheckout(repo);
      await apl(checkout.dir, ["ls"]);
      await rm(repo.storeDir, { recursive: true });
      await Bun.write(join(repo.storeDir, "late.md"), "# Late\n");
      const before = await codeState(repo);

      const result = await apl(place === "main" ? repo.dir : checkout.dir, ["hook", "stop"]);

      expect(result.exitCode).toBe(0);
      expect(await codeState(repo)).toEqual(before);
      expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(
        "late.md\nshared.md",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each(["main", "secondary"])(
    "files that aren't docs in the %s checkout's new folder are stored only by apl init",
    async (place) => {
      await using repo = await createInitializedRepo();
      await Bun.write(join(repo.storeDir, "logo.png"), "logo");
      await apl(repo.dir, ["commit"]);
      await using checkout = await createSecondaryCheckout(repo);
      const { dir, storeDir } = place === "main" ? repo : checkout;
      await rm(storeDir, { recursive: true, force: true });
      await Bun.write(join(storeDir, "logo.png"), "logo");
      await Bun.write(join(storeDir, ".env"), "secret");
      await Bun.write(join(storeDir, "data.json"), "{}");
      const committed = () => git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"]);

      const stopped = await apl(dir, ["hook", "stop"]);

      expect(stopped.exitCode).toBe(2);
      expect(stopped.stderr).toContain("would publish them: .env, data.json. ");
      expect(await committed()).toBe("logo.png");

      await rm(join(storeDir, ".env"));
      expect((await apl(dir, ["add", ".apl/data.json"])).exitCode).toBe(0);
      expect(await committed()).toBe("data.json\nlogo.png");

      await rm(storeDir, { recursive: true });
      await Bun.write(join(storeDir, "other.json"), "{}");
      expect((await apl(dir, ["init"])).exitCode).toBe(0);
      expect(await Bun.file(join(repo.storeDir, "other.json")).exists()).toBe(true);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a sync that is running when that happens leaves the code alone",
    async () => {
      await using remote = await createRemote();
      await using repo = await createWorkingRepo(remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");
      const uploadPack = join(repo.dir, ".git", "upload-pack");
      await writeScript(
        uploadPack,
        `rm -rf ${repo.storeDir}\nmkdir ${repo.storeDir}\nexec git-upload-pack "$@"`,
      );
      await git(repo.dir, ["config", "remote.origin.uploadpack", uploadPack]);
      // Unfinished changes would stop a rebase of the code by themselves.
      await git(repo.dir, ["reset", "--hard"]);
      await git(repo.dir, ["clean", "-fd"]);
      const main = await git(repo.dir, ["rev-parse", "main"]);

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).not.toBe(0);
      expect(await git(repo.dir, ["rev-parse", "main"])).toBe(main);
      expect(await git(repo.dir, ["branch", "--show-current"])).toBe("main");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("a store on another branch is refused, and the message says how to go back", async () => {
    await using repo = await createInitializedRepo();
    await git(repo.storeDir, ["switch", "-c", "other"]);
    await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");

    const refused = await apl(repo.dir, ["commit"]);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(`Run 'git -C ${repo.storeDir} switch apl'`);
    await git(repo.storeDir, ["switch", "apl"]);
    expect((await apl(repo.dir, ["commit"])).exitCode).toBe(0);
  });
});

describe("the Finder's .DS_Store files", () => {
  test(
    "one that is already published is committed, and doesn't stop a sync",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await Bun.write(join(repo.storeDir, ".DS_Store"), "one");
      await git(repo.storeDir, ["add", "-f", ".DS_Store"]);
      await git(repo.storeDir, ["commit", "-m", "Published by an old version"]);
      await Bun.write(join(repo.storeDir, ".DS_Store"), "two");

      const status = JSON.parse((await apl(repo.dir, ["status", "--json"])).stdout);
      const diff = await apl(repo.dir, ["diff"]);
      const sync = await apl(repo.dir, ["sync"]);

      expect(status.pending).toEqual([{ path: ".DS_Store", status: " M" }]);
      expect(diff.stdout).toContain("+two");
      expect(sync.exitCode).toBe(0);
      expect(await git(remote.dir, ["show", "apl:.DS_Store"])).toBe("two");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "one that isn't tracked gives way to one that a teammate published",
    async () => {
      await using remote = await createRemote();
      await using teammate = await createPublishingRepo(remote);
      await using repo = await createTeammateRepo(remote);
      await Bun.write(join(teammate.storeDir, "plan", ".DS_Store"), "theirs");
      await git(teammate.storeDir, ["add", "-f", "plan/.DS_Store"]);
      await git(teammate.storeDir, ["commit", "-m", "Published by an old version"]);
      await apl(teammate.dir, ["sync"]);
      await Bun.write(join(repo.storeDir, "plan", ".DS_Store"), "mine");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await Bun.file(join(repo.storeDir, "plan", ".DS_Store")).text()).toBe("theirs");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("overlapping syncs", () => {
  /** Holds the store lock as if another apl process with `pid` were mid-sync. */
  async function holdStoreLock(repo: Repo, pid: number): Promise<string> {
    const gitCommonDir = await git(repo.dir, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    const lockDir = join(gitCommonDir, "agent-plan", "store.lock");
    await mkdir(lockDir, { recursive: true });
    await Bun.write(join(lockDir, "pid"), String(pid));
    return lockDir;
  }

  test(
    "a sync waits while another apl process holds the store, then publishes",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");
      const lockDir = await holdStoreLock(repo, process.pid);

      const sync = apl(repo.dir, ["sync"]);
      await Bun.sleep(1_000);
      const publishedWhileHeld = await run(["git", "show", "apl:draft.md"], remote.dir);
      await rm(lockDir, { recursive: true });
      const result = await sync;

      expect(publishedWhileHeld.exitCode).not.toBe(0);
      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["show", "apl:draft.md"])).toBe("# Draft");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a commit waits while a sync holds the store",
    async () => {
      await using repo = await createInitializedRepo();
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");
      const lockDir = await holdStoreLock(repo, process.pid);

      const commit = apl(repo.dir, ["commit"]);
      await Bun.sleep(1_000);
      const committedWhileHeld = await planLogMessages(repo);
      await rm(lockDir, { recursive: true });
      const result = await commit;

      expect(committedWhileHeld.join("\n")).not.toContain("draft.md");
      expect(result.exitCode).toBe(0);
      expect((await planLogMessages(repo)).join("\n")).toContain("draft.md");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a sync takes over a store lock left by an apl process that exited",
    async () => {
      await using remote = await createRemote();
      await using repo = await createPublishingRepo(remote);
      await Bun.write(join(repo.storeDir, "draft.md"), "# Draft\n");
      const exited = await run(["sh", "-c", "echo $$"], repo.dir);
      await holdStoreLock(repo, Number(exited.stdout.trim()));

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["show", "apl:draft.md"])).toBe("# Draft");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("local docs and personal remotes", () => {
  test(
    "a repo initialized with --local never fetches or pushes docs, even with an origin",
    async () => {
      await using repo = await createRepo();
      await using remote = await createRemote();
      await addOrigin(repo, remote);
      await apl(repo.dir, ["init", "--local"]);
      await Bun.write(join(repo.storeDir, "plan.md"), "# Plan\n");

      const sync = await apl(repo.dir, ["sync"]);
      const pull = await apl(repo.dir, ["pull"]);
      const status = JSON.parse((await apl(repo.dir, ["status", "--json"])).stdout);

      expect(sync.exitCode).toBe(0);
      expect(sync.stdout).toContain("Docs are local to this repo, skipping sync");
      expect(pull.stdout).toContain("Docs are local to this repo, skipping pull");
      expect(status.remote).toBeNull();
      expect(status.upstream).toBeNull();
      expect(await git(repo.storeDir, ["status", "--porcelain"])).toBe("");
      expect(await git(repo.storeDir, ["show", "HEAD:plan.md"])).toBe("# Plan");
      expect(await git(remote.dir, ["branch", "--list"])).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("the stop hook commits doc edits in a local repo", async () => {
    await using repo = await createRepo();
    await apl(repo.dir, ["init", "--local"]);
    await Bun.write(join(repo.storeDir, "plan.md"), "# Plan\n");

    const result = await apl(repo.dir, ["hook", "stop"]);

    expect(result.exitCode).toBe(0);
    expect(await git(repo.storeDir, ["show", "HEAD:plan.md"])).toBe("# Plan");
  });

  test(
    "sync commits but fails when the chosen remote was removed, and stays quiet with nothing new",
    async () => {
      await using personal = await createRemote();
      await using repo = await createRepo();
      await git(repo.dir, ["remote", "add", "mine", personal.dir]);
      await apl(repo.dir, ["init", "--remote", "mine"]);
      await git(repo.dir, ["remote", "remove", "mine"]);
      await Bun.write(join(repo.storeDir, "plan.md"), "# Plan\n");

      const sync = await apl(repo.dir, ["sync"]);
      const quiet = await apl(repo.dir, ["sync", "--if-changed"]);
      const status = await apl(repo.dir, ["status"]);

      expect(sync.exitCode).toBe(1);
      expect(sync.stderr).toContain("Remote 'mine' does not exist");
      expect(sync.stderr).toContain("apl init --local");
      expect(await git(repo.storeDir, ["show", "HEAD:plan.md"])).toBe("# Plan");
      expect(quiet.exitCode).toBe(0);
      expect(status.stdout).toContain("remote 'mine' does not exist");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a failed push suggests keeping docs local or using a personal remote",
    async () => {
      await using remote = await createRemote();
      const hook = join(remote.dir, "hooks", "pre-receive");
      await Bun.write(hook, "#!/bin/sh\necho 'pushes are not allowed' >&2\nexit 1\n");
      await chmod(hook, 0o755);
      await using repo = await createInitializedRepo();
      await addOrigin(repo, remote);
      await addPlan(repo, "plan.md", "# Plan\n");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("apl init --local");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("init without flags keeps a repo local", async () => {
    await using repo = await createRepo();
    await apl(repo.dir, ["init", "--local"]);

    await apl(repo.dir, ["init"]);

    expect((await apl(repo.dir, ["sync"])).stdout).toContain("Docs are local to this repo");
  });

  test(
    "docs sync with the remote given to init --remote, and another clone picks them up from it",
    async () => {
      await using team = await createRemote();
      await using personal = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, team);
      await git(repo.dir, ["remote", "add", "mine", personal.dir]);
      await apl(repo.dir, ["init", "--remote", "mine"]);
      await addPlan(repo, "plan.md", "# Plan\n");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Synced docs with mine");
      expect(await git(personal.dir, ["show", "apl:plan.md"])).toBe("# Plan");
      expect(await git(team.dir, ["branch", "--list"])).toBe("");

      await using laptop = await createRepo();
      await addOrigin(laptop, team);
      await git(laptop.dir, ["remote", "add", "mine", personal.dir]);
      await apl(laptop.dir, ["init", "--remote", "mine"]);
      expect((await apl(laptop.dir, ["show", "plan.md", "--raw"])).stdout).toBe("# Plan\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "switching a local repo to a personal remote that already has docs keeps both sides",
    async () => {
      await using personal = await createRemote();
      await using desktop = await createRepo();
      await git(desktop.dir, ["remote", "add", "mine", personal.dir]);
      await apl(desktop.dir, ["init", "--remote", "mine"]);
      await addPlan(desktop, "desktop.md", "# Desktop\n");
      await apl(desktop.dir, ["sync"]);
      await using laptop = await createRepo();
      await git(laptop.dir, ["remote", "add", "mine", personal.dir]);
      await apl(laptop.dir, ["init", "--local"]);
      await addPlan(laptop, "laptop.md", "# Laptop\n");

      await apl(laptop.dir, ["init", "--remote", "mine"]);
      const result = await apl(laptop.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      expect(await git(personal.dir, ["show", "apl:desktop.md"])).toBe("# Desktop");
      expect(await git(personal.dir, ["show", "apl:laptop.md"])).toBe("# Laptop");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});
