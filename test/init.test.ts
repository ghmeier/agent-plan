import { describe, expect, test } from "bun:test";
import { lstat, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  addPlan,
  apl,
  createInitializedRepo,
  createRemote,
  createRepo,
  createTempDir,
  git,
} from "./harness";

const REMOTE_TEST_TIMEOUT_MS = 20_000;

describe("apl init", () => {
  test("init creates a usable plans directory that the code repo ignores", async () => {
    await using repo = await createRepo();

    const result = await apl(repo.dir, ["init"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Initialized doc storage on branch 'apl'");
    await Bun.write(join(repo.storeDir, "plan.md"), "# Plan\n");
    expect(await git(repo.dir, ["status", "--porcelain"])).toBe("");
    expect((await apl(repo.dir, ["ls", "--short"])).stdout).toBe("plan.md\n");
  });

  test("init from a subdirectory sets up plans at the repo root", async () => {
    await using repo = await createRepo();
    const subdir = join(repo.dir, "src", "nested");
    await mkdir(subdir, { recursive: true });

    const result = await apl(subdir, ["init"]);

    expect(result.exitCode).toBe(0);
    expect((await apl(repo.dir, ["ls", "--short"])).exitCode).toBe(0);
    expect((await lstat(repo.storeDir)).isDirectory()).toBe(true);
  });

  test("init checks docs out in the main checkout, outside the git directory", async () => {
    await using repo = await createRepo();

    await apl(repo.dir, ["init"]);

    expect((await lstat(repo.storeDir)).isSymbolicLink()).toBe(false);
    expect(await git(repo.storeDir, ["branch", "--show-current"])).toBe("apl");
  });

  test("init on an initialized repo reports it and keeps existing plans", async () => {
    await using repo = await createInitializedRepo();
    await Bun.write(join(repo.dir, "plan.md"), "# Plan\n");
    await apl(repo.dir, ["add", "plan.md"]);

    const result = await apl(repo.dir, ["init"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("already initialized");
    expect((await apl(repo.dir, ["show", "plan.md", "--raw"])).stdout).toBe("# Plan\n");
  });

  test("init with --branch stores plans on that branch for later commands", async () => {
    await using repo = await createRepo();
    await apl(repo.dir, ["init", "--branch", "notes"]);
    await Bun.write(join(repo.dir, "plan.md"), "# Plan\n");

    const result = await apl(repo.dir, ["add", "plan.md"]);

    expect(result.exitCode).toBe(0);
    expect(await git(repo.dir, ["show", "notes:plan.md"])).toBe("# Plan");
    expect(await git(repo.dir, ["branch", "--list", "apl"])).toBe("");
  });

  test("init --branch refuses to move docs that are on another branch, and changes nothing", async () => {
    await using repo = await createInitializedRepo();
    const config = Bun.file(join(repo.dir, ".git", "agent-plan", "config.json"));
    const before = await config.text();

    const refused = await apl(repo.dir, ["init", "--branch", "notes"]);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("already on branch 'apl'");
    expect(refused.stderr).toContain(`git worktree remove ${repo.storeDir}`);
    expect(await git(repo.dir, ["branch", "--list", "notes"])).toBe("");
    expect(await config.text()).toBe(before);

    await git(repo.dir, ["worktree", "remove", repo.storeDir]);
    expect((await apl(repo.dir, ["init", "--branch", "notes"])).exitCode).toBe(0);
    expect(await git(repo.storeDir, ["branch", "--show-current"])).toBe("notes");
  });

  test("init stores no config or other files on the plans branch", async () => {
    await using repo = await createRepo();

    await apl(repo.dir, ["init"]);

    expect(await git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe("");
  });

  test("init moves files from an existing .apl directory into doc storage", async () => {
    await using repo = await createRepo();
    await Bun.write(join(repo.storeDir, "notes.md"), "my notes");

    const result = await apl(repo.dir, ["init"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Moved 1 file(s)");
    expect((await apl(repo.dir, ["show", "notes.md", "--raw"])).stdout).toBe("my notes");
  });

  test("init without a choice takes in files, and publishes them only once a remote is chosen", async () => {
    await using remote = await createRemote();
    await using repo = await createRepo();
    await addOrigin(repo, remote);
    await Bun.write(join(repo.storeDir, ".env"), "secret");

    await apl(repo.dir, ["init"]);
    await apl(repo.dir, ["hook", "stop"]);

    expect(await git(remote.dir, ["branch", "--list"])).toBe("");
    await apl(repo.dir, ["init", "--remote", "origin"]);
    await apl(repo.dir, ["sync"]);
    expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(".env");
  });

  test(
    "init leaves an existing .apl directory alone when its files differ from the docs branch",
    async () => {
      await using repo = await createRepo();
      await using remote = await createRemote();
      await addOrigin(repo, remote);
      await using teammate = await createInitializedRepo();
      await addOrigin(teammate, remote);
      await addPlan(teammate, "plan.md", "# Stored\n");
      await apl(teammate.dir, ["sync"]);
      await Bun.write(join(repo.storeDir, "plan.md"), "# Stray\n");

      const result = await apl(repo.dir, ["init"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("differ from the store's copies: plan.md");
      expect(await Bun.file(join(repo.storeDir, "plan.md")).text()).toBe("# Stray\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("init explains how to free a docs branch that another worktree has checked out", async () => {
    await using repo = await createRepo();
    await using elsewhere = await createTempDir();
    await git(repo.dir, ["worktree", "add", "-b", "apl", join(elsewhere.dir, "old")]);

    const result = await apl(repo.dir, ["init"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Branch 'apl' is already checked out at");
    expect(result.stderr).toContain("git worktree remove");
  });

  test("init --remote refuses a remote that doesn't exist and says how to add it", async () => {
    await using repo = await createRepo();

    const result = await apl(repo.dir, ["init", "--remote", "mine"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Remote 'mine' does not exist");
    expect(result.stderr).toContain("git remote add mine <url>");
    expect(await git(repo.dir, ["branch", "--list", "apl"])).toBe("");
  });

  test(
    "init changes nothing while the remote can't be reached",
    async () => {
      await using repo = await createRepo();
      await using remote = await createRemote();
      await addOrigin(repo, remote);
      await rename(remote.dir, `${remote.dir}-away`);

      const result = await apl(repo.dir, ["init", "--remote", "origin"]);

      await rename(`${remote.dir}-away`, remote.dir);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Can't tell whether 'origin' already has docs");
      expect(await git(repo.dir, ["branch", "--list", "apl"])).toBe("");
      expect(await Bun.file(join(repo.dir, ".git", "agent-plan", "config.json")).exists()).toBe(
        false,
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("init refuses --local together with --remote", async () => {
    await using repo = await createRepo();
    await using remote = await createRemote();
    await addOrigin(repo, remote);

    const result = await apl(repo.dir, ["init", "--local", "--remote", "origin"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("either --local or --remote");
  });

  test("init outside a git repo fails with an explanation", async () => {
    await using temp = await createTempDir();

    const result = await apl(temp.dir, ["init"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Not a git repository");
  });
});

describe("commands in a repo without docs", () => {
  test.each([
    { args: ["ls"] },
    { args: ["show", "plan.md"] },
    { args: ["log"] },
    { args: ["diff"] },
    { args: ["sync"] },
  ])("apl $args fails and says how to start", async ({ args }) => {
    await using repo = await createRepo();
    await Bun.write(join(repo.dir, "plan.md"), "# Plan\n");

    const result = await apl(repo.dir, args);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("'apl new' creates the first one");
  });
});
