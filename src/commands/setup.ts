import { createInterface } from "node:readline";
import type { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };
import { AGENTS, type Agent, ASKED_COMMANDS, MARKETPLACE, PLUGIN } from "../lib/agents";
import { AgentPlanError } from "../lib/errors";
import { colors } from "../lib/output";
import { programsOnPath, runProgram } from "../lib/programs";

const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;
const VERSION_TIMEOUT_MS = 5_000;
const ASKED = ASKED_COMMANDS.map((command) => `apl ${command}`).join(" and ");

interface SetupOptions {
  check?: boolean;
  yes?: boolean;
}

/** Prints what is set up as it goes, and remembers whether anything is missing. */
class Report {
  complete = true;
  readonly nextSteps: string[] = [];

  good(message: string): void {
    console.log(`  ${colors.green("✓")} ${message}`);
  }

  note(message: string): void {
    console.log(`  ${colors.dim("-")} ${message}`);
  }

  missing(message: string): void {
    this.complete = false;
    console.log(`  ${colors.red("✗")} ${message}`);
  }
}

/** Prepares this machine for every agent on it. Returns whether nothing is missing afterwards. */
async function setUpMachine(options: SetupOptions): Promise<boolean> {
  if (options.check && options.yes) {
    throw new AgentPlanError("--check changes nothing, so it does not go with --yes.");
  }

  const present: Agent[] = [];
  for (const agent of AGENTS) {
    if ((await programsOnPath(agent.program)).length > 0) present.push(agent);
  }
  if (present.length === 0) {
    throw new AgentPlanError(
      "Neither claude nor codex is on your PATH. Install one, then run 'apl setup' again.",
    );
  }

  const report = new Report();
  const questions = new Questions(options);
  try {
    for (const agent of present) {
      console.log(agent.name);
      try {
        await preparePlugin(agent, options, report);
        await preparePermission(agent, options, questions, report);
      } catch (err) {
        report.missing(err instanceof Error ? err.message : String(err));
      }
    }
  } finally {
    questions.close();
  }
  console.log("apl");
  await checkPrograms(report);

  console.log();
  if (!report.complete) {
    console.log(
      options.check
        ? "Run apl setup to fix what is missing."
        : "Setup is not complete; see the lines marked ✗.",
    );
  } else if (report.nextSteps.length === 0) {
    console.log("Everything is set up.");
  }
  for (const step of report.nextSteps) console.log(step);
  return report.complete;
}

async function preparePlugin(agent: Agent, options: SetupOptions, report: Report): Promise<void> {
  let { plugin } = await agent.readState();
  if (plugin === "missing" && !options.check) {
    for (const args of [
      ["plugin", "marketplace", "add", MARKETPLACE],
      ["plugin", agent.installCommand, PLUGIN],
    ]) {
      await runProgram(agent.program, args, INSTALL_TIMEOUT_MS);
    }
    ({ plugin } = await agent.readState());
    if (plugin === "on") report.nextSteps.push(agent.nextStep);
  }

  if (plugin === "on") {
    report.good("The plugin is installed.");
  } else if (plugin === "off") {
    report.missing(`The plugin is turned off. To turn it on: ${agent.turnOn}`);
  } else {
    report.missing("The plugin is not installed.");
  }
}

async function preparePermission(
  agent: Agent,
  options: SetupOptions,
  questions: Questions,
  report: Report,
): Promise<void> {
  let { permission, unasked } = await agent.readState();
  // Someone who already allowed `apl` isn't asked again: the rules only narrow that.
  const narrows = permission === "allowed" && unasked.length > 0 && !options.check;
  if (narrows || (permission === "missing" && (await questions.agreesTo(agent)))) {
    await agent.allow();
    ({ permission, unasked } = await agent.readState());
    if (narrows) report.note(`Added rules so that it asks you before ${ASKED}.`);
  }

  if (permission === "allowed") {
    if (unasked.length === 0) {
      report.good("It may run apl without asking you.");
    } else {
      const commands = unasked.map((command) => `apl ${command}`).join(" and ");
      report.missing(`It may run ${commands} without asking you, which can publish your docs.`);
    }
    return;
  }
  const remedy =
    permission === "refused"
      ? `Your own rule in ${agent.settingsName} keeps it that way, and was left alone.`
      : `Agree to it in apl setup, or pass --yes, to add ${agent.permission}.`;
  if (agent.blocked) report.missing(`${agent.blocked} ${remedy}`);
  else report.note(`It may ask you before it runs apl. ${remedy}`);
}

/** Asks whether each agent may run `apl`, unless the options or a missing terminal already answer. */
class Questions {
  private readonly input;
  private readonly answers;

  constructor(private readonly options: SetupOptions) {
    const interactive =
      !options.check &&
      !options.yes &&
      process.stdin.isTTY === true &&
      process.stdout.isTTY === true;
    this.input = interactive ? createInterface({ input: process.stdin }) : null;
    // One iterator for every question, so that answers typed ahead aren't lost.
    this.answers = this.input?.[Symbol.asyncIterator]();
  }

  async agreesTo(agent: Agent): Promise<boolean> {
    if (this.options.yes) return true;
    if (!this.answers) return false;
    process.stdout.write(
      `  ? Let ${agent.name} run apl without asking you each time? This adds ${agent.permission}. It still asks before ${ASKED}. [y/N] `,
    );
    const answer = await this.answers.next();
    if (answer.done) console.log();
    return !answer.done && ["y", "yes"].includes(answer.value.trim().toLowerCase());
  }

  close(): void {
    this.input?.close();
  }
}

/** Agents run whichever `apl` is first on PATH, which can differ from the one running now. */
async function checkPrograms(report: Report): Promise<void> {
  const [first, ...others] = await programsOnPath("apl");
  if (first === undefined) {
    report.missing("apl is not on your PATH, so the agents cannot run it.");
    return;
  }
  const version = await versionOf(first);
  if (version === null) {
    report.missing(`The agents cannot run ${first}, because it does not start.`);
    return;
  }
  report.good(`The agents run version ${version}, at ${first}.`);
  if (version !== pkg.version) {
    report.note(`You are running another version now, ${pkg.version}.`);
  }
  for (const other of others) {
    const otherVersion = (await versionOf(other)) ?? "unknown";
    if (otherVersion !== version) {
      report.note(
        `Version ${otherVersion} is also installed, at ${other}. Remove or update it, so that every program uses the same one.`,
      );
    }
  }
}

function versionOf(program: string): Promise<string | null> {
  return runProgram(program, ["--version"], VERSION_TIMEOUT_MS).catch(() => null);
}

export function registerSetup(program: Command): void {
  program
    .command("setup")
    .description("Set up Claude Code and Codex on this machine, or see what is missing")
    .option("--yes", "Let the agents run apl without asking you, for scripts")
    .option("--check", "Change nothing, and exit with 1 if something is missing")
    .addHelpText(
      "after",
      "\nInstalls the agent-plan plugin in Claude Code and Codex, whichever you have, and asks whether\n" +
        "each may run apl without your permission. They still ask before apl share and apl init.\n" +
        "Running it again changes only what is missing.",
    )
    .action(async (options: SetupOptions) => {
      if (!(await setUpMachine(options))) process.exitCode = 1;
    });
}
