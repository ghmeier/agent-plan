import { execGit, SKIP_CODE_HOOKS } from "./git";

/**
 * A note records a decision, progress, or anything else worth keeping about
 * a doc without putting it in the doc. It is an empty commit on the docs
 * branch whose trailer names the doc, so notes are append-only, never
 * conflict when two checkouts sync, and leave the doc itself untouched.
 */
const NOTE_TRAILER = "Doc-Note";

export interface Note {
  hash: string;
  date: string;
  author: string;
  /** The doc's current path, following any renames since the note was written. */
  doc: string;
  text: string;
}

const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";

/**
 * Commits a note about `doc`. `--only` with no paths makes the commit empty
 * even when doc edits are staged, so staged edits stay uncommitted.
 * `whitespace` cleanup keeps lines starting with `#`, which the default would
 * drop as comments, so markdown headings in a note survive.
 */
export async function writeNote(storeDir: string, doc: string, text: string): Promise<void> {
  const message = `Note on ${doc}\n\n${text}\n\n${NOTE_TRAILER}: ${doc}\n`;
  await execGit(
    ["commit", "--allow-empty", "--only", "--cleanup=whitespace", SKIP_CODE_HOOKS, "-m", message],
    storeDir,
  );
}

/**
 * Every note on the docs branch, newest first, each filed under its doc's
 * current path. The message is parsed here rather than with git's
 * `%(trailers)` format, whose options differ between git versions.
 */
export async function readNotes(storeDir: string): Promise<Note[]> {
  const output = await execGit(
    [
      "log",
      `--grep=^${NOTE_TRAILER}: `,
      `--format=%H${FIELD_SEP}%aI${FIELD_SEP}%an${FIELD_SEP}%B${RECORD_SEP}`,
    ],
    storeDir,
  );

  const notes: Note[] = [];
  for (const record of output.split(RECORD_SEP)) {
    const [hash, date, author, message] = record.trim().split(FIELD_SEP);
    if (!hash || !date || author === undefined || !message) continue;
    const parsed = parseNoteMessage(message);
    if (parsed) notes.push({ hash, date, author, ...parsed });
  }
  if (notes.length === 0) return [];

  const currentPath = await renameResolver(storeDir);
  return notes.map((note) => ({ ...note, doc: currentPath(note.doc, note.hash) }));
}

/** The doc and text of a note's commit message, or null when it isn't one. */
function parseNoteMessage(message: string): { doc: string; text: string } | null {
  const lines = message.trimEnd().split("\n");
  const prefix = `${NOTE_TRAILER}: `;
  const last = lines.at(-1) ?? "";
  if (!last.startsWith(prefix)) return null;

  // The subject, a blank line, the text, a blank line, then the trailer.
  const text = lines.slice(2, -1).join("\n").trim();
  return { doc: last.slice(prefix.length).trim(), text };
}

/**
 * Returns a function that maps the path a note was written for to the path
 * that doc has now. A note follows only the renames made after it was
 * written, so a path reused after a rename, or a doc renamed back, still maps
 * to the right doc. Git spots a rename only when the moved file is still
 * similar enough to the original.
 */
async function renameResolver(
  storeDir: string,
): Promise<(path: string, noteHash: string) => string> {
  const output = await execGit(
    ["log", "-M", "--diff-filter=R", "--name-status", `--format=${RECORD_SEP}%H`],
    storeDir,
  );
  const renames: Array<{ hash: string; from: string; to: string }> = [];
  for (const record of output.split(RECORD_SEP)) {
    const [hash, ...lines] = record.trim().split("\n");
    if (!hash) continue;
    for (const line of lines) {
      const [status, from, to] = line.split("\t");
      if (status?.startsWith("R") && from && to) renames.push({ hash, from, to });
    }
  }
  if (renames.length === 0) return (path) => path;

  // Position in history, newest first, to tell which renames came after a note.
  const order = (await execGit(["rev-list", "HEAD"], storeDir)).split("\n");
  const position = new Map(order.map((hash, index) => [hash, index]));
  const positionOf = (hash: string) => position.get(hash) ?? Number.POSITIVE_INFINITY;
  const oldestFirst = renames
    .map((rename) => ({ ...rename, index: positionOf(rename.hash) }))
    .sort((a, b) => b.index - a.index);

  return (path, noteHash) => {
    const noteIndex = positionOf(noteHash);
    let current = path;
    for (const rename of oldestFirst) {
      if (rename.index < noteIndex && rename.from === current) current = rename.to;
    }
    return current;
  };
}
