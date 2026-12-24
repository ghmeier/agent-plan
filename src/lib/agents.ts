import { chmod, mkdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { AgentPlanError } from "./errors";
import { readTextIfExists } from "./fs";
import { appendToArray } from "./json-edit";

export const MARKETPLACE = "ghmeier/agent-plan";
export const PLUGIN = "agent-plan@agent-plan";

export interface AgentState {
  plugin: "on" | "off" | "missing";
  /** `refused`: the user's own rules make the agent ask before `apl`, or never run it. */
  permission: "allowed" | "refused" | "missing";
  /** Those of `ASKED_COMMANDS` that no rule names, so that allowing `apl` allows them. */
  unasked: string[];
}

/** A coding agent that the plugin can be installed in. */
export interface Agent {
  name: string;
  program: string;
  /** The subcommand of `<program> plugin` that installs a plugin. */
  installCommand: string;
  turnOn: string;
  nextStep: string;
  /** What `allow` adds, and where. */
  permission: string;
  settingsName: string;
  /** Why `apl` needs the permission, or null when the agent asks the user instead. */
  blocked: string | null;
  /** Reads the agent's own settings. Throws when they can't be understood. */
  readState(): Promise<AgentState>;
  /** Lets the agent run `apl` without asking, except `ASKED_COMMANDS`. Adds only what is missing. */
  allow(): Promise<void>;
}

/** The commands that publish docs, which agents have to ask the user about. */
export const ASKED_COMMANDS = ["share", "init"];

const CLAUDE_RULE = "Bash(apl:*)";
const CLAUDE_RULES_FOR_APL = ["Bash", "Bash(*)", "Bash(apl *)", CLAUDE_RULE];
const claudeAskRule = (command: string) => `Bash(apl ${command}:*)`;
/** Any rule of the user's about the command, narrower ones too, is their decision about it. */
const claudeRuleFor = (command: string) => new RegExp(`^Bash\\(apl ${command}[ :)]`);
const CODEX_RULE = 'prefix_rule(pattern=["apl"], decision="allow")';
const codexAskRule = (command: string) =>
  `prefix_rule(pattern=["apl", "${command}"], decision="prompt")`;
const codexRuleFor = (command: string) =>
  new RegExp(
    `^\\s*prefix_rule\\(\\s*pattern\\s*=\\s*\\[\\s*"apl"\\s*,\\s*"${command}"\\s*[,\\]]`,
    "m",
  );
const CODEX_RULES_FOR_APL =
  /^\s*prefix_rule\(\s*pattern\s*=\s*\[\s*"apl"\s*,?\s*\]\s*,\s*decision\s*=\s*"(\w+)"/gm;
/** The plugin's table in config.toml, up to the next table. */
const CODEX_PLUGIN_TABLE = new RegExp(`^\\[plugins\\."${PLUGIN}"\\].*(?:\\r?\\n(?!\\[).*)*`, "m");

export const AGENTS: Agent[] = [
  {
    name: "Claude Code",
    program: "claude",
    installCommand: "install",
    turnOn: `claude plugin enable ${PLUGIN}`,
    nextStep: "Start a new Claude Code session.",
    permission: `${CLAUDE_RULE} in settings.json`,
    settingsName: "settings.json",
    blocked: null,
    readState: readClaudeState,
    allow: allowInClaude,
  },
  {
    name: "Codex",
    program: "codex",
    installCommand: "add",
    turnOn: `enabled = true under [plugins."${PLUGIN}"] in config.toml`,
    nextStep: "Start a new Codex session, and approve the plugin's hooks when Codex asks.",
    permission: "a rule in rules/default.rules",
    settingsName: "rules/default.rules",
    // The sandbox makes .git read-only and has no network.
    blocked: "Its sandbox blocks apl from committing and syncing docs.",
    readState: readCodexState,
    allow: allowInCodex,
  },
];

function claudeSettingsPath(): string {
  return path.join(
    process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"),
    "settings.json",
  );
}

function codexPath(name: string): string {
  return path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), name);
}

/**
 * Replaces the file in one step, so that a crash or a full disk can't leave the
 * user with half of their settings. A symlink stays one, since dotfiles are often linked.
 */
