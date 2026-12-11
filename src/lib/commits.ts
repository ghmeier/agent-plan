import { execGit } from "./git";

export interface LogEntry {
  hash: string;
  message: string;
  date: string;
  author: string;
}

const FIELD_SEP = "\x1f";
const RECORD_SEP = "\x1e";

/** The commits on the docs branch after `after` that changed `doc`, newest first. */
export async function docCommitsSince(
  storeDir: string,
  doc: string,
  after: string,
): Promise<LogEntry[]> {
  const format = `%H${FIELD_SEP}%s${FIELD_SEP}%aI${FIELD_SEP}%an${RECORD_SEP}`;
  const stdout = await execGit(
    ["log", `--pretty=format:${format}`, `${after}..HEAD`, "--", doc],
    storeDir,
  );

  return stdout
    .split(RECORD_SEP)
    .map((record) => record.trim())
    .filter((record) => record.length > 0)
    .map((record) => {
      const [hash = "", message = "", date = "", author = ""] = record.split(FIELD_SEP);
      return { hash, message, date, author };
    });
}

export function formatLogEntry(entry: LogEntry): string {
  return `${entry.hash.slice(0, 7)} ${entry.date} ${entry.message}`;
}
