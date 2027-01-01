import { expect, test } from "bun:test";
import { join } from "node:path";
import { apl, createInitializedRepo, createTempDir, git } from "./harness";

test("Antigravity uses the workspace in its payload for context and sync", async () => {
  await using repo = await createInitializedRepo();
  await using elsewhere = await createTempDir();
  const hook = (hookEventName: string) =>
    apl(elsewhere.dir, ["hook", "antigravity"], {
      stdin: JSON.stringify({ cwd: repo.dir, conversationId: "one", hookEventName }),
    });
  const start = await hook("SessionStart");
  expect(start.exitCode).toBe(0);
  expect(JSON.parse(start.stdout).injectSteps[0].userMessage).toContain("Load the apl skill");
  await Bun.write(join(repo.storeDir, "example.md"), "hello\n");
  const stop = await hook("Stop");
  expect(stop.exitCode).toBe(0);
  expect(JSON.parse(stop.stdout)).toEqual({});
  expect(await git(repo.storeDir, ["show", "HEAD:example.md"])).toBe("hello");
});
