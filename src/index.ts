#!/usr/bin/env node
import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { registerAdd } from "./commands/add";
import { registerCommit } from "./commands/commit";
import { registerComplete } from "./commands/complete";
import { registerCompletion } from "./commands/completion";
import { registerDiff } from "./commands/diff";
import { registerHook } from "./commands/hook";
import { registerInit } from "./commands/init";
import { registerLink } from "./commands/link";
import { registerLinks } from "./commands/links";
import { registerLog } from "./commands/log";
import { registerLs } from "./commands/ls";
import { registerNew } from "./commands/new";
import { registerPull } from "./commands/pull";
import { registerSearch } from "./commands/search";
import { registerSet } from "./commands/set";
import { registerSetup } from "./commands/setup";
import { registerShare } from "./commands/share";
import { registerShow } from "./commands/show";
import { registerStatus } from "./commands/status";
import { registerSync } from "./commands/sync";
import { registerTypes } from "./commands/types";
import { registerUnlink } from "./commands/unlink";
import { ASKED_COMMANDS } from "./lib/agents";
import { AgentPlanError } from "./lib/errors";
import { error } from "./lib/output";

const program = new Command();

program
  .name("apl")
  .description("Save, sync, and search your agent's plans automatically")
  .version(pkg.version)
  .option("--no-color", "Disable colored output");

program.hook("preAction", (thisCommand, actionCommand) => {
  if (thisCommand.opts().color === false) {
    process.env.NO_COLOR = "1";
  }
  // Agents' permission rules know these commands by their first words, so
  // `apl --no-color share` would run without asking.
  const name = actionCommand.name();
  if (ASKED_COMMANDS.includes(name) && process.argv[2] !== name) {
    throw new AgentPlanError(`Put '${name}' right after 'apl': apl ${name} [options]`);
  }
});

registerSetup(program);
registerInit(program);
registerNew(program);
registerAdd(program);
registerCommit(program);
registerSync(program);
registerPull(program);
registerShare(program);
registerStatus(program);
registerLog(program);
registerShow(program);
registerLs(program);
registerSearch(program);
registerDiff(program);
registerTypes(program);
registerLink(program);
registerUnlink(program);
registerLinks(program);
registerSet(program);
registerCompletion(program);
registerComplete(program);
registerHook(program);

program.parseAsync().catch((err) => {
  if (err instanceof AgentPlanError) {
    error(err.message);
    process.exit(err.exitCode);
  }
  error(`Unexpected error: ${err.message || err}`);
  process.exit(2);
});
