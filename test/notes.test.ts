import { describe, expect, test } from "bun:test";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  addOrigin,
  addPlan,
  apl,
  createInitializedRepo,
  createRemote,
  createRepo,
  type Repo,
  readLinks,
} from "./harness";

/** Tests that sync through a remote can pass bun's 5s default while every test file runs at once. */
const REMOTE_TEST_TIMEOUT_MS = 20_000;

const BILLING = "plan/billing.md";
const INVOICES = "plan/invoices.md";

interface NoteEntry {
  hash: string;
  date: string;
  author: string;
  doc: string;
  text: string;
}

async function createRepoWithDocs(): Promise<Repo> {
  const repo = await createInitializedRepo();
  await addPlan(repo, BILLING, "---\ntitle: Billing\n---\n# Billing\n\nRetry failed charges.\n");
  await addPlan(repo, INVOICES, "---\ntitle: Invoices\n---\n# Invoices\n");
  return repo;
}

async function note(repo: Repo, doc: string, text: string, stdin?: string): Promise<void> {
  const result = await apl(repo.dir, ["log", doc, "-m", text], { stdin });
  if (result.exitCode !== 0) throw new Error(`apl log -m failed: ${result.stderr}`);
}

async function readNotes(repo: Repo, args: string[] = []): Promise<NoteEntry[]> {
  const result = await apl(repo.dir, ["log", "--json", ...args]);
  if (result.exitCode !== 0) throw new Error(`apl log failed: ${result.stderr}`);
  return (JSON.parse(result.stdout) as { entries: NoteEntry[] }).entries;
}

describe("apl log -m", () => {
  test("a note shows in the doc's log, newest first, and leaves the doc unchanged", async () => {
    await using repo = await createRepoWithDocs();
    const before = await Bun.file(join(repo.storeDir, BILLING)).text();

    await note(repo, BILLING, "Chose exponential backoff");
    await note(repo, INVOICES, "Invoices note");
    await note(repo, "plan/billing", "CI green");

    const notes = await readNotes(repo, [BILLING]);
    expect(notes.map((n) => n.text)).toEqual(["CI green", "Chose exponential backoff"]);
    expect(notes[0]).toMatchObject({ doc: BILLING, author: "Test" });
    expect(await Bun.file(join(repo.storeDir, BILLING)).text()).toBe(before);
  });

  test("a note read from stdin keeps its line breaks and markdown headings", async () => {
    await using repo = await createRepoWithDocs();
    const text = "## Review\n\nFound a retry bug.\nFixed in the same PR.";

    await note(repo, BILLING, "-", `${text}\n`);

    expect((await readNotes(repo, [BILLING]))[0]?.text).toBe(text);
  });

  test("a note on a doc that doesn't exist fails", async () => {
    await using repo = await createRepoWithDocs();

    const result = await apl(repo.dir, ["log", "plan/missing.md", "-m", "text"]);

    expect(result.exitCode).not.toBe(0);
    expect(await readNotes(repo)).toEqual([]);
  });

  test("a note that quotes a link record's trailers doesn't link the doc", async () => {
    await using repo = await createRepoWithDocs();

    await note(repo, BILLING, `Copied from the log:\nCode-Branch: main\nLinked-Doc: ${BILLING}`);

    expect(await readLinks(repo)).toEqual([]);
  });
});

