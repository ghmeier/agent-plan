import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_CONFIG, type PlanConfig } from "../types";
import { readTextIfExists } from "./fs";
import { getConfigPath, getGitCommonDir } from "./paths";

export async function readConfig(repoRoot: string): Promise<PlanConfig> {
  const gitCommonDir = await getGitCommonDir(repoRoot);
  const filePath = getConfigPath(gitCommonDir);
  const text = await readTextIfExists(filePath);
  if (text === null) return DEFAULT_CONFIG;

  try {
    return { ...DEFAULT_CONFIG, ...(JSON.parse(text) as Partial<PlanConfig>) };
  } catch (cause) {
    throw new Error(`Malformed config at ${filePath}: could not parse JSON`, { cause });
  }
}

export async function writeConfig(repoRoot: string, config: PlanConfig): Promise<void> {
  const gitCommonDir = await getGitCommonDir(repoRoot);
  const filePath = getConfigPath(gitCommonDir);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(config, null, 2));
}
