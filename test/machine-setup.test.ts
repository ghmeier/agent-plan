import { describe, expect, test } from "bun:test";
import { chmod, link, mkdir, readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  apl,
  aplInTerminal,
  type CommandResult,
  createTempDir,
  type RunOptions,
  type TempDir,
} from "./harness";

const PLUGIN = "agent-plan@agent-plan";
const CLAUDE_RULE = "Bash(apl:*)";
const CLAUDE_ASK_RULES = ["Bash(apl share:*)", "Bash(apl init:*)"];
const CODEX_ALLOW_RULE = 'prefix_rule(pattern=["apl"], decision="allow")\n';
const CODEX_ASK_RULES = ["share", "init"]
  .map((command) => `prefix_rule(pattern=["apl", "${command}"], decision="prompt")\n`)
  .join("");
const CODEX_RULES_ADDED = CODEX_ASK_RULES + CODEX_ALLOW_RULE;
const ASK_LIST = `"ask": ["${CLAUDE_ASK_RULES.join('", "')}"]`;
const CLAUDE_SETTINGS = ".claude/settings.json";
const CODEX_CONFIG = ".codex/config.toml";
const CODEX_RULES = ".codex/rules/default.rules";
const CLAUDE_WITH_PLUGIN = `{"enabledPlugins": {"${PLUGIN}": true}}`;
const CODEX_WITH_PLUGIN = `[plugins."${PLUGIN}"]\nenabled = true\n`;

/** What the real programs change when they install the plugin. */
const INSTALLS_IN_CLAUDE = `if [ "$2" = install ]; then d="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; /bin/mkdir -p "$d"; echo '${CLAUDE_WITH_PLUGIN}' > "$d/settings.json"; fi`;
const INSTALLS_IN_CODEX = `if [ "$2" = add ]; then d="\${CODEX_HOME:-$HOME/.codex}"; /bin/mkdir -p "$d"; echo '${CODEX_WITH_PLUGIN}' > "$d/config.toml"; fi`;
const REPORTS_VERSION = `echo ${pkg.version}`;

/** A home directory outside any repo, where only the programs in `bin` exist. */
interface Machine extends TempDir {
  options: RunOptions;
  bin: string;
  write(file: string, content: string): Promise<void>;
  read(file: string): Promise<string | null>;
  /** The arguments of every call to the fake `claude` and `codex`. */
  calls(): Promise<string[]>;
  /** Top-level files in the home directory, except the cache that Bun itself keeps there. */
  files(): Promise<string[]>;
}

async function addProgram(bin: string, name: string, script: string): Promise<void> {
  await Bun.write(join(bin, name), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, name), 0o755);
}

/**
 * PATH holds only this machine's own directory, because the developer's real
 * `claude` can be in the same directory as `node`, and a test must never run it.
 */
