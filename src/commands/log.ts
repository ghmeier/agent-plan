import { text as readStream } from "node:stream/consumers";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { docPathForLookup, resolveDocPath } from "../lib/links";
import { withStoreLock } from "../lib/lock";
import { type Note, readNotes, writeNote } from "../lib/notes";
import { colors, hint, info, success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import { assertNoOperationInProgress, ensureStore } from "../lib/worktree";
import { parseLimit } from "./ls";

const DEFAULT_LIMIT = 20;

export interface LogOptions {
  /** A note to record instead of listing notes; `-` reads it from stdin. */
  message?: string;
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
 * Records a note about a doc on the docs branch, leaving the doc unchanged.
 * `-` as the message reads it from stdin, for notes with several lines or
 * with quotes that are awkward to pass through a shell.
 */
export async function addNote(docInput: string, message: string): Promise<void> {
  const text = (message === "-" ? await readStream(process.stdin) : message).trim();
  if (text === "") {
    throw new AgentPlanError(
      `Give the note's text, for example: apl log ${docInput} -m "Chose X over Y because Z"`,
    );
  }

  const repoRoot = await findRepoRoot();
  await withStoreLock(repoRoot, async () => {
    const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
    const doc = await resolveDocPath(storeDir, docInput);
    await assertNoOperationInProgress(storeDir);
    await writeNote(storeDir, doc, text);
    success(`Noted on ${doc}`);
  });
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
    .description(
      "Record a note about a doc with -m, or show the notes for one doc or every doc, newest first",
    )
    .option(
      "-m, --message <text>",
      "Record this note about <doc> without editing it (- reads stdin)",
    )
    .option(
      "-n, --limit <number>",
      `Show at most this many notes (default ${DEFAULT_LIMIT})`,
      parseLimit,
    )
    .option("--since <date>", "Only notes written on or after this date")
    .option("--json", "Output in JSON format")
    .action(async (doc: string | undefined, options: LogOptions) => {
      if (options.message === undefined) {
        await listNotes(doc, options);
      } else if (doc === undefined) {
        throw new AgentPlanError('Name the doc the note is about: apl log <doc> -m "<text>"');
      } else {
        await addNote(doc, options.message);
      }
    });
}
