import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { parseFrontmatter } from "../lib/frontmatter";
import { type Note, readNotes } from "../lib/notes";
import { info } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import { ensureStore } from "../lib/worktree";
import {
  type DocFilters,
  findDocs,
  type PlanEntry,
  parseLimit,
  positiveInteger,
  printDocTable,
  warnIfLimited,
} from "./ls";

export interface SearchOptions extends DocFilters {
  json?: boolean;
  limit?: number;
  /** How many matching lines to show for each doc. */
  matches?: number;
}

/** A matching line from a doc's body, or from one of its notes. */
export type LineMatch =
  | { source: "body"; line: number; text: string }
  | { source: "note"; date: string; text: string };

/** How many matching lines were left out of `matches`, by where they are. */
export interface MoreMatches {
  body: number;
  notes: number;
}

export interface SearchResult extends PlanEntry {
  matches: LineMatch[];
  more: MoreMatches;
}

const DEFAULT_LIMIT = 20;
const DEFAULT_MATCHES = 2;
const MAX_LINE_LENGTH = 160;
/** How much text to keep ahead of the first match when a long line has to be cut. */
const LEAD_IN = 40;

function metadataText(entry: PlanEntry): string {
  return [entry.file, entry.meta.title ?? "", ...(entry.meta.tags ?? [])].join("\n").toLowerCase();
}

/**
 * Cuts a line to MAX_LINE_LENGTH, keeping the first match in view. Plans are
 * often written with one paragraph per line, so a match can sit far past
 * where a plain prefix would end.
 */
function excerpt(text: string, terms: string[]): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_LINE_LENGTH) return trimmed;

  const lower = trimmed.toLowerCase();
  const firstMatch = Math.min(
    ...terms.map((t) => lower.indexOf(t)).filter((index) => index >= 0),
    trimmed.length,
  );
  const start = Math.max(0, Math.min(firstMatch - LEAD_IN, trimmed.length - MAX_LINE_LENGTH));
  const end = start + MAX_LINE_LENGTH;
  return `${start > 0 ? "…" : ""}${trimmed.slice(start, end)}${end < trimmed.length ? "…" : ""}`;
}

/**
 * The lines that best show why a doc matched: those with the most distinct
 * terms. Body lines come first in file order, then note lines, newest first.
 * Also counts the matching lines left out, so a reader knows to ask for more.
 */
function bestMatchingLines(
  content: string,
  body: string,
  notes: Note[],
  terms: string[],
  limit: number,
): { matches: LineMatch[]; more: MoreMatches } {
  const firstBodyLine = content.slice(0, content.length - body.length).split("\n").length;
  const hitsIn = (text: string) => {
    const lower = text.toLowerCase();
    return terms.filter((term) => lower.includes(term)).length;
  };

  const bodyLines = body.split("\n").map((text, index) => ({
    match: { source: "body" as const, line: firstBodyLine + index, text },
    hits: hitsIn(text),
  }));
  const noteLines = notes.flatMap((note) =>
    note.text.split("\n").map((text) => ({
      match: { source: "note" as const, date: note.date, text },
      hits: hitsIn(text),
    })),
  );
  const candidates = [...bodyLines, ...noteLines].map((candidate, order) => ({
    ...candidate,
    order,
  }));

  const ranked = candidates
    .filter((candidate) => candidate.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.order - b.order);
  const leftOut = ranked.slice(limit);
  const notesLeftOut = leftOut.filter(({ match }) => match.source === "note").length;

  return {
    matches: ranked
      .slice(0, limit)
      .sort((a, b) => a.order - b.order)
      .map(({ match }) => ({ ...match, text: excerpt(match.text, terms) })),
    more: { body: leftOut.length - notesLeftOut, notes: notesLeftOut },
  };
}

/**
 * Docs containing every term, case-insensitively, anywhere in their path,
 * title, tags, body, or notes. Docs whose path, title, and tags alone contain
 * every term rank first; within each rank docs stay most recently updated first.
 */
