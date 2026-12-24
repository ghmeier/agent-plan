import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getGitCommonDir } from "./paths";

async function reportedFailuresDir(repoRoot: string): Promise<string> {
  return path.join(await getGitCommonDir(repoRoot), "agent-plan", "reported-failures");
}

export async function markReported(
  repoRoot: string,
  sessionId: string,
  fingerprint: string,
): Promise<"new" | "already-reported"> {
  const dir = await reportedFailuresDir(repoRoot);
  await mkdir(dir, { recursive: true });
  const name = createHash("sha256")
    .update(JSON.stringify([sessionId, fingerprint]))
    .digest("hex");
  try {
    await writeFile(path.join(dir, name), "", { flag: "wx" });
    return "new";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return "already-reported";
    throw err;
  }
}

export async function clearReportedFailures(repoRoot: string): Promise<void> {
  await rm(await reportedFailuresDir(repoRoot), { recursive: true, force: true });
}
