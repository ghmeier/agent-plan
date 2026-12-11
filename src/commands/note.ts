import { text as readStream } from "node:stream/consumers";
import type { Command } from "commander";
import { readConfig } from "../lib/config";
import { AgentPlanError } from "../lib/errors";
import { resolveDocPath } from "../lib/links";
import { withStoreLock } from "../lib/lock";
import { writeNote } from "../lib/notes";
import { success } from "../lib/output";
import { findRepoRoot } from "../lib/paths";
import { assertNoOperationInProgress, ensureStore } from "../lib/worktree";

/**
 * Records a note about a doc on the docs branch, leaving the doc unchanged.
 * `-` as the text reads it from stdin, for notes with several lines or with
 * quotes that are awkward to pass through a shell.
 */
export async function addNote(docInput: string, textArgs: string[]): Promise<void> {
  const raw =
    textArgs.length === 1 && textArgs[0] === "-"
      ? await readStream(process.stdin)
      : textArgs.join(" ");
  const text = raw.trim();
  if (text === "") {
    throw new AgentPlanError(
      `Give the note's text, for example: apl note ${docInput} "Chose X over Y because Z"`,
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

export function registerNote(program: Command): void {
  program
    .command("note <doc> <text...>")
    .description(
      "Record a decision or progress note about a doc without editing it (- reads stdin)",
    )
    .action(async (doc: string, text: string[]) => {
      await addNote(doc, text);
    });
}