async function writeSettings(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const target = await realpath(file).catch(() => null);
  if (target === null) {
    // Also creates the file that a link points to.
    await writeFile(file, content, { mode: 0o600 });
    return;
  }
  const { mode } = await stat(target);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await chmod(temporary, mode & 0o777);
    await rename(temporary, target);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
}

async function readClaudeSettings(file: string): Promise<string> {
  const content = await readTextIfExists(file);
  return content === null || content.trim() === "" ? "{}\n" : content;
}

async function readClaudeState(): Promise<AgentState> {
  const file = claudeSettingsPath();
  const settings = parseObject(file, await readClaudeSettings(file));
  const plugins = objectAt(file, settings, "enabledPlugins");
  const permissions = objectAt(file, settings, "permissions");
  const [deny, ask, allow] = ["deny", "ask", "allow"].map((list) =>
    arrayAt(file, permissions, list),
  ) as [unknown[], unknown[], unknown[]];
  const covers = (list: unknown[]) =>
    list.some((rule) => CLAUDE_RULES_FOR_APL.includes(rule as string));
  const rules = [...deny, ...ask, ...allow];

  const enabled = plugins[PLUGIN];
  return {
    plugin: enabled === undefined ? "missing" : enabled === false ? "off" : "on",
    permission: covers(deny) || covers(ask) ? "refused" : covers(allow) ? "allowed" : "missing",
    unasked: ASKED_COMMANDS.filter(
      (command) =>
        !rules.some((rule) => typeof rule === "string" && claudeRuleFor(command).test(rule)),
    ),
  };
}

/** One write, with the rules that ask first, so that `apl` is never allowed without them. */
async function allowInClaude(): Promise<void> {
  const file = claudeSettingsPath();
  const { permission, unasked } = await readClaudeState();
  let content = await readClaudeSettings(file);
  for (const command of unasked) {
    content = appendToArray(content, ["permissions", "ask"], claudeAskRule(command));
  }
  if (permission === "missing") {
    content = appendToArray(content, ["permissions", "allow"], CLAUDE_RULE);
  }
  await writeSettings(file, content);
}

function parseObject(file: string, content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw leftAlone(file, "it is not valid JSON");
  }
  if (!isObject(parsed)) throw leftAlone(file, "it is not a JSON object");
  return parsed;
}

function objectAt(file: string, parent: Record<string, unknown>, key: string) {
  const value = parent[key] ?? {};
  if (parent[key] === null || !isObject(value)) throw leftAlone(file, `"${key}" is not an object`);
  return value;
}

function arrayAt(file: string, parent: Record<string, unknown>, key: string): unknown[] {
  const value = parent[key] === undefined ? [] : parent[key];
  if (!Array.isArray(value)) throw leftAlone(file, `"${key}" is not a list`);
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function leftAlone(file: string, reason: string): AgentPlanError {
  return new AgentPlanError(`${file} was left alone, because ${reason}. Fix it first.`);
}

async function readCodexState(): Promise<AgentState> {
  const config = (await readTextIfExists(codexPath("config.toml"))) ?? "";
  const table = CODEX_PLUGIN_TABLE.exec(config)?.[0];
  const rules = (await readTextIfExists(codexPath("rules/default.rules"))) ?? "";
  // Codex follows the strictest of the rules that match a command.
  const decisions = [...rules.matchAll(CODEX_RULES_FOR_APL)].map((match) => match[1]);

  return {
    plugin: table === undefined ? "missing" : /^\s*enabled\s*=\s*false/m.test(table) ? "off" : "on",
    permission:
      decisions.length === 0
        ? "missing"
        : decisions.every((decision) => decision === "allow")
          ? "allowed"
          : "refused",
    unasked: ASKED_COMMANDS.filter((command) => !codexRuleFor(command).test(rules)),
  };
}

async function allowInCodex(): Promise<void> {
  const file = codexPath("rules/default.rules");
  const { permission, unasked } = await readCodexState();
  const rules = (await readTextIfExists(file)) ?? "";
  const added = unasked.map(codexAskRule);
  if (permission === "missing") added.push(CODEX_RULE);
  const separator = rules === "" || rules.endsWith("\n") ? "" : "\n";
  await writeSettings(file, `${rules}${separator}${added.join("\n")}\n`);
}
