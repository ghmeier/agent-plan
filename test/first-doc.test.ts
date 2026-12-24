import { describe, expect, test } from "bun:test";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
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
  type TempDir,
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
    "apl $args creates a docs branch that neither sync nor the stop hook publishes",
    async ({ args, doc }) => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

      const result = await apl(repo.dir, args);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("Created branch");
      expect(result.stderr).toContain("Created branch 'apl'");
      expect(result.stderr).toContain("until they are shared with 'apl share'. Ask the user now");
      expect((await apl(repo.dir, ["hook", "stop"])).exitCode).toBe(0);
      expect((await apl(repo.dir, ["sync"])).stdout).toContain("Docs are local to this repo");
      expect(await git(remote.dir, ["branch", "--list"])).toBe("");
      expect(await git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(doc);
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
          originHasDocs
            ? `${dir} has files that are not docs, and the next sync would publish them: ` +
                ".env, .secret/a.md, keys/id_rsa. "
            : `${dir} has files that are not docs: .env, .secret/a.md, keys/id_rsa. ` +
                "Move them somewhere else, or run 'apl init --local' in ",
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
    expect(refused.stderr).toContain("has files that are not docs: .env. ");
    expect(refused.stderr).not.toContain("next sync");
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

  test("it saves that the docs stay here, and doesn't mention sharing without a remote", async () => {
    await using repo = await createRepo();

    const result = await apl(repo.dir, ["new", "plan", "billing"]);

    expect(result.stderr).toContain("Docs stay in this clone, with no backup.");
    expect(result.stderr).not.toContain("apl share");
    expect(await Bun.file(join(repo.dir, ".git", "agent-plan", "config.json")).json()).toEqual({
      branch: "apl",
      remote: null,
      notChosen: true,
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

describe("sharing docs that started in this clone", () => {
  function savedConfig(dir: string): Promise<{ branch: string; remote: string | null }> {
    return Bun.file(join(dir, ".git", "agent-plan", "config.json")).json();
  }

  /** A teammate who has shared `plan/search.md` on `remote`. */
  async function publishFromTeammate(remote: TempDir) {
    await using teammate = await createInitializedRepo();
    await addOrigin(teammate, remote);
    await addPlan(teammate, "plan/search.md", "# Search\n");
    await apl(teammate.dir, ["sync"]);
  }

  test(
    "apl share publishes them, and the stop hook syncs from then on",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await apl(repo.dir, ["new", "plan", "billing"]);

      const shared = await apl(repo.dir, ["share"]);
      const again = await apl(repo.dir, ["share"]);
      await Bun.write(join(repo.storeDir, "plan", "later.md"), "# Later\n");
      await apl(repo.dir, ["hook", "stop"]);

      expect(shared).toEqual({
        exitCode: 0,
        stderr: "",
        stdout: "✓ Shared these docs with origin, on branch 'apl':\n  plan/billing.md\n",
      });
      expect(again.stdout).toContain("Docs are already shared with origin");
      expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(
        "plan/billing.md\nplan/later.md",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a share that can't reach the remote or push to it leaves the clone unshared",
    async () => {
      await using remote = await createRemote();
      await publishFromTeammate(remote);
      await using repo = await createRepo();
      await apl(repo.dir, ["new", "plan", "billing"]);
      await git(repo.dir, ["remote", "add", "origin", "https://user:secret-token@127.0.0.1:1/r"]);

      const unreachable = await apl(repo.dir, ["share"], { env: { no_proxy: "127.0.0.1" } });
      await git(repo.dir, ["remote", "set-url", "origin", remote.dir]);
      await writeScript(join(remote.dir, "hooks", "pre-receive"), "exit 1");
      const refused = await apl(repo.dir, ["share"]);
      const missing = await apl(repo.dir, ["share", "--remote", "mine"]);

      expect(unreachable.stderr).toStartWith("✗ Docs were not shared. fetch failed");
      expect(unreachable.stderr).not.toContain("secret-token");
      expect(refused.stderr).toStartWith("✗ Docs were not shared. push failed");
      expect(missing.stderr).toContain("Remote 'mine' does not exist");
      expect([unreachable.exitCode, refused.exitCode, missing.exitCode]).toEqual([1, 1, 1]);
      expect(await savedConfig(repo.dir)).toMatchObject({ remote: null });
      // The teammate's doc, fetched before the refused push, is taken out again.
      expect(await git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe("plan/billing.md");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "they are added on top of docs that a teammate shared in the meantime",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await apl(repo.dir, ["new", "plan", "billing"]);
      await publishFromTeammate(remote);

      const result = await apl(repo.dir, ["share"]);

      expect(result.exitCode).toBe(0);
      expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(
        "plan/billing.md\nplan/search.md",
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a conflict with a teammate's doc is reported, and nothing changes",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await Bun.write(join(repo.storeDir, "plan", "search.md"), "# Mine\n");
      await apl(repo.dir, ["new", "plan", "billing"]);
      await publishFromTeammate(remote);

      const result = await apl(repo.dir, ["share"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("conflict with origin/apl in: plan/search.md");
      expect(result.stderr).toContain("then 'apl share' again");
      expect(await savedConfig(repo.dir)).toMatchObject({ remote: null });
      expect(await Bun.file(join(repo.storeDir, "plan", "search.md")).text()).toStartWith("# Mine");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "docs aren't shared onto a branch of code that is also named apl",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await apl(repo.dir, ["new", "plan", "billing"]);
      await addOrigin(repo, remote);
      await git(repo.dir, ["push", "origin", "main:refs/heads/apl"]);
      const code = await git(remote.dir, ["rev-parse", "apl"]);

      const result = await apl(repo.dir, ["share"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("wasn't created by apl");
      expect(await git(remote.dir, ["rev-parse", "apl"])).toBe(code);
      expect(await savedConfig(repo.dir)).toMatchObject({ remote: null });
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "apl share --remote shares with that remote, and names docs that are only in the history",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await git(repo.dir, ["remote", "add", "mine", remote.dir]);
      await apl(repo.dir, ["new", "plan", "old"]);
      await apl(repo.dir, ["commit"]);
      await rm(join(repo.storeDir, "plan", "old.md"));
      await apl(repo.dir, ["new", "plan", "billing"]);

      const result = await apl(repo.dir, ["share", "--remote", "mine"]);

      expect(result.stdout).toBe(
        "✓ Shared these docs with mine, on branch 'apl':\n  plan/billing.md\n" +
          "  plan/old.md (deleted, still in the history)\n",
      );
      expect(await savedConfig(repo.dir)).toEqual({ branch: "apl", remote: "mine" });
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "it says when a teammate's docs can't be taken out again after a failed share",
    async () => {
      await using remote = await createRemote();
      await publishFromTeammate(remote);
      await using repo = await createRepo();
      await apl(repo.dir, ["new", "plan", "billing"]);
      await addOrigin(repo, remote);
      // An edit to the teammate's doc while the push runs, which a reset would lose.
      const doc = join(repo.storeDir, "plan", "search.md");
      await writeScript(join(remote.dir, "hooks", "pre-receive"), `echo edit >> ${doc}\nexit 1`);

      const result = await apl(repo.dir, ["share"]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("are still in this clone, unshared");
      expect(await Bun.file(doc).text()).toContain("edit");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([
    { step: "update-ref", originHasDocs: false },
    { step: "commit-tree", originHasDocs: false },
    { step: "commit-tree", originHasDocs: true },
  ])(
    "a first doc killed at git $step leaves nothing that syncs by itself: $originHasDocs",
    async ({ step, originHasDocs }) => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await using temp = await createTempDir();
      await writeScript(
        join(temp.dir, "git"),
        `if [ "$1" = ${step} ]; then ${Bun.which("git")} "$@"; kill -9 $PPID; fi\n` +
          `exec ${Bun.which("git")} "$@"`,
      );
      const killed = await apl(repo.dir, ["new", "plan", "billing"], {
        env: { PATH: `${temp.dir}:${process.env.PATH}` },
      });
      if (originHasDocs) await publishFromTeammate(remote);

      const retried = await apl(repo.dir, ["new", "plan", "retried"]);
      await apl(repo.dir, ["hook", "stop"]);

      expect(killed.exitCode).not.toBe(0);
      expect(retried.exitCode).toBe(0);
      if (originHasDocs) {
        expect(await savedConfig(repo.dir)).toEqual({ branch: "apl", remote: "origin" });
        expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toContain(
          "plan/retried.md",
        );
      } else {
        expect(await savedConfig(repo.dir)).toMatchObject({ remote: null });
        expect(await git(remote.dir, ["branch", "--list"])).toBe("");
        // Where the branch was already there, the note was for the killed run.
        if (step === "commit-tree") expect(retried.stderr).toContain("Ask the user now");
      }
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([{ choice: ["--local"] }, { choice: ["--remote", "mine"] }])(
    "apl init $choice that is killed after making the branch keeps docs off origin",
    async ({ choice }) => {
      await using remote = await createRemote();
      await using mine = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await git(repo.dir, ["remote", "add", "mine", mine.dir]);
      await using temp = await createTempDir();
      await writeScript(
        join(temp.dir, "git"),
        `if [ "$1" = update-ref ]; then ${Bun.which("git")} "$@"; kill -9 $PPID; fi\n` +
          `exec ${Bun.which("git")} "$@"`,
      );

      const killed = await apl(repo.dir, ["init", ...choice], {
        env: { PATH: `${temp.dir}:${process.env.PATH}` },
      });
      await apl(repo.dir, ["new", "plan", "billing"]);
      await apl(repo.dir, ["hook", "stop"]);

      expect(killed.exitCode).not.toBe(0);
      expect(await git(remote.dir, ["branch", "--list"])).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([{ command: "share" }, { command: "init" }])(
    "apl $command is refused unless it directly follows apl",
    async ({ command }) => {
      await using remote = await createRemote();
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await apl(repo.dir, ["new", "plan", "billing"]);

      const result = await apl(repo.dir, ["--no-color", command]);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(`Put '${command}' right after 'apl'`);
      expect(await savedConfig(repo.dir)).toMatchObject({ remote: null });
    },
  );
});

describe("files that are in .apl/ before the docs branch", () => {
  test.each([
    { reason: "git ignores it", ignored: "wip.md\n", showUntracked: "normal" },
    { reason: "git hides it", ignored: "", showUntracked: "no" },
  ])(
    "a doc that is already in the store survives a failure after that, also when $reason",
    async ({ ignored, showUntracked }) => {
      await using repo = await createRepo();
      await using checkout = await createSecondaryCheckout(repo);
      const wip = join(repo.storeDir, "wip.md");
      await Bun.write(wip, "# Work in progress\n");
      await Bun.write(join(repo.dir, ".git", "info", "exclude"), ignored);
      await git(repo.dir, ["config", "status.showUntrackedFiles", showUntracked]);
      // Runs once the store is checked out, and blocks the other checkout's link to it.
      const hook = join(repo.dir, ".git", "hooks", "post-checkout");
      await writeScript(hook, `touch ${checkout.storeDir}`);

      const failed = await apl(checkout.dir, ["new", "plan", "billing"]);

      expect(failed.exitCode).toBe(1);
      expect(await Bun.file(wip).text()).toBe("# Work in progress\n");
      expect(await localBranch(repo.dir)).toContain("apl");
      expect(await Bun.file(join(repo.dir, ".git", "agent-plan", "config.json")).exists()).toBe(
        true,
      );

      await rm(checkout.storeDir);
      expect((await apl(checkout.dir, ["ls", "--short"])).stdout).toBe("wip.md\n");
    },
  );

  test("they are put back when they can't be moved into the store", async () => {
    await using repo = await createRepo();
    const draft = join(repo.storeDir, "draft.md");
    await Bun.write(draft, "# Draft\n");
    // A directory in the store where the file has to go.
    await writeScript(join(repo.dir, ".git", "hooks", "post-checkout"), "mkdir draft.md");

    const failed = await apl(repo.dir, ["new", "plan", "billing"]);

    expect(failed.exitCode).not.toBe(0);
    expect(await Bun.file(draft).text()).toBe("# Draft\n");
    expect(await localBranch(repo.dir)).toBe("");
    const inGitDir = await readdir(join(repo.dir, ".git"));
    expect(inGitDir.filter((name) => name.startsWith("apl-stray-"))).toEqual([]);
  });

  test(
    "a command that only reads docs doesn't take in files that aren't docs either",
    async () => {
      await using remote = await createRemote();
      await using teammate = await createInitializedRepo();
      await addOrigin(teammate, remote);
      await apl(teammate.dir, ["sync"]);
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await Bun.write(join(repo.storeDir, "creds.json"), "secret");

      const refused = await apl(repo.dir, ["ls"]);

      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("would publish them: creds.json. ");
      expect(await localBranch(repo.dir)).toBe("");
      expect((await apl(repo.dir, ["init"])).exitCode).toBe(0);
      expect(await Bun.file(join(repo.storeDir, "creds.json")).text()).toBe("secret");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a file in the place of .apl leaves no branch behind when a command joins origin's docs",
    async () => {
      await using remote = await createRemote();
      await using teammate = await createInitializedRepo();
      await addOrigin(teammate, remote);
      await apl(teammate.dir, ["sync"]);
      await using repo = await createRepo();
      await addOrigin(repo, remote);
      await Bun.write(repo.storeDir, "in the way");

      const refused = await apl(repo.dir, ["ls"]);

      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(`${repo.storeDir} already exists`);
      expect(await localBranch(repo.dir)).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a file that isn't a doc is accepted only when origin's docs have the same bytes",
    async () => {
      await using remote = await createRemote();
      await using teammate = await createInitializedRepo();
      await addOrigin(teammate, remote);
      // Not valid UTF-8, so both versions decode to the same text.
      const published = new Uint8Array([0xff, 0x00]);
      const changed = new Uint8Array([0xfe, 0x00]);
      await Bun.write(join(teammate.storeDir, "logo.png"), published);
      await apl(teammate.dir, ["sync"]);
      await using repo = await createRepo();
      await addOrigin(repo, remote);

      await Bun.write(join(repo.storeDir, "logo.png"), changed);
      const refused = await apl(repo.dir, ["ls"]);
      await Bun.write(join(repo.storeDir, "logo.png"), published);
      const accepted = await apl(repo.dir, ["ls"]);

      expect(refused.stderr).toContain("would publish them: logo.png. ");
      expect(accepted.exitCode).toBe(0);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("apl's own files are taken in, and the Finder's are neither refused nor published", async () => {
    await using repo = await createRepo();
    await Bun.write(join(repo.storeDir, "config.json"), '{"types": {"adr": {}}}');
    await Bun.write(join(repo.storeDir, ".templates", "adr.md"), "# Decision\n");
    await Bun.write(join(repo.storeDir, ".DS_Store"), "finder");
    await mkdir(join(repo.storeDir, "plan"));
    await Bun.write(join(repo.storeDir, "plan", ".DS_Store"), "finder");
    await Bun.write(join(repo.dir, "notes.md"), "# Notes\n");

    const result = await apl(repo.dir, ["add", "notes.md"]);

    expect(result.exitCode).toBe(0);
    await apl(repo.dir, ["commit"]);
    expect(await git(repo.dir, ["ls-tree", "-r", "--name-only", "apl"])).toBe(
      ".templates/adr.md\nconfig.json\nnotes.md",
    );
    expect(JSON.parse((await apl(repo.dir, ["status", "--json"])).stdout).pending).toEqual([]);
    expect((await apl(repo.dir, ["diff"])).stdout).toContain("No changes");
  });
});

describe("an origin that needs a password, without a terminal", () => {
  test(
    "the environment's GIT_ASKPASS supplies it, but core.askPass isn't run",
    async () => {
      await using repo = await createRepo();
      await using temp = await createTempDir();
      const asked = join(temp.dir, "asked");
      const askpass = join(temp.dir, "askpass");
      await writeScript(askpass, `echo asked >> ${asked}\necho token`);
      // Answers like a git server whose repo has no branches.
      using server = Bun.serve({
        port: 0,
        fetch: (request) =>
          request.headers.has("authorization")
            ? new Response("001e# service=git-upload-pack\n00000000", {
                headers: { "content-type": "application/x-git-upload-pack-advertisement" },
              })
            : new Response("", { status: 401, headers: { "www-authenticate": "Basic" } }),
      });
      await git(repo.dir, ["remote", "add", "origin", `http://127.0.0.1:${server.port}/repo.git`]);
      await git(repo.dir, ["config", "core.askPass", askpass]);
      await git(repo.dir, ["config", "http.proxy", ""]);

      const withoutHelper = await apl(repo.dir, ["new", "plan", "billing"]);
      const askedWithoutHelper = await Bun.file(asked).exists();
      const withHelper = await apl(repo.dir, ["new", "plan", "billing"], {
        env: { GIT_ASKPASS: askpass },
      });

      expect(withoutHelper.exitCode).toBe(1);
      expect(askedWithoutHelper).toBe(false);
      expect(withHelper).toMatchObject({ exitCode: 0 });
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
