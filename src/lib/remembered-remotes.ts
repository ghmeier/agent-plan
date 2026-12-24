import { createHash } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { readTextIfExists } from "./fs";
import { execGit } from "./git";
import { getGitCommonDir } from "./paths";

/** What a session start found out about a remote, and how long it goes by that. */
const REMEMBER_MS = {
  "origin-without-docs": 24 * 60 * 60 * 1000,
  "remote-not-answering": 10 * 60 * 1000,
};

export type Finding = keyof typeof REMEMBER_MS;

export async function isRemembered(
  repoRoot: string,
  remote: string,
  finding: Finding,
): Promise<boolean> {
  const memory = await getMemoryPath(repoRoot, finding);
  if ((await readTextIfExists(memory)) !== (await remoteId(repoRoot, remote))) return false;
  const { mtimeMs } = await stat(memory);
  return Date.now() - mtimeMs < REMEMBER_MS[finding];
}

export async function remember(repoRoot: string, remote: string, finding: Finding): Promise<void> {
  const memory = await getMemoryPath(repoRoot, finding);
  await mkdir(path.dirname(memory), { recursive: true });
  await writeFile(memory, await remoteId(repoRoot, remote));
}

/** Hashed because the URL can hold a token. Read from config because `git remote get-url` can add one. */
async function remoteId(repoRoot: string, remote: string): Promise<string> {
  const url = await execGit(["config", "--get", `remote.${remote}.url`], repoRoot);
  return createHash("sha256").update(url).digest("hex");
}

async function getMemoryPath(repoRoot: string, finding: Finding): Promise<string> {
  return path.join(await getGitCommonDir(repoRoot), "agent-plan", finding);
}
