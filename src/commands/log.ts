import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { docPathForLookup } from "../lib/links";
import { type Note, readNotes } from "../lib/notes";
import { colors, hint, info } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import { ensureStore } from "../lib/worktree";
import { parseLimit } from "./ls";

const DEFAULT_LIMIT = 20;

export interface LogOptions {
  limit?: number;
  since?: string;
  json?: boolean;
}

/** Parses a `--since` value: a date such as 2026-11-07, or a full timestamp. */
function parseSince(value: string): number {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    throw new AgentPlanError(`--since must be a date like 2026-11-07, got "${value}".`);
  }
  return time;
}

/**
 * The notes about one doc, or about every doc, newest first. A doc that has
 * since been deleted still has its notes, so a missing file is not an error.
 */
export async function listNotes(
  docInput: string | undefined,
  options: LogOptions = {},
): Promise<Note[]> {
  const since = options.since === undefined ? undefined : parseSince(options.since);
  const repoRoot = await findRepoRoot();
  const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
  const doc = docInput === undefined ? undefined : await docPathForLookup(storeDir, docInput);

  const all = (await readNotes(storeDir)).filter(
    (note) =>
      (doc === undefined || note.doc === doc) &&
      (since === undefined || Date.parse(note.date) >= since),
  );
  const limit = options.limit ?? DEFAULT_LIMIT;
  const shown = all.slice(0, limit);

  if (options.json) {
    console.log(JSON.stringify({ entries: shown, total: all.length }));
    return shown;
  }
  if (shown.length === 0) {
    info(doc ? `No notes on ${doc}` : "No notes");
    return shown;
  }

  shown.forEach((note, index) => {
    if (index > 0) console.log();
    const heading = `${note.date.slice(0, 10)} ${note.author}${doc ? "" : ` · ${note.doc}`}`;
    console.log(colors.bold(heading));
    console.log(note.text);
  });
  if (shown.length < all.length) {
    hint(`Showing ${shown.length} of ${all.length} notes. Pass -n ${all.length} to see them all.`);
  }
  return shown;
}

export function registerLog(program: Command): void {
  program
    .command("log [doc]")
    .description("Show the notes recorded with 'apl note', for one doc or every doc, newest first")
    .option(
      "-n, --limit <number>",
      `Show at most this many notes (default ${DEFAULT_LIMIT})`,
      parseLimit,
    )
    .option("--since <date>", "Only notes written on or after this date")
    .option("--json", "Output in JSON format")
    .action(async (doc: string | undefined, options: LogOptions) => {
      await listNotes(doc, options);
    });
}