export async function searchDocs(
  storeDir: string,
  terms: string[],
  filters: DocFilters = {},
  matchesPerDoc: number = DEFAULT_MATCHES,
): Promise<SearchResult[]> {
  const needles = terms.map((term) => term.toLowerCase());
  const titleMatches: SearchResult[] = [];
  const bodyMatches: SearchResult[] = [];

  const notesByDoc = Map.groupBy(await readNotes(storeDir), (note) => note.doc);

  for (const entry of await findDocs(storeDir, filters)) {
    const metadata = metadataText(entry);
    const body = parseFrontmatter(entry.content).content;
    const notes = notesByDoc.get(entry.file) ?? [];
    const searchable = [body, ...notes.map((note) => note.text)].join("\n").toLowerCase();
    if (!needles.every((n) => metadata.includes(n) || searchable.includes(n))) continue;

    const result = {
      ...entry,
      ...bestMatchingLines(entry.content, body, notes, needles, matchesPerDoc),
    };
    if (needles.every((n) => metadata.includes(n))) titleMatches.push(result);
    else bodyMatches.push(result);
  }

  return [...titleMatches, ...bodyMatches];
}

/**
 * A line saying how many matching lines were left out, and how many of them
 * are in notes, which otherwise lose ties to body lines and stay hidden.
 */
function describeMore({ matches, more }: SearchResult): string[] {
  const total = more.body + more.notes;
  if (total === 0) return [];
  const lines = total === 1 ? "line" : "lines";
  const inNotes = more.notes > 0 ? `, ${more.notes} in notes` : "";
  return [`  +${total} more matching ${lines}${inNotes} (--matches ${matches.length + total})`];
}

export async function runSearch(
  terms: string[],
  options: SearchOptions,
  cwd?: string,
): Promise<SearchResult[]> {
  if (terms.every((term) => term.trim() === "")) {
    throw new AgentPlanError("Give at least one search term, for example 'apl search billing'.");
  }

  const repoRoot = await findRepoRoot(cwd);
  const storeDir = await ensureStore(repoRoot, await readConfig(repoRoot));
  const all = await searchDocs(
    storeDir,
    terms.filter((term) => term.trim() !== ""),
    options,
    options.matches,
  );
  const shown = all.slice(0, options.limit ?? DEFAULT_LIMIT);

  if (options.json) {
    const files = shown.map(({ file, type, meta, matches, more }) => ({
      file,
      type,
      meta,
      matches,
      more,
    }));
    console.log(JSON.stringify({ files, total: all.length }));
    return shown;
  }

  if (shown.length === 0) {
    info("No docs match");
    return shown;
  }

  printDocTable(shown, (entry) => [
    ...entry.matches.map((match) =>
      match.source === "body"
        ? `  L${match.line}: ${match.text}`
        : `  note ${match.date.slice(0, 10)}: ${match.text}`,
    ),
    ...describeMore(entry),
  ]);
  warnIfLimited(shown.length, all.length);
  return shown;
}

export function registerSearch(program: Command): void {
  program
    .command("search <terms...>")
    .description("Find docs containing every term in their path, title, tags, body, or notes")
    .option("--path <dir>", "Only search docs under this directory")
    .option("--type <type>", "Filter by doc type (see 'apl types')")
    .option("--status <status>", "Filter by status")
    .option("--tag <tag>", "Filter by tag")
    .option("--limit <n>", `Show at most this many docs (default ${DEFAULT_LIMIT})`, parseLimit)
    .option(
      "--matches <n>",
      `Show at most this many matching lines from each doc (default ${DEFAULT_MATCHES})`,
      positiveInteger("--matches"),
    )
    .option("--json", "Output in JSON format")
    .action(async (terms: string[], options: SearchOptions) => {
      await runSearch(terms, options);
    });
}