async function createMachine(programs: Record<string, string>): Promise<Machine> {
  const home = await createTempDir();
  const bin = join(home.dir, "bin");
  await mkdir(bin);
  await symlink(process.execPath, join(bin, "bun"));
  const node = Bun.which("node");
  if (node) await symlink(node, join(bin, "node"));
  for (const [name, script] of Object.entries({ apl: REPORTS_VERSION, ...programs })) {
    const records = name === "apl" ? "" : `echo "${name} $*" >> "$HOME/calls"\n`;
    await addProgram(bin, name, records + script);
  }

  const read = async (file: string) => {
    const found = Bun.file(join(home.dir, file));
    return (await found.exists()) ? found.text() : null;
  };
  return {
    ...home,
    bin,
    options: { env: { HOME: home.dir, PATH: bin, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" } },
    write: async (file, content) => {
      await Bun.write(join(home.dir, file), content);
    },
    read,
    calls: async () => ((await read("calls")) ?? "").split("\n").filter((line) => line !== ""),
    files: async () => (await readdir(home.dir)).filter((name) => name !== ".bun").sort(),
  };
}

function machineWithBothAgents(): Promise<Machine> {
  return createMachine({ claude: INSTALLS_IN_CLAUDE, codex: INSTALLS_IN_CODEX });
}

function setup(machine: Machine, ...args: string[]): Promise<CommandResult> {
  return apl(machine.dir, ["setup", ...args], machine.options);
}

describe("apl setup", () => {
  test("--yes installs the plugin and the permission in both agents without a terminal", async () => {
    await using machine = await machineWithBothAgents();

    const result = await setup(machine, "--yes");

    expect(result).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: `Claude Code
  ✓ The plugin is installed.
  ✓ It may run apl without asking you.
Codex
  ✓ The plugin is installed.
  ✓ It may run apl without asking you.
apl
  ✓ The agents run version ${pkg.version}, at ${join(machine.bin, "apl")}.

Start a new Claude Code session.
Start a new Codex session, and approve the plugin's hooks when Codex asks.
`,
    });
    expect(await machine.calls()).toEqual([
      "claude plugin marketplace add ghmeier/agent-plan",
      `claude plugin install ${PLUGIN}`,
      "codex plugin marketplace add ghmeier/agent-plan",
      `codex plugin add ${PLUGIN}`,
    ]);
    expect(JSON.parse((await machine.read(CLAUDE_SETTINGS)) ?? "")).toEqual({
      enabledPlugins: { [PLUGIN]: true },
      permissions: { ask: CLAUDE_ASK_RULES, allow: [CLAUDE_RULE] },
    });
    expect(await machine.read(CODEX_RULES)).toBe(CODEX_RULES_ADDED);
  });

  test("a second run changes nothing", async () => {
    await using machine = await machineWithBothAgents();
    await setup(machine, "--yes");
    const state = () =>
      Promise.all([machine.calls(), machine.read(CLAUDE_SETTINGS), machine.read(CODEX_RULES)]);
    const before = await state();

    const second = await setup(machine, "--yes");

    expect(second.stdout).toContain("\nEverything is set up.");
    expect(await state()).toEqual(before);
  });

  test("--check says what is missing, changes nothing, and runs no agent", async () => {
    await using machine = await machineWithBothAgents();
    const before = await machine.files();

    const result = await setup(machine, "--check");

    expect(result).toEqual({
      exitCode: 1,
      stderr: "",
      stdout: `Claude Code
  ✗ The plugin is not installed.
  - It may ask you before it runs apl. Agree to it in apl setup, or pass --yes, to add ${CLAUDE_RULE} in settings.json.
Codex
  ✗ The plugin is not installed.
  ✗ Its sandbox blocks apl from committing and syncing docs. Agree to it in apl setup, or pass --yes, to add a rule in rules/default.rules.
apl
  ✓ The agents run version ${pkg.version}, at ${join(machine.bin, "apl")}.

Run apl setup to fix what is missing.
`,
    });
    expect(await machine.files()).toEqual(before);
  });

  test("--check passes when only Claude Code's optional permission is missing", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE });
    await machine.write(CLAUDE_SETTINGS, CLAUDE_WITH_PLUGIN);

    const result = await setup(machine, "--check");

    expect(result.exitCode).toBe(0);
  });

  test("--check together with --yes is refused", async () => {
    await using machine = await machineWithBothAgents();

    const result = await setup(machine, "--check", "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--check changes nothing, so it does not go with --yes.");
    expect(await machine.calls()).toEqual([]);
  });

  test("without a terminal or --yes it installs the plugin but adds no permission", async () => {
    await using machine = await machineWithBothAgents();

    const result = await apl(machine.dir, ["setup"], { ...machine.options, stdin: "y\ny\n" });

    expect(result.exitCode).toBe(1);
    expect(await machine.calls()).toHaveLength(4);
    expect(await machine.read(CLAUDE_SETTINGS)).not.toContain(CLAUDE_RULE);
    expect(await machine.read(CODEX_RULES)).toBeNull();
  });

  test.each([
    { typed: "n\ny\n", claude: false, codex: true },
    { typed: "YES\n\n", claude: true, codex: false },
  ])("in a terminal each agent gets its own answer: $typed", async ({ typed, claude, codex }) => {
    await using machine = await machineWithBothAgents();

    await aplInTerminal(machine.dir, ["setup"], typed, machine.options);

    expect((await machine.read(CLAUDE_SETTINGS))?.includes(CLAUDE_RULE)).toBe(claude);
    expect((await machine.read(CODEX_RULES)) === CODEX_RULES_ADDED).toBe(codex);
  });

  test("without claude or codex it fails and says so", async () => {
    await using machine = await createMachine({});

    const result = await setup(machine, "--yes");

    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        "✗ Neither claude nor codex is on your PATH. Install one, then run 'apl setup' again.\n",
    });
  });

  test("an agent that fails to install the plugin doesn't stop the other", async () => {
    await using machine = await createMachine({
      claude: "echo 'could not reach\n github.com' >&2; exit 1",
      codex: INSTALLS_IN_CODEX,
    });

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(
      "  ✗ claude plugin marketplace add ghmeier/agent-plan failed: could not reach github.com\nCodex\n  ✓ The plugin is installed.\n",
    );
    expect(await machine.read(CODEX_RULES)).toBe(CODEX_RULES_ADDED);
  });

  test("a plugin that the user turned off stays off", async () => {
    await using machine = await machineWithBothAgents();
    await machine.write(CLAUDE_SETTINGS, `{"enabledPlugins": {"${PLUGIN}": false}}`);
    await machine.write(
      CODEX_CONFIG,
      `[plugins."${PLUGIN}"]\nenabled = false\n\n[other]\nenabled = true\n`,
    );

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stdout.match(/✗ The plugin is turned off\./g)).toHaveLength(2);
    expect(await machine.calls()).toEqual([]);
  });

  test("it uses the settings in CLAUDE_CONFIG_DIR and CODEX_HOME", async () => {
    await using machine = await machineWithBothAgents();
    const env = {
      ...machine.options.env,
      CLAUDE_CONFIG_DIR: join(machine.dir, "claude-settings"),
      CODEX_HOME: join(machine.dir, "codex-settings"),
    };

    const result = await apl(machine.dir, ["setup", "--yes"], { env });

    expect(result.exitCode).toBe(0);
    expect(await machine.read("claude-settings/settings.json")).toContain(CLAUDE_RULE);
    expect(await machine.read("codex-settings/rules/default.rules")).toBe(CODEX_RULES_ADDED);
  });
});

