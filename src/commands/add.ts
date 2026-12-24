import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { type DocType, findType, readDocTypes } from "../lib/doc-types";
import { AgentPlanError, FileNotFoundError } from "../lib/errors";
import { ensureStoreForNewDoc } from "../lib/first-doc";
import { stampTimestamps } from "../lib/frontmatter";
import { readTextIfExists } from "../lib/fs";
import { assertCanCommit, execGit, runGit, SKIP_CODE_HOOKS } from "../lib/git";
import { withStoreLock } from "../lib/lock";
import { info, success } from "../lib/output";
import { findRepoRoot, resolvePlanPath } from "../lib/paths";
import { assertNoOperationInProgress } from "../lib/worktree";

export interface AddOptions {
  message?: string;
  cwd?: string;
  /** Stores each file under this type's directory, in front of its usual path. */
  type?: string;
}

/**
 * Copies one or more files into `.apl/` at their repo-relative paths,
 * stamps frontmatter timestamps, then commits from inside the worktree.
 */
export async function addPlans(files: string[], options: AddOptions = {}): Promise<void> {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = await findRepoRoot(cwd);
  const config = await readConfig(repoRoot);

  // Everything that can be wrong with the request is checked before the docs
  // branch is created, so that a mistake doesn't leave an empty one.
  const sources: { absolutePath: string; planPath: string; text: string }[] = [];
  for (const file of files) {
    const absolutePath = path.resolve(cwd, file);
    const text = await readTextIfExists(absolutePath);
    if (text === null) throw new FileNotFoundError(file);
    const planPath = await resolvePlanPath(repoRoot, absolutePath);
    if (planPath.split("/").some((part) => part.toLowerCase() === ".git")) {
      throw new AgentPlanError(`${file} is inside a git directory, which can't be stored as a doc`);
    }
    sources.push({ absolutePath, planPath, text });
  }
  await assertCanCommit(repoRoot);

  const typePrefixFrom = (types: DocType[]) =>
    options.type ? `${findType(types, options.type).name}/` : "";
  const storeDir = await ensureStoreForNewDoc(
    repoRoot,
    config,
    typePrefixFrom,
    sources.map(({ absolutePath }) => absolutePath),
  );
  const typePrefix = typePrefixFrom(await readDocTypes(storeDir));

  await assertNoOperationInProgress(storeDir);

  const planPaths: string[] = [];

  for (const { planPath: usualPath, text } of sources) {
    const planPath = typePrefix + usualPath;
    const destPath = path.join(storeDir, planPath);
    const content = stampTimestamps(text);

    await mkdir(path.dirname(destPath), { recursive: true });
    await writeFile(destPath, content);
    planPaths.push(planPath);
  }

  await execGit(["add", "--", ...planPaths], storeDir);

  const { exitCode: unchanged } = await runGit(
    ["diff", "--cached", "--quiet", "--", ...planPaths],
    storeDir,
  );
  if (unchanged === 0) {
    info("Nothing to commit");
    return;
  }

  const message = options.message ?? `Add ${planPaths.join(", ")}`;
  const commit = await runGit(
    ["commit", SKIP_CODE_HOOKS, "-m", message, "--", ...planPaths],
    storeDir,
  );
  if (commit.exitCode !== 0) {
    // Unstage so a later `apl commit` doesn't sweep these files in under its own message.
    await runGit(["reset", "-q", "--", ...planPaths], storeDir);
    throw new Error(`git commit failed: ${commit.stderr.trim()}`);
  }

  success(`Added ${planPaths.length} file(s)`);
  for (const planPath of planPaths) {
    console.log(`  ${planPath}`);
  }
}

export function registerAdd(program: Command): void {
  program
    .command("add")
    .description("Add file(s) to doc storage")
    .argument("<file>", "file to add")
    .argument("[files...]", "additional files to add")
    .option("-m, --message <msg>", "custom commit message")
    .option("--type <type>", "store the files with this type")
    .action(async (file: string, files: string[], options: { message?: string; type?: string }) => {
      await withStoreLock(await findRepoRoot(), () => addPlans([file, ...files], options));
    });
}
