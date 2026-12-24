import { execFile } from "node:child_process";
import { access, constants, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { AgentPlanError } from "./errors";
import { fileExists } from "./fs";

const execFileAsync = promisify(execFile);

/** Every different program called `name` on PATH, in the order a shell would choose them. */
export async function programsOnPath(name: string): Promise<string[]> {
  const found = new Map<string, string>();
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(directory, name);
    if (!path.isAbsolute(file) || !(await isExecutable(file))) continue;
    const target = await realpath(file);
    if (!found.has(target)) found.set(target, file);
  }
  return [...found.values()];
}

async function isExecutable(file: string): Promise<boolean> {
  if (!(await fileExists(file))) return false;
  return access(file, constants.X_OK).then(
    () => true,
    () => false,
  );
}

/** Runs a program with no input and returns what it printed. Throws, with that output, when it fails. */
export async function runProgram(
  program: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const running = execFileAsync(program, args, { timeout: timeoutMs, killSignal: "SIGKILL" });
  running.child.stdin?.end();
  try {
    return (await running).stdout.trim();
  } catch (err) {
    const { killed, stdout, stderr, message } = err as Error & {
      killed?: boolean;
      stdout?: string;
      stderr?: string;
    };
    const reason = killed
      ? `no answer after ${timeoutMs / 1000} seconds`
      : `${stdout ?? ""}\n${stderr ?? ""}`.trim() || message;
    throw new AgentPlanError(
      `${path.basename(program)} ${args.join(" ")} failed: ${reason.replace(/\s*\n\s*/g, " ")}`,
    );
  }
}
