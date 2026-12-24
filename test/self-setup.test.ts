import { describe, expect, test } from "bun:test";
import { mkdir, rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  apl,
  type CommandResult,
  commitCode,
  createInitializedRepo,
  createRemote,
  createRepo,
  createSecondaryCheckout,
  createSilentOrigin,
  createTempDir,
  git,
  hangOrigin,
  hasEnded,
  holdStoreLock,
  type Repo,
  run,
  type TempDir,
  waitForContent,
  writeScript,
} from "./harness";

const PLUGIN_HOOKS_DIR = join(import.meta.dir, "..", "plugins", "agent-plan", "hooks");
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

/** Ages what a session start remembers about a remote that didn't answer, past its 10 minutes. */
async function forgetNoAnswer(repo: Repo): Promise<void> {
  const earlier = new Date(Date.now() - 11 * 60 * 1000);
  await utimes(join(repo.dir, ".git", "agent-plan", "remote-not-answering"), earlier, earlier);
}

function docsBranch(repo: Repo): Promise<string> {
  return git(repo.dir, ["branch", "--list", "apl"]);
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
    "a session in the folder above several clones sets up and publishes those with docs",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using unreachable = await createRemote();
      await using temp = await createTempDir();
      const shop = join(temp.dir, "shop");
      for (const name of ["broken", "shop"]) {
        await git(temp.dir, ["clone", "-b", "main", remote.dir, join(temp.dir, name)]);
      }
      await Bun.write(join(temp.dir, "broken", ".apl", "draft.md"), "# Draft\n");
      await git(temp.dir, ["init", join(temp.dir, "without-docs")]);

      const started = await startSession(temp.dir);

      expect(started.stdout).toStartWith("In broken/:\napl could not set itself up");
      expect(started.stdout).toEndWith(`In shop/:\n${SET_UP_LINE}${SESSION_OUTPUT}`);
      expect(started.stdout).not.toContain("without-docs");

      await git(join(temp.dir, "broken"), ["fetch", "origin", "apl:apl"]);
      await git(join(temp.dir, "broken"), [
        "remote",
        "set-url",
        "origin",
        `${unreachable.dir}-gone`,
      ]);
      await rm(join(temp.dir, "broken", ".apl"), { recursive: true });
      await apl(join(temp.dir, "broken"), ["new", "plan", "unpublished"]);
      await apl(shop, ["new", "plan", "published"]);

      const stopped = await apl(temp.dir, ["hook", "stop"]);

      expect(stopped.exitCode).toBe(2);
      expect(stopped.stderr).toContain("broken: apl could not publish doc edits");
      expect(await git(remote.dir, ["ls-tree", "-r", "--name-only", "apl"])).toContain(
        "plan/published.md",
      );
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
        // A session that finds the lock busy goes on with what is there by then.
        expect(SESSION_OUTPUT).toStartWith(result.stdout.replace(SET_UP_LINE, ""));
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
      // A URL can hold a token.
      expect(await Bun.file(memory).text()).not.toContain(remote.dir);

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
      const log = await hangOrigin(repo, temp);

      const result = await startSession(repo.dir, { GIT_TERMINAL_PROMPT: "1" });

      expect(result).toEqual(NOTHING);
      const call = await Bun.file(log).text();
      expect(call).toContain("prompt=0 -o BatchMode=yes");
      expect(await hasEnded(Number.parseInt(call, 10))).toBe(true);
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

  test.each(["main", "current", "another"] as const)(
    "files already in the %s checkout's .apl/ stop the set-up until someone runs apl init",
    async (place) => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using main = await createRepoWithOrigin(remote);
      await using current = await createSecondaryCheckout(main);
      await using another = await createSecondaryCheckout(main);
      const { dir, storeDir } = { main, current, another }[place];
      const draft = join(storeDir, "plan", "draft.md");
      await Bun.write(draft, "# Draft\n");

      const refused = await startSession(current.dir);

      expect(refused).toMatchObject({ exitCode: 0, stderr: "" });
      expect(refused.stdout).toContain(`${storeDir} already has files. Run 'apl init' in ${dir}`);
      expect(await docsBranch(main)).toBe("");
      expect(await Bun.file(draft).exists()).toBe(true);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a file at .apl in a secondary checkout is refused before anything is checked out",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      await using checkout = await createSecondaryCheckout(repo);
      await Bun.write(checkout.storeDir, "in the way");
      const checkouts = join(repo.dir, ".git", "checkouts.log");
      await writeScript(
        join(repo.dir, ".git", "hooks", "post-checkout"),
        `echo ran >> ${checkouts}`,
      );

      const refused = await startSession(checkout.dir);

      expect(refused).toMatchObject({ exitCode: 0, stderr: "" });
      expect(refused.stdout).toContain(`${checkout.storeDir} already exists`);
      expect(await Bun.file(checkouts).exists()).toBe(false);
      expect(await docsBranch(repo)).toBe("");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a set-up that fails after checking out the docs removes them again",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      const hook = join(repo.dir, ".git", "hooks", "post-checkout");
      await writeScript(hook, "exit 1");

      const failed = await startSession(repo.dir);

      expect(failed.exitCode).toBe(0);
      expect(failed.stdout).toContain("could not set itself up");
      expect(await docsBranch(repo)).toBe("");
      expect(await Bun.file(join(repo.storeDir, HANDOFF)).exists()).toBe(false);

      await rm(hook);
      expect((await startSession(repo.dir)).stdout).toBe(SET_UP_LINE + SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a shallow clone of every branch sets itself up and keeps its code shallow",
    async () => {
      await using remote = await createRemote();
      await using author = await createRepoWithOrigin(remote);
      await commitCode(author, "second.txt");
      await git(author.dir, ["push", "origin", "main"]);
      await apl(author.dir, ["init"]);
      await apl(author.dir, ["new", "handoff", "search", "--title", "Search ranking"]);
      await apl(author.dir, ["sync"]);
      await using temp = await createTempDir();
      const clone = join(temp.dir, "clone");
      const url = `file://${remote.dir}`;
      await git(temp.dir, [
        ...["clone", "--depth", "1", "--no-single-branch", "-b", "main", url, clone],
      ]);

      const result = await startSession(clone);

      expect(result.stdout).toBe(SET_UP_LINE + SESSION_OUTPUT);
      expect(await git(clone, ["rev-list", "--count", "main"])).toBe("1");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a set-up whose fetch hangs leaves nothing half done, and apl pull finishes it",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      await using temp = await createTempDir();
      const uploadPack = join(temp.dir, "upload-pack");
      const calls = join(temp.dir, "calls");
      // The first call answers the check for docs; the second is the fetch.
      await writeScript(
        uploadPack,
        `echo call >> ${calls}\n[ $(wc -l < ${calls}) -eq 2 ] && exec sleep 60\nexec git-upload-pack "$@"`,
      );
      await git(repo.dir, ["config", "remote.origin.uploadpack", uploadPack]);

      const result = await startSession(repo.dir, { APL_FETCH_TIMEOUT_MS: "3000" });

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("took longer than");
      expect(result.stdout).toContain(`Run 'apl pull' in ${repo.dir} to finish.`);
      expect(await docsBranch(repo)).toBe("");
      expect(await Bun.file(join(repo.dir, ".git", "agent-plan", "config.json")).exists()).toBe(
        false,
      );

      expect((await apl(repo.dir, ["pull"])).exitCode).toBe(0);
      expect((await startSession(repo.dir)).stdout).toBe(SESSION_OUTPUT);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a session told to stop ends the ssh process it is waiting for",
    async () => {
      await using repo = await createRepo();
      await using temp = await createTempDir();
      const log = await hangOrigin(repo, temp);

      const result = await run(
        [
          "sh",
          "-c",
          `apl hook session-start & until [ -s ${log} ]; do sleep 0.1; done; kill -TERM $!; wait $!`,
        ],
        repo.dir,
      );

      expect(result.exitCode).toBe(128 + 15);
      expect(await hasEnded(Number.parseInt(await waitForContent(log), 10))).toBe(true);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([{ setUp: true }, { setUp: false }])(
    "a session doesn't wait for a busy store lock, set up: $setUp",
    async ({ setUp }) => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using repo = await createRepoWithOrigin(remote);
      if (setUp) await startSession(repo.dir);
      const release = await holdStoreLock(repo);

      const result = await startSession(repo.dir);

      await release();
      expect(result).toEqual({ ...NOTHING, stdout: setUp ? SESSION_OUTPUT : "" });
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "apl init waits while a session is setting the clone up",
    async () => {
      await using repo = await createRepo();
      const release = await holdStoreLock(repo);

      const init = apl(repo.dir, ["init"]);
      await Bun.sleep(1_000);
      const branchWhileHeld = await docsBranch(repo);
      await release();

      expect((await init).exitCode).toBe(0);
      expect(branchWhileHeld).toBe("");
      expect(await docsBranch(repo)).toContain("apl");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a post-checkout hook that runs apl init doesn't wait for the init that triggered it",
    async () => {
      await using repo = await createRepo();
      const log = join(repo.dir, ".git", "hook.log");
      await writeScript(
        join(repo.dir, ".git", "hooks", "post-checkout"),
        `apl init >> ${log} 2>&1`,
      );

      const result = await apl(repo.dir, ["init"]);

      expect(result.exitCode).toBe(0);
      expect(await Bun.file(log).text()).toContain("already initialized");
      expect((await apl(repo.dir, ["new", "plan", "after"])).exitCode).toBe(0);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a branch of code that is also named apl is not taken for docs, which is remembered",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepoWithOrigin(remote);
      await git(repo.dir, ["push", "origin", "HEAD:refs/heads/apl"]);

      expect(await startSession(repo.dir)).toEqual(NOTHING);

      expect(await docsBranch(repo)).toBe("");

      await git(repo.dir, ["push", "origin", "--delete", "apl"]);
      await publishDocs(remote);
      expect(await startSession(repo.dir)).toEqual(NOTHING);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test.each([
    ["hooks.json", "SessionStart"],
    ["hooks.json", "Stop"],
    ["codex-hooks.json", "SessionStart"],
    ["codex-hooks.json", "Stop"],
  ])(
    "the plugin's %s runs apl at %s except in a directory that was deleted",
    async (file, event) => {
      await using temp = await createTempDir();
      const { hooks } = await Bun.file(join(PLUGIN_HOOKS_DIR, file)).json();
      const { command } = hooks[event][0].hooks[0];

      // The compiled binary fails in such a directory before it reaches our code.
      await writeScript(join(temp.dir, "apl"), "echo it ran; exit 1");
      const env = { PATH: `${temp.dir}:${process.env.PATH}` };

      const inDirectory = await run(["sh", "-c", command], temp.dir, { env });
      const result = await run(
        ["sh", "-c", 'mkdir gone && cd gone && rmdir ../gone && exec sh -c "$1"', "sh", command],
        temp.dir,
        { env },
      );

      expect(inDirectory.exitCode).toBe(1);
      expect(result).toMatchObject({ exitCode: 0, stdout: "" });
    },
  );

  test(
    "docs that can't be read are reported in the session's context",
    async () => {
      await using repo = await createInitializedRepo();
      await Bun.write(join(repo.storeDir, "config.json"), "{");

      const result = await startSession(repo.dir);

      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(result.stdout).toMatch(
        /apl could not read this repo's docs: .*could not parse JSON\n$/,
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("session start while the remote doesn't answer", () => {
  test(
    "a clone with docs waits once, then skips the pull for a while",
    async () => {
      await using repo = await createInitializedRepo();
      using origin = createSilentOrigin();
      await git(repo.dir, ["remote", "add", "origin", origin.url]);
      const started = Date.now();

      const first = await startSession(repo.dir);
      const firstTook = Date.now() - started;
      const second = await startSession(repo.dir);

      expect(first.stdout).toStartWith("apl could not pull teammates' doc changes: fetch failed");
      expect(firstTook).toBeLessThan(10_000);
      expect(second.stdout).toBe(`${SESSION_OUTPUT.split("\n")[0]}\n`);
      expect(origin.connections()).toBe(1);

      await forgetNoAnswer(repo);
      await startSession(repo.dir, { APL_FETCH_TIMEOUT_MS: "500" });
      expect(origin.connections()).toBe(2);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a new clone asks once, then not for a while",
    async () => {
      await using repo = await createRepo();
      using origin = createSilentOrigin();
      await git(repo.dir, ["remote", "add", "origin", origin.url]);
      const env = { APL_FETCH_TIMEOUT_MS: "500" };

      expect(await startSession(repo.dir, env)).toEqual(NOTHING);
      expect(await startSession(repo.dir, env)).toEqual(NOTHING);

      expect(origin.connections()).toBe(1);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "a remote that refuses to authenticate is asked again, and reported again",
    async () => {
      await using repo = await createInitializedRepo();
      using server = Bun.serve({
        port: 0,
        fetch: () => new Response("", { status: 401, headers: { "WWW-Authenticate": "Basic" } }),
      });
      await git(repo.dir, ["remote", "add", "origin", `http://127.0.0.1:${server.port}/r.git`]);
      const env = { no_proxy: "127.0.0.1" };

      await startSession(repo.dir, env);
      const second = await startSession(repo.dir, env);

      expect(second.stdout).toStartWith("apl could not pull teammates' doc changes");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a session in the folder above several clones", () => {
  async function createFolder(remote: TempDir, names: string[]): Promise<TempDir> {
    const folder = await createTempDir();
    for (const name of names) {
      await git(folder.dir, ["clone", "-b", "main", remote.dir, join(folder.dir, name)]);
    }
    return folder;
  }

  test(
    "a clone whose docs can't be read doesn't hide the others' context",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using folder = await createFolder(remote, ["broken", "shop"]);
      await startSession(folder.dir);
      await Bun.write(join(folder.dir, "broken", ".apl", "config.json"), "{");

      const result = await startSession(folder.dir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/^In broken\/:\n(.*\n)*apl could not read this repo's docs: /);
      expect(result.stdout).toEndWith(`In shop/:\n${SESSION_OUTPUT}`);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "each clone's origin is reached with that clone's own ssh command",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using folder = await createTempDir();
      const log = join(folder.dir, "log");
      for (const name of ["one", "two"]) {
        const ssh = join(folder.dir, `ssh-${name}`);
        await writeScript(ssh, `echo ${name} >> ${log}\nexec git-upload-pack ${remote.dir}`);
        const clone = join(folder.dir, name);
        await git(folder.dir, ["init", clone]);
        await git(clone, ["remote", "add", "origin", "ssh://git@example.com/repo.git"]);
        await git(clone, ["config", "core.sshCommand", ssh]);
        await git(clone, ["config", "ssh.variant", "ssh"]);
      }

      const result = await startSession(folder.dir);

      expect(result.stdout.split(SET_UP_LINE)).toHaveLength(3);
      // The check and the set-up.
      const used = (await Bun.file(log).text()).trim().split("\n");
      expect(used.sort()).toEqual(["one", "one", "two", "two"]);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "clones with docs are pulled at the same time, and printed in order",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      const names = ["a", "b", "c"];
      await using folder = await createFolder(remote, names);
      await startSession(folder.dir);
      await using temp = await createTempDir();
      const uploadPack = join(temp.dir, "upload-pack");
      const calls = join(temp.dir, "calls");
      // Answers nobody until every clone is asking.
      await writeScript(
        uploadPack,
        `echo call >> ${calls}\nwhile [ $(wc -l < ${calls}) -lt ${names.length} ]; do sleep 0.05; done\nexec git-upload-pack "$@"`,
      );
      for (const name of names) {
        await git(join(folder.dir, name), ["config", "remote.origin.uploadpack", uploadPack]);
      }

      const result = await startSession(folder.dir, { APL_FETCH_TIMEOUT_MS: "4000" });

      expect(result.stdout).toBe(names.map((name) => `In ${name}/:\n${SESSION_OUTPUT}`).join(""));
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test("origins that hang share one time limit", async () => {
    await using folder = await createTempDir();
    const ssh = join(folder.dir, "ssh");
    await writeScript(ssh, "exec sleep 60");
    for (const name of ["a", "b", "c", "d"]) {
      const clone = join(folder.dir, name);
      await git(folder.dir, ["init", clone]);
      await git(clone, ["remote", "add", "origin", "ssh://git@example.com/repo.git"]);
      await git(clone, ["config", "core.sshCommand", ssh]);
      await git(clone, ["config", "ssh.variant", "ssh"]);
    }
    const started = Date.now();

    expect(await startSession(folder.dir)).toEqual(NOTHING);

    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);

  test(
    "worktrees of one repo show its docs once, and each branch's linked docs",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using folder = await createFolder(remote, ["app"]);
      const app = join(folder.dir, "app");
      await git(app, ["worktree", "add", "-b", "feature", join(folder.dir, "app-feature")]);
      await apl(app, ["init"]);
      await apl(app, ["link", HANDOFF, "--branch", "feature"]);

      const result = await startSession(folder.dir);

      expect(result.stdout).toBe(
        `In app/:\n${SESSION_OUTPUT}In app-feature/:\n` +
          `Docs linked to this branch (read them with \`apl show --branch\`):\n- ${HANDOFF}: Search ranking\n`,
      );
    },
    REMOTE_TEST_TIMEOUT_MS,
  );

  test(
    "up to ten clones are looked at, and more than that are left alone",
    async () => {
      await using remote = await createRemote();
      await publishDocs(remote);
      await using folder = await createFolder(remote, ["app"]);
      const addClone = (name: string) => git(folder.dir, ["init", join(folder.dir, name)]);
      for (let i = 1; i < 10; i++) await addClone(`other-${i}`);

      const ten = await startSession(folder.dir);
      await addClone("other-10");
      const eleven = await startSession(folder.dir);

      expect(ten.stdout).toBe(`In app/:\n${SET_UP_LINE}${SESSION_OUTPUT}`);
      expect(eleven).toEqual(NOTHING);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("a store that git did not finish", () => {
  test(
    "a sync after git was killed in the checkout restores the docs, and keeps what was written since",
    async () => {
      await using remote = await createRemote();
      await using repo = await createInitializedRepo();
      await addOrigin(repo, remote);
      const files = { "plan/a.md": "# Whole\n", "plan/b.md": "# Cut off\n", "plan/c.md": "# C\n" };
      for (const [file, text] of Object.entries(files)) {
        await Bun.write(join(repo.storeDir, file), text);
      }
      await apl(repo.dir, ["sync"]);
      const gitDir = await git(repo.storeDir, ["rev-parse", "--absolute-git-dir"]);
      await rename(join(gitDir, "index"), join(gitDir, "index.lock"));
      await rm(join(repo.storeDir, "plan/a.md"));
      await Bun.write(join(repo.storeDir, "plan/b.md"), "# Cu");
      await Bun.write(join(repo.storeDir, "plan/c.md"), "# Edited\n");
      await Bun.write(join(repo.storeDir, "plan/new.md"), "# New\n");

      const result = await apl(repo.dir, ["sync"]);

      expect(result.exitCode).toBe(0);
      const published = async (file: string) =>
        `${await git(remote.dir, ["show", `apl:${file}`])}\n`;
      expect(await published("plan/a.md")).toBe(files["plan/a.md"]);
      expect(await published("plan/b.md")).toBe(files["plan/b.md"]);
      expect(await published("plan/c.md")).toBe("# Edited\n");
      expect(await published("plan/new.md")).toBe("# New\n");
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});