describe("apl log", () => {
  test("without a doc, lists every doc's notes labeled with the doc, up to the limit", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "First");
    await note(repo, INVOICES, "Second");
    await note(repo, BILLING, "Third");

    const limited = await apl(repo.dir, ["log", "--json", "-n", "2"]);
    const text = await apl(repo.dir, ["log"]);

    const { entries, total } = JSON.parse(limited.stdout) as {
      entries: NoteEntry[];
      total: number;
    };
    expect(entries.map((n) => [n.doc, n.text])).toEqual([
      [BILLING, "Third"],
      [INVOICES, "Second"],
    ]);
    expect(total).toBe(3);
    expect(text.stdout).toContain(`· ${INVOICES}\nSecond`);
  });

  test("--since a date leaves out notes from the day before in their author's time zone", async () => {
    await using repo = await createRepoWithDocs();
    for (const [date, text] of [
      ["2026-11-06T20:00:00-08:00", "Evening before"],
      ["2026-11-07T09:00:00-08:00", "Morning of"],
    ] as const) {
      await apl(repo.dir, ["log", BILLING, "-m", text], { env: { GIT_AUTHOR_DATE: date } });
    }

    const notes = await readNotes(repo, ["--since", "2026-11-07"]);

    expect(notes.map((n) => n.text)).toEqual(["Morning of"]);
  });

  test("a deleted doc's notes are still listed by its path without .md", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "Kept after the doc is gone");
    await rm(join(repo.storeDir, BILLING));
    await apl(repo.dir, ["commit"]);

    const notes = await readNotes(repo, ["plan/billing"]);

    expect(notes.map((n) => n.text)).toEqual(["Kept after the doc is gone"]);
  });

  test("notes follow a doc that was renamed after they were written", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "Written before the move");
    const moved = "plan/payments/billing.md";
    await mkdir(join(repo.storeDir, "plan/payments"));
    await rename(join(repo.storeDir, BILLING), join(repo.storeDir, moved));
    await apl(repo.dir, ["commit"]);

    const notes = await readNotes(repo, [moved]);
    const search = await apl(repo.dir, ["search", "before", "move", "--json"]);

    expect(notes.map((n) => n.text)).toEqual(["Written before the move"]);
    expect(JSON.parse(search.stdout).files.map((f: { file: string }) => f.file)).toEqual([moved]);
  });

  test(
    "notes written in two clones both arrive after sync",
    async () => {
      await using remote = await createRemote();
      await using repo = await createRepoWithDocs();
      await addOrigin(repo, remote);
      await apl(repo.dir, ["sync"]);
      await using teammate = await createRepo();
      await addOrigin(teammate, remote);
      await apl(teammate.dir, ["init"]);

      await note(repo, BILLING, "Mine");
      await note(teammate, BILLING, "Theirs");
      const mineSync = await apl(repo.dir, ["sync"]);
      const theirSync = await apl(teammate.dir, ["sync"]);
      await apl(repo.dir, ["sync"]);

      expect(mineSync.exitCode).toBe(0);
      expect(theirSync.exitCode).toBe(0);
      expect((await readNotes(repo, [BILLING])).map((n) => n.text).sort()).toEqual([
        "Mine",
        "Theirs",
      ]);
    },
    REMOTE_TEST_TIMEOUT_MS,
  );
});

describe("notes in search and show", () => {
  test("search finds a doc by a term that only appears in its notes", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "Dropped the jitter after load testing");

    const result = await apl(repo.dir, ["search", "jitter", "--json"]);

    const { files } = JSON.parse(result.stdout) as {
      files: Array<{ file: string; matches: Array<{ source: string; text: string }> }>;
    };
    expect(files.map((f) => f.file)).toEqual([BILLING]);
    expect(files[0]?.matches).toEqual([
      expect.objectContaining({ source: "note", text: "Dropped the jitter after load testing" }),
    ]);
  });

  test("search says how many matching lines it left out, and --matches shows them", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "Charges retry three times");

    const byDefault = await apl(repo.dir, ["search", "billing", "charges"]);
    const more = await apl(repo.dir, ["search", "billing", "charges", "--matches", "3", "--json"]);

    expect(byDefault.stdout).toContain("+1 more matching line, 1 in notes (--matches 3)");
    expect(JSON.parse(more.stdout).files[0]).toMatchObject({
      matches: expect.arrayContaining([expect.objectContaining({ source: "note" })]),
      more: { body: 0, notes: 0 },
    });
  });

  test("show points at a doc's notes without printing them, except in a section", async () => {
    await using repo = await createRepoWithDocs();
    await note(repo, BILLING, "Secret history");
    await note(repo, BILLING, "More history");

    const whole = await apl(repo.dir, ["show", BILLING]);
    const section = await apl(repo.dir, ["show", BILLING, "--section", "Billing"]);
    const json = await apl(repo.dir, ["show", `.apl/${BILLING}`, "--json"]);

    expect(whole.stdout).toEndWith(`2 notes: apl log ${BILLING}\n`);
    expect(whole.stdout).not.toContain("Secret history");
    expect(section.stdout).not.toContain("apl log");
    expect(JSON.parse(json.stdout).notes).toBe(2);
  });
});
