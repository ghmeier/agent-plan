import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { STORE_CONFIG_FILE, TEMPLATES_DIR } from "./doc-types";
import { AgentPlanError, StorePathOccupiedError } from "./errors";
import { readText, readTextIfExists } from "./fs";
import { execGit, FINDER_FILE, runGit } from "./git";
import { getStoreDir, getStoreLink, listWorktrees, realpathSafe } from "./paths";
import { isDocPath } from "./plan-files";

/** Refuses when a file sits where the store or this checkout's link to it belongs. */
export async function assertStorePathsFree(repoRoot: string): Promise<void> {
  for (const storePath of await neededPaths(repoRoot)) {
    const existing = await lstat(storePath).catch(() => null);
    if (existing && !existing.isDirectory() && !existing.isSymbolicLink()) {
      throw new StorePathOccupiedError(storePath);
    }
  }
}

/** Refuses when a checkout has any files in `.apl/`. */
export async function assertNoStrayFiles(repoRoot: string): Promise<void> {
  for (const directory of await strayDirectories(repoRoot)) {
    if ((await listFilesRecursive(directory)).length > 0) {
      throw new AgentPlanError(
        `${directory} already has files. Run 'apl init' in ${path.dirname(directory)} to move them into the docs`,
      );
    }
  }
}

const MAX_NAMED_FILES = 5;

/** Whether `file` on the `upstream` branch has the same bytes as the file at `absolutePath`. */
async function isPublished(
  repoRoot: string,
  absolutePath: string,
  upstream: string,
  file: string,
): Promise<boolean> {
  const published = await runGit(
    ["rev-parse", "--verify", "--quiet", `${upstream}:${file}`],
    repoRoot,
  );
  if (published.exitCode !== 0) return false;
  const local = await execGit(["hash-object", "--no-filters", "--", absolutePath], repoRoot);
  return local === published.stdout.trim();
}

/** Docs, and the files that configure them for the whole team. */
function belongsInStore(file: string): boolean {
  const { dir, ext } = path.posix.parse(file);
  return isDocPath(file) || file === STORE_CONFIG_FILE || (dir === TEMPLATES_DIR && ext === ".md");
}

/**
 * Refuses when `directory`, a checkout's `.apl/`, has something other than
 * docs, such as a `.env`. Accepts `requested`, the files the user asked to
 * store, and files that are the same on the docs branch at `docsRef`.
 */
export async function assertOnlyDocsIn(
  repoRoot: string,
  directory: string,
  requested: string[],
  docsRef: string | null,
  { staysLocal = false } = {},
): Promise<void> {
  const requestedPaths = await Promise.all(requested.map(realpathSafe));
  const others: string[] = [];
  for (const file of await listFilesRecursive(directory)) {
    const absolutePath = path.join(directory, file);
    if (requestedPaths.includes(await realpathSafe(absolutePath))) continue;
    const isRegularFile = (await lstat(absolutePath)).isFile();
    if (isRegularFile && belongsInStore(file)) continue;
    if (isRegularFile && docsRef && (await isPublished(repoRoot, absolutePath, docsRef, file))) {
      continue;
    }
    others.push(file);
  }
  if (others.length === 0) return;

  const named = others.sort().slice(0, MAX_NAMED_FILES).join(", ");
  const hidden = others.length - MAX_NAMED_FILES;
  const files = `${named}${hidden > 0 ? ` and ${hidden} more` : ""}`;
  const checkout = path.dirname(directory);
  throw new AgentPlanError(
    staysLocal
      ? `${directory} has files that are not docs: ${files}. Move them somewhere else, or run ` +
          `'apl init --local' in ${checkout} to keep them with the docs in this clone.`
      : `${directory} has files that are not docs, and the next sync would publish them: ` +
          `${files}. Move them somewhere else, or run 'apl init' in ${checkout} to store them ` +
          "with the docs.",
  );
}

/**
 * Applies `assertOnlyDocsIn` to every checkout. Also refuses docs that couldn't
 * be moved into the store, because of another version of them in another
 * checkout or at `upstream`.
 */
export async function assertOnlyDocsStray(
  repoRoot: string,
  requested: string[],
  upstream: string | null,
  options: { staysLocal?: boolean } = {},
): Promise<void> {
  const [storeDir = ""] = await neededPaths(repoRoot);
  for (const directory of await strayDirectories(repoRoot)) {
    await assertOnlyDocsIn(repoRoot, directory, requested, upstream, options);
    const files = await listFilesRecursive(directory);
    await assertNoConflicts(directory, files, async (file) => {
      if (upstream !== null) {
        const stored = await runGit(["show", `${upstream}:${file}`], repoRoot);
        if (stored.exitCode === 0) return stored.stdout;
      }
      return directory === storeDir ? null : readTextIfExists(path.join(storeDir, file));
    });
  }
}

/** The store's path and this checkout's link to it, which are the same in the main checkout. */
async function neededPaths(repoRoot: string): Promise<string[]> {
  return [await getStoreDir(repoRoot), getStoreLink(repoRoot)];
}

/** Every checkout's `.apl` that is a directory of its own. Commands run there move its files into the store. */
async function strayDirectories(repoRoot: string): Promise<string[]> {
  const checkouts = (await listWorktrees(repoRoot)).map((worktree) => getStoreLink(worktree.path));
  const directories: string[] = [];
  for (const candidate of new Set([...(await neededPaths(repoRoot)), ...checkouts])) {
    const existing = await lstat(candidate).catch(() => null);
    if (existing?.isDirectory()) directories.push(candidate);
  }
  return directories;
}

/** Every file below `dir`, except those that `DOCS_PATHSPEC` leaves out. */
export async function listFilesRecursive(dir: string, base = dir): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(fullPath, base)));
    } else if (entry.name !== FINDER_FILE) {
      files.push(path.relative(base, fullPath));
    }
  }
  return files;
}

/**
 * Throws when any of `files` in `strayDir` differs from the store's copy.
 * `readStored` returns the store's content for a file, or null when the
 * store has no such file.
 */
export async function assertNoConflicts(
  strayDir: string,
  files: string[],
  readStored: (file: string) => Promise<string | null>,
): Promise<void> {
  const conflicts: string[] = [];
  for (const file of files) {
    const stored = await readStored(file);
    if (stored === null) continue;
    if (stored !== (await readText(path.join(strayDir, file)))) conflicts.push(file);
  }

  if (conflicts.length > 0) {
    throw new AgentPlanError(
      `${strayDir} is a directory that isn't the docs store, and these files in it ` +
        `differ from the store's copies: ${conflicts.join(", ")}. Move them out of the way, ` +
        "then run the command again.",
    );
  }
}