describe("the user's own settings", () => {
  test.each([
    {
      layout: "tabs, other rules, and text that JSON.parse would change",
      before: `{\n\t"b": 12345678901234567890,\n\t"10": "\\u00e9 ]}, \\"",\n\t"1": 1.0,\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"Bash(a && b)"\n\t\t],\n\t\t"deny": ["Read(.env)"]\n\t},\n\t"enabledPlugins": {"${PLUGIN}": true}\n}`,
      after: `{\n\t"b": 12345678901234567890,\n\t"10": "\\u00e9 ]}, \\"",\n\t"1": 1.0,\n\t"permissions": {\n\t\t"allow": [\n\t\t\t"Bash(a && b)",\n\t\t\t"${CLAUDE_RULE}"\n\t\t],\n\t\t"deny": ["Read(.env)"],\n\t\t"ask": [\n\t\t\t"Bash(apl share:*)",\n\t\t\t"Bash(apl init:*)"\n\t\t]\n\t},\n\t"enabledPlugins": {"${PLUGIN}": true}\n}`,
    },
    {
      layout: "no permissions",
      before: `{\n  "enabledPlugins": {\n    "${PLUGIN}": true\n  }\n}\n`,
      after: `{\n  "enabledPlugins": {\n    "${PLUGIN}": true\n  },\n  "permissions": {\n    "ask": [\n      "Bash(apl share:*)",\n      "Bash(apl init:*)"\n    ],\n    "allow": [\n      "${CLAUDE_RULE}"\n    ]\n  }\n}\n`,
    },
    {
      layout: "permissions without an allow list",
      before: `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"deny": []}}`,
      after: `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"deny": [], ${ASK_LIST}, "allow": ["${CLAUDE_RULE}"]}}`,
    },
    {
      layout: "an empty allow list",
      before: `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": []}}`,
      after: `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["${CLAUDE_RULE}"], ${ASK_LIST}}}`,
    },
    {
      layout: "a repeated name, of which the last one counts",
      before: `{"permissions": {"allow": ["Read"]}, "enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["Edit"]}}`,
      after: `{"permissions": {"allow": ["Read"]}, "enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["Edit", "${CLAUDE_RULE}"], ${ASK_LIST}}}`,
    },
  ])("Claude Code's settings keep every character: $layout", async ({ before, after }) => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE });
    await machine.write(CLAUDE_SETTINGS, before);

    await setup(machine, "--yes");

    expect(await machine.read(CLAUDE_SETTINGS)).toBe(after);
  });

  test("a linked settings file is replaced in one step and keeps its link and mode", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE });
    await machine.write("dotfiles/settings.json", CLAUDE_WITH_PLUGIN);
    const target = join(machine.dir, "dotfiles", "settings.json");
    await chmod(target, 0o640);
    // Another name for the old file, which would change if it were written in place.
    await link(target, join(machine.dir, "before.json"));
    await mkdir(join(machine.dir, ".claude"));
    await symlink(target, join(machine.dir, CLAUDE_SETTINGS));

    await setup(machine, "--yes");

    expect(await machine.read("dotfiles/settings.json")).toContain(CLAUDE_RULE);
    expect((await stat(target)).mode & 0o777).toBe(0o640);
    expect(await machine.read("before.json")).toBe(CLAUDE_WITH_PLUGIN);
    expect(await readdir(join(machine.dir, "dotfiles"))).toEqual(["settings.json"]);
  });

  test("a link to a rules file that doesn't exist yet stays a link", async () => {
    await using machine = await createMachine({ codex: INSTALLS_IN_CODEX });
    await mkdir(join(machine.dir, "dotfiles"));
    await mkdir(join(machine.dir, ".codex", "rules"), { recursive: true });
    await symlink(join(machine.dir, "dotfiles", "rules"), join(machine.dir, CODEX_RULES));

    await setup(machine, "--yes");

    expect(await machine.read("dotfiles/rules")).toBe(CODEX_RULES_ADDED);
  });

  test("Codex's other rules are kept, also without a final newline", async () => {
    await using machine = await createMachine({ codex: INSTALLS_IN_CODEX });
    const existing = 'prefix_rule(pattern=["apl", "ls"], decision="allow")';
    await machine.write(CODEX_RULES, existing);

    await setup(machine, "--yes");

    expect(await machine.read(CODEX_RULES)).toBe(`${existing}\n${CODEX_RULES_ADDED}`);
  });

  test.each([
    { settings: "{ // a comment\n}", reason: "it is not valid JSON" },
    { settings: "[]", reason: "it is not a JSON object" },
    { settings: '{"permissions": []}', reason: '"permissions" is not an object' },
    { settings: '{"permissions": {"allow": "Bash"}}', reason: '"allow" is not a list' },
  ])(
    "settings that can't be understood are left alone: $settings",
    async ({ settings, reason }) => {
      await using machine = await machineWithBothAgents();
      await machine.write(CLAUDE_SETTINGS, settings);

      const result = await setup(machine, "--yes");

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(
        `  ✗ ${join(machine.dir, CLAUDE_SETTINGS)} was left alone, because ${reason}.`,
      );
      expect(await machine.read(CLAUDE_SETTINGS)).toBe(settings);
      expect((await machine.calls()).filter((call) => call.startsWith("claude"))).toEqual([]);
    },
  );

  test("a rule of the user's that asks about apl or forbids it is respected", async () => {
    await using machine = await machineWithBothAgents();
    const settings = `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"ask": ["Bash(apl *)"], "allow": ["Bash"]}}`;
    const rules = `prefix_rule(pattern=["apl"], decision="forbidden")\n${CODEX_ALLOW_RULE}`;
    await machine.write(CLAUDE_SETTINGS, settings);
    await machine.write(CODEX_RULES, rules);

    const result = await setup(machine, "--yes");

    expect(result.stdout).not.toContain("It may run apl without asking you.");
    expect(await machine.read(CLAUDE_SETTINGS)).toBe(settings);
    expect(await machine.read(CODEX_RULES)).toBe(rules);
  });
});

