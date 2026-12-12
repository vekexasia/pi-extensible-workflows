import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

export function fixture(): { root: string; cwd: string; agentDir: string; settingsPath: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-extensible-workflows-doctor-")));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(join(cwd, ".pi", "pi-extensible-workflows", "roles"), { recursive: true });
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(join(agentDir, "pi-extensible-workflows", "roles"), { recursive: true });
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "test" } }));
  return { root, cwd, agentDir, settingsPath: join(root, "missing-settings.json") };
}

export async function withHome<T>(home: string, action: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try { return await action(); }
  finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; }
}
export function writeIsolatedCli(paths: { root: string; cwd: string; agentDir: string }, functionDefinition: string, args: readonly string[], abort = false): string {
  const script = join(paths.root, "isolated-cli.mjs");
  const indexUrl = pathToFileURL(join(process.cwd(), "../core", "dist", "src", "index.js")).href;
  const cliUrl = pathToFileURL(join(process.cwd(), "dist", "src", "cli.js")).href;
  writeFileSync(script, [`import { registerWorkflowExtension } from ${JSON.stringify(indexUrl)};`, `import { runCli } from ${JSON.stringify(cliUrl)};`, `registerWorkflowExtension({ version: "1.0.0", headline: "Isolated CLI", functions: { ${functionDefinition} } });`, "const controller = new AbortController();", abort ? "setImmediate(() => controller.abort());" : "", `const exit = await runCli(${JSON.stringify(args)}, { cwd: ${JSON.stringify(paths.cwd)}, agentDir: ${JSON.stringify(paths.agentDir)}, signal: controller.signal, stderr: (text) => process.stderr.write(text) });`, "process.exitCode = exit;"].join("\n"));
  return script;
}
export function runIsolatedCli(paths: ReturnType<typeof fixture>, functionDefinition: string, args: readonly string[], abort = false): { status: number | null; stdout: string; stderr: string } {
  const script = writeIsolatedCli(paths, functionDefinition, args, abort);
  const result = spawnSync(process.execPath, [script], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: paths.root, PI_CODING_AGENT_DIR: paths.agentDir, PI_OFFLINE: "1" } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
export function startCli(paths: ReturnType<typeof fixture>, args: readonly string[], cli = fileURLToPath(new URL("../src/cli.js", import.meta.url)), keyboard = false) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: paths.cwd,
    env: { ...process.env, HOME: paths.root, PI_CODING_AGENT_DIR: paths.agentDir, PI_OFFLINE: "1", TERM: "xterm" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!keyboard) child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { clearTimeout(timeout); resolve({ code, signal, stdout, stderr }); });
    const timeout = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`CLI timed out: ${stderr}`)); }, 12_000);
  });
  return { child, done, stderr: () => stderr };
}

export function printedRunId(stderr: string): string {
  const id = /Run ID: ([0-9a-f-]+)/.exec(stderr)?.[1];
  assert.ok(id, stderr);
  return id;
}

export async function waitFor(condition: () => boolean, description: string) {
  const end = Date.now() + 8_000;
  while (!condition()) {
    assert.ok(Date.now() < end, `Timed out waiting for ${description}`);
    await delay(15);
  }
}

export function emulateTerminal(output: string, rows: number): { history: string[]; screen: string[] } {
  const history: string[] = [];
  const screen = Array.from({ length: rows }, () => "");
  let row = 0;
  let column = 0;
  const scroll = () => { history.push(screen.shift() ?? ""); screen.push(""); row = rows - 1; };
  const eraseDisplay = () => { screen[row] = screen[row]?.slice(0, column) ?? ""; for (let index = row + 1; index < rows; index += 1) screen[index] = ""; };
  const csi = new RegExp(`${String.fromCharCode(27)}\\[([0-9;?]*)([A-Za-z])`, "y");
  for (let index = 0; index < output.length;) {
    csi.lastIndex = index;
    const control = csi.exec(output);
    if (control) {
      const parameters = control[1] ?? "";
      const command = control[2] ?? "";
      const amount = Number(parameters.replace("?", "").split(";")[0] || 1);
      if (command === "A") row = Math.max(0, row - amount);
      else if (command === "B") row = Math.min(rows - 1, row + amount);
      else if (command === "J" && parameters === "0") eraseDisplay();
      else if (command === "K" && parameters === "2") { screen[row] = ""; column = 0; }
      index = csi.lastIndex;
    } else if (output[index] === "\r") {
      column = 0;
      index += 1;
    } else if (output[index] === "\n") {
      column = 0;
      if (row === rows - 1) scroll(); else row += 1;
      index += 1;
    } else if (output[index] === "\x1b") {
      index += 1;
    } else {
      const character = output[index] ?? "";
      screen[row] = `${screen[row]?.slice(0, column) ?? ""}${character}${screen[row]?.slice(column + 1) ?? ""}`;
      column += 1;
      index += character.length;
    }
  }
  return { history, screen };
}
