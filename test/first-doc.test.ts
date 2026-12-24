import { describe, expect, test } from "bun:test";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  addPlan,
  apl,
  createInitializedRepo,
  createRemote,
  createRepo,
  git,
} from "./harness";

const REMOTE_TEST_TIMEOUT_MS = 20_000;

function localBranch(dir: string): Promise<string> {
  return git(dir, ["branch", "--list", "apl"]);
}

describe("the first doc of a repo that was never set up", () => {
  test.each([
    { args: ["new", "plan", "billing", "--json"], doc: "plan/billing.md" },
    { args: ["add", "notes.md"], doc: "notes.md" },
  ])(
    "apl $args creates the docs branch, and sync publishes it",
    async ({ args, doc }) => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

      const result = await apl(repo.dir, args);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Created branch");
      expect(result.stderr).toContain("Created branch 'apl'");
      expect(await git(remote.dir, ["branch", "--list", "apl"])).toBe("");
      await apl(repo.dir, ["sync"]);
      expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(doc);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "it joins the docs origin already has",
    async () => {
      await using remote = await createRemote();
      await using teammate = await createInitializedRepo();
      await addOrigin(teammate, remote);
      await addPlan(teammate, "plan/search.md", "# Search\n");
      await apl(teammate.dir, ["sync"]);
      await using repo = await createRepo();
      await addOrigin(repo, remote);

      const result = await apl(repo.dir, ["new", "plan", "billing"]);

      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await git(repo.dir, ["rev-parse", "apl"])).toBe(
        await git(remote.dir, ["rev-parse", "apl"]),
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "it isn't created while origin can't be reached",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await rename(remote.dir, `${remote.dir}-away`);

      const result = await apl(repo.dir, ["new", "plan", "billing"]);

      await rename(`${remote.dir}-away`, remote.dir);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Can't tell whether 'origin' already has docs");
      expect(await localBranch(repo.dir)).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "it isn't stored in a branch of code that is also named apl",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await git(repo.dir, ["push", "origin", "HEAD:refs/heads/apl"]);

      const result = await apl(repo.dir, ["new", "plan", "billing"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("wasn't created by apl");
      expect(await localBranch(repo.dir)).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([
    { args: ["new", "plna", "billing"] },
    { args: ["new", "plan", "../billing"] },
    { args: ["add", "missing.md"] },
    { args: ["add", "--type", "plna", "notes.md"] },
  ])("a mistaken apl $args leaves no branch behind", async ({ args }) => {
    await using repo = await createRepo();
    await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

    const result = await apl(repo.dir, args);

    expect(result.exitCode).toBe(1);
    expect(await localBranch(repo.dir)).toBe("");
  });
});