describe("asking before apl share and apl init", () => {
  const ALLOWED_SETTINGS = `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["${CLAUDE_RULE}"]}}`;

  async function machineThatAllowsApl(): Promise<Machine> {
    const machine = await machineWithBothAgents();
    await machine.write(CLAUDE_SETTINGS, ALLOWED_SETTINGS);
    await machine.write(CODEX_CONFIG, CODEX_WITH_PLUGIN);
    await machine.write(CODEX_RULES, CODEX_ALLOW_RULE);
    return machine;
  }

  test("--check reports agents that run them without asking, and changes nothing", async () => {
    await using machine = await machineThatAllowsApl();

    const result = await setup(machine, "--check");

    expect(result.exitCode).toBe(1);
    expect(
      result.stdout.match(/✗ It may run apl share and apl init without asking you/g),
    ).toHaveLength(2);
    expect(await machine.read(CLAUDE_SETTINGS)).toBe(ALLOWED_SETTINGS);
    expect(await machine.read(CODEX_RULES)).toBe(CODEX_ALLOW_RULE);
  });

  test("setup adds the rules to an existing permission without a question", async () => {
    await using machine = await machineThatAllowsApl();

    const result = await apl(machine.dir, ["setup"], machine.options);
    const check = await setup(machine, "--check");

    expect(result.exitCode).toBe(0);
    expect(JSON.parse((await machine.read(CLAUDE_SETTINGS)) ?? "").permissions).toEqual({
      allow: [CLAUDE_RULE],
      ask: CLAUDE_ASK_RULES,
    });
    expect(await machine.read(CODEX_RULES)).toBe(CODEX_ALLOW_RULE + CODEX_ASK_RULES);
    expect(check.exitCode).toBe(0);
  });

  test("a narrower rule of the user's about a command counts as their decision", async () => {
    await using machine = await machineThatAllowsApl();
    const settings = `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["${CLAUDE_RULE}", "Bash(apl init --local)", "Bash(apl share:*)"]}}`;
    const rules = `${CODEX_ALLOW_RULE}prefix_rule(pattern=["apl", "init", "--local"], decision="allow")\nprefix_rule(pattern=["apl", "share"], decision="prompt")\n`;
    await machine.write(CLAUDE_SETTINGS, settings);
    await machine.write(CODEX_RULES, rules);

    const result = await setup(machine, "--check");
    await setup(machine, "--yes");

    expect(result.exitCode).toBe(0);
    expect(await machine.read(CLAUDE_SETTINGS)).toBe(settings);
    expect(await machine.read(CODEX_RULES)).toBe(rules);
  });

  test("the user's own rule about one of them is left as it is", async () => {
    await using machine = await machineThatAllowsApl();
    const rules = `${CODEX_ALLOW_RULE}prefix_rule(pattern=["apl", "init"], decision="allow")\n`;
    await machine.write(
      CLAUDE_SETTINGS,
      `{"enabledPlugins": {"${PLUGIN}": true}, "permissions": {"allow": ["${CLAUDE_RULE}", "Bash(apl init:*)"]}}`,
    );
    await machine.write(CODEX_RULES, rules);

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(0);
    expect(JSON.parse((await machine.read(CLAUDE_SETTINGS)) ?? "").permissions.ask).toEqual([
      "Bash(apl share:*)",
    ]);
    expect(await machine.read(CODEX_RULES)).toBe(
      `${rules}prefix_rule(pattern=["apl", "share"], decision="prompt")\n`,
    );
  });
});

describe("the apl that agents run", () => {
  test("another version first on PATH is reported", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE, apl: "echo 0.0.1" });

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`  - You are running another version now, ${pkg.version}.`);
  });

  test("another version later on PATH is reported", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE });
    const other = join(machine.dir, "other");
    await mkdir(other);
    await addProgram(other, "apl", "echo 0.0.1");
    const env = { ...machine.options.env, PATH: `${machine.bin}:${other}` };

    const result = await apl(machine.dir, ["setup", "--yes"], { env });

    expect(result.stdout).toContain(
      `  - Version 0.0.1 is also installed, at ${join(other, "apl")}.`,
    );
  });

  test("an apl that doesn't start is a problem", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE, apl: "exit 1" });

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(
      `  ✗ The agents cannot run ${join(machine.bin, "apl")}, because it does not start.`,
    );
  });

  test("an apl missing from PATH is a problem", async () => {
    await using machine = await createMachine({ claude: INSTALLS_IN_CLAUDE });
    await Bun.file(join(machine.bin, "apl")).delete();

    const result = await setup(machine, "--yes");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("  ✗ apl is not on your PATH");
  });
});
