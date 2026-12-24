import { describe, expect, test } from "bun:test";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  addPlan,
  apl,
  aplInTerminal,
  createInitializedRepo,
  createRemote,
  createRepo,
  createSecondaryCheckout,
  createTempDir,
  git,
  hangOrigin,
  hasEnded,
  holdStoreLock,
  writeScript,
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

  test("a mistaken apl add stores none of its files and leaves no branch behind", async () => {
    await using repo = await createRepo();
    await using elsewhere = await createTempDir();
    const outside = join(elsewhere.dir, "out.md");
    await Bun.write(outside, "# Out\n");
    await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");
    await Bun.write(join(repo.dir, ".git", "zz", "a.md"), "# Inside\n");

    for (const files of [[outside], ["notes.md", outside], [".git/zz/a.md"]]) {
      const result = await apl(repo.dir, ["add", ...files]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).not.toContain("Created branch");
      expect(await localBranch(repo.dir)).toBe("");
    }
  });

  test("a file in the place of .apl is refused without leaving a branch behind", async () => {
    await using repo = await createRepo();
    await using checkout = await createSecondaryCheckout(repo);
    await Bun.write(checkout.storeDir, "in the way");
    const checkouts = join(repo.dir, ".git", "checkouts.log");
    await writeScript(join(repo.dir, ".git", "hooks", "post-checkout"), `echo ran >> ${checkouts}`);

    const result = await apl(checkout.dir, ["new", "plan", "billing"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`${checkout.storeDir} already exists`);
    expect(await localBranch(repo.dir)).toBe("");
    expect(await Bun.file(checkouts).exists()).toBe(false);
  });

  test("a checkout of the new branch that fails is undone, and docs in .apl/ stay", async () => {
    await using repo = await createRepo();
    const draft = join(repo.storeDir, "plan", "draft.md");
    await Bun.write(draft, "# Draft\n");
    const hook = join(repo.dir, ".git", "hooks", "post-checkout");
    await writeScript(hook, "exit 1");

    const failed = await apl(repo.dir, ["new", "plan", "billing"]);

    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).not.toContain("Created branch");
    expect(await localBranch(repo.dir)).toBe("");
    expect(await Bun.file(draft).text()).toBe("# Draft\n");
    expect(await readdir(join(repo.dir, ".git", "agent-plan"))).toEqual([]);

    await rm(hook);
    expect((await apl(repo.dir, ["new", "plan", "billing"])).exitCode).toBe(0);
    expect(await Bun.file(draft).exists()).toBe(true);
  });

  test("two checkouts with different versions of a doc are refused before either is moved", async () => {
    await using repo = await createRepo();
    await using checkout = await createSecondaryCheckout(repo);
    await Bun.write(join(repo.storeDir, "plan.md"), "# One\n");
    await Bun.write(join(checkout.storeDir, "plan.md"), "# Two\n");

    const result = await apl(checkout.dir, ["new", "plan", "billing"]);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("differ from the store's copies: plan.md");
    expect(await localBranch(repo.dir)).toBe("");
  });

  test.each([{ originHasDocs: false }, { originHasDocs: true }])(
    "files in .apl/ that aren't docs are refused, and docs are taken in: $originHasDocs",
    async ({ originHasDocs }) => {
      await using remote = await createRemote();
      if (originHasDocs) {
        await using teammate = await createInitializedRepo();
        await addOrigin(teammate, remote);
        await apl(teammate.dir, ["sync"]);
      }
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await using checkout = await createSecondaryCheckout(repo);
      await Bun.write(join(repo.storeDir, "plan", "draft.md"), "# Draft\n");

      for (const dir of [repo.storeDir, checkout.storeDir]) {
        for (const file of [".env", "keys/id_rsa", ".secret/a.md"]) {
          await Bun.write(join(dir, file), "secret");
        }

        const refused = await apl(repo.dir, ["new", "plan", "billing"]);

        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(
          `${dir} has files that are not docs, and the next sync would publish them: ` +
            ".env, .secret/a.md, keys/id_rsa. ",
        );
        expect(await localBranch(repo.dir)).toBe("");
        for (const file of [".env", "keys", ".secret"]) {
          await rm(join(dir, file), { recursive: true });
        }
      }
      expect((await apl(repo.dir, ["new", "plan", "billing"])).exitCode).toBe(0);
      expect((await apl(repo.dir, ["ls", "--short"])).stdout).toContain("plan/draft.md");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("apl add of a file inside .apl/ allows that file but not its neighbours", async () => {
    await using repo = await createRepo();
    await Bun.write(join(repo.storeDir, "data.json"), "{}\n");
    await Bun.write(join(repo.storeDir, ".env"), "secret");

    const refused = await apl(repo.dir, ["add", ".apl/data.json"]);

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("would publish them: .env. ");
    await rm(join(repo.storeDir, ".env"));
    expect((await apl(repo.dir, ["add", ".apl/data.json"])).exitCode).toBe(0);
    expect(await git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe("data.json");
  });

  test(
    "apl new waits for an apl init --local that is running, and keeps its choice",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      const release = await holdStoreLock(repo);

      const waiting = apl(repo.dir, ["new", "plan", "billing"]);
      await Bun.sleep(1_000);
      const branchWhileHeld = await localBranch(repo.dir);
      // As a child of the lock's holder, this init doesn't wait for it.
      await apl(repo.dir, ["init", "--local", "--branch", "notes"], {
        env: { APL_LOCK_HOLDER: String(process.pid) },
      });
      await release();

      expect(branchWhileHeld).toBe("");
      expect((await waiting).exitCode).toBe(0);
      expect((await apl(repo.dir, ["sync"])).stdout).toContain("Docs are local to this repo");
      expect(await git(remote.dir, ["branch", "--list"])).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("it saves where the docs are, so that the clone counts as set up", async () => {
    await using repo = await createRepo();

    await apl(repo.dir, ["new", "plan", "billing"]);

    expect(await Bun.file(join(repo.dir, ".git", "agent-plan", "config.json")).json()).toEqual({
      branch: "apl",
      remote: "origin",
    });
  });

  test.each([{ args: ["new", "plan", "billing"] }, { args: ["add", "notes.md"] }])(
    "apl $args gives up on an origin that hangs, without asking anything",
    async ({ args }) => {
      await using repo = await createRepo();
      await using temp = await createTempDir();
      const log = await hangOrigin(repo, temp);
      await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

      const result = await apl(repo.dir, args, {
        env: { APL_FETCH_TIMEOUT_MS: "2000", GIT_TERMINAL_PROMPT: "1" },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("git fetch took longer than 2s");
      const call = await Bun.file(log).text();
      expect(call).toContain("prompt=0 -o BatchMode=yes");
      expect(await hasEnded(Number.parseInt(call, 10))).toBe(true);
      expect(await localBranch(repo.dir)).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "in a terminal git may still ask for a password",
    async () => {
      await using repo = await createRepo();
      await using temp = await createTempDir();
      const log = await hangOrigin(repo, temp);

      await aplInTerminal(repo.dir, ["new", "plan", "billing"], "", {
        env: { APL_FETCH_TIMEOUT_MS: "2000", GIT_TERMINAL_PROMPT: "1" },
      });

      const call = await Bun.file(log).text();
      expect(call).toContain("prompt=1");
      expect(call).not.toContain("BatchMode");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "it is created when git speaks another language, also with a name that isn't ASCII",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await using temp = await createTempDir();
      const realGit = Bun.which("git");
      await writeScript(
        join(temp.dir, "git"),
        `if [ "$1" = fetch ] && [ "$LC_ALL" != C ]; then echo "Konnte Remote-Referenz nicht finden" >&2; exit 128; fi\nexec ${realGit} "$@"`,
      );
      await Bun.write(join(repo.dir, "café.md"), "# Café\n");

      const result = await apl(repo.dir, ["add", "café.md"], {
        env: { PATH: `${temp.dir}:${process.env.PATH}`, LC_ALL: "de_DE.UTF-8" },
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("café.md");
      expect((await apl(repo.dir, ["ls", "--short"])).stdout).toBe("café.md\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a repo where git has no identity", () => {
  const env = { GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "" };

  test("creating the docs branch says what to set", async () => {
    await using repo = await createRepo();

    for (const args of [["new", "plan", "billing"], ["init"]]) {
      const result = await apl(repo.dir, args, { env });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toStartWith("✗ Git doesn't know who you are");
      expect(result.stderr).toContain("git config --global user.name");
      expect(await localBranch(repo.dir)).toBe("");
    }
  });

  test("apl add leaves nothing uncommitted in the store", async () => {
    await using repo = await createInitializedRepo();
    await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

    const result = await apl(repo.dir, ["add", "notes.md"], { env });

    expect(result.stderr).toStartWith("✗ Git doesn't know who you are");
    expect(await git(repo.storeDir, ["status", "--porcelain"])).toBe("");
  });
});
