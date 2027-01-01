import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import skill from "../../plugins/agent-plan/skills/apl/SKILL.md" with { type: "text" };
import extension from "./agent-plan.ts.txt" with { type: "text" };
import { AgentPlanError } from "./errors";
import { readTextIfExists } from "./fs";
import { programsOnPath } from "./programs";

interface Resource {
  path: string;
  content: string;
  entry?: boolean;
}

const SEAL = "Installed by apl setup, which updates this file as long as you do not edit it:";

function sealed(content: string, path: string): string {
  const seal = `${SEAL} ${createHash("sha256").update(content).digest("hex")}`;
  return `${content}${path.endsWith(".md") ? `<!-- ${seal} -->` : `// ${seal}`}\n`;
}

function isSealed(file: string, path: string): boolean {
  const lastLine = file.lastIndexOf("\n", file.length - 2) + 1;
  return file === sealed(file.slice(0, lastLine), path);
}

export async function portableAgents(skillsDir?: string): Promise<Map<string, Resource[]>> {
  const agents = new Map<string, Resource[]>();
  const skills = (dir: string) => ({ path: join(dir, "apl", "SKILL.md"), content: skill });
  if (skillsDir !== undefined) {
    if (!skillsDir.trim()) throw new AgentPlanError("Supply a skills directory.");
    agents.set("Agent Skills", [skills(skillsDir)]);
    return agents;
  }
  if ((await programsOnPath("pi")).length) {
    const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    agents.set("Pi", [
      skills(join(dir, "skills")),
      { path: join(dir, "extensions/agent-plan.ts"), content: extension },
    ]);
  }
  if ((await programsOnPath("agy")).length) {
    const dir = join(homedir(), ".gemini/config");
    const handler = { type: "command", command: "apl hook antigravity" };
    agents.set("Antigravity", [
      skills(join(dir, "skills")),
      {
        path: join(dir, "hooks.json"),
        entry: true,
        content: JSON.stringify({ SessionStart: [handler], Stop: [handler] }),
      },
    ]);
  }
  return agents;
}

export async function prepareResource(
  { path, content, entry }: Resource,
  check = false,
): Promise<boolean> {
  const current = await readTextIfExists(path);
  if (entry) {
    const hooks = current === null ? {} : JSON.parse(current);
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
      throw new AgentPlanError(`Expected a JSON object in ${path}.`);
    const desired = JSON.parse(content);
    if (isDeepStrictEqual(hooks["agent-plan"], desired)) return true;
    if (Object.hasOwn(hooks, "agent-plan"))
      throw new AgentPlanError(`Different agent-plan hooks in ${path}, left unchanged.`);
    hooks["agent-plan"] = desired;
    content = `${JSON.stringify(hooks, null, 2)}\n`;
  } else {
    content = sealed(content, path);
    if (current === content) return true;
    if (current !== null && !isSealed(current, path))
      throw new AgentPlanError(`Different content in ${path}, left unchanged.`);
  }
  if (check) return false;
  await mkdir(dirname(path), { recursive: true });
  if (current === null) await writeFile(path, content, { flag: "wx", mode: 0o600 });
  else {
    const info = await lstat(path);
    if (!info.isFile()) throw new AgentPlanError(`Cannot replace ${path}. Add the hooks manually.`);
    const temp = `${path}.${randomUUID()}`;
    await writeFile(temp, content, { flag: "wx", mode: info.mode });
    try {
      await rename(temp, path);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  return true;
}
