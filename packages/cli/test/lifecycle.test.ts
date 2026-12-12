import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ReadStream } from "node:tty";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { runCli } from "../src/cli.js";
import type { PersistedSessionSummary } from "../src/session-inspector.js";
import { emulateTerminal, fixture, runIsolatedCli, withHome, writeIsolatedCli } from "./workflow-cli-fixture.js";

function startCli(paths: ReturnType<typeof fixture>, args: readonly string[], cli = fileURLToPath(new URL("../src/cli.js", import.meta.url)), keyboard = false) {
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

function printedRunId(stderr: string): string {
  const id = /Run ID: ([0-9a-f-]+)/.exec(stderr)?.[1];
  assert.ok(id, stderr);
  return id;
}

async function waitFor(condition: () => boolean, description: string) {
  const end = Date.now() + 8_000;
  while (!condition()) {
    assert.ok(Date.now() < end, `Timed out waiting for ${description}`);
    await delay(15);
  }
}

for (const signal of ["SIGINT", "SIGKILL"] as const) {
  void test(`resume takes over after ${signal}, preserving the run ID and replaying completed work`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    if (signal === "SIGINT") {
      // Exercise the configured Pi extension that replaces the CLI's inline copy of the host.
      const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
      writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [extension] }));
    }
    writeFileSync(join(paths.cwd, "workflow.js"), `
      await shell("printf x >> counter");
      await shell("printf x >> entered; until test -f release; do sleep 0.05; done", { timeoutMs: 12000 });
      return "resumed";
    `);
    const first = startCli(paths, ["run", "--script", "workflow.js", "--approve"]);
    t.after(() => { first.child.kill("SIGKILL"); });
    const entered = join(paths.cwd, "entered");
    await waitFor(() => existsSync(entered), "the second operation");
    const id = printedRunId(first.stderr());
    if (signal === "SIGKILL") {
      const live = await startCli(paths, ["resume", id, "--approve"]).done;
      assert.equal(live.code, 1, live.stderr);
      assert.match(live.stderr, new RegExp(`owned by process ${String(first.child.pid)}\\b`));
    }
    first.child.kill(signal);
    const interrupted = await first.done;
    if (signal === "SIGINT") {
      assert.equal(interrupted.code, 2, interrupted.stderr);
      assert.ok(interrupted.stderr.includes(`piewf resume ${id}`), interrupted.stderr);
    } else assert.equal(interrupted.signal, "SIGKILL");
    const before = await startCli(paths, ["inspect", "--summary"]).done;
    assert.ok(before.stderr === "", before.stderr);
    assert.match(before.stdout, new RegExp(`${id} workflow ${signal === "SIGINT" ? "interrupted" : "running"}`));
    if (signal === "SIGINT") {
      const retry = await startCli(paths, ["retry", id, "--approve"]).done;
      assert.equal(retry.code, 1, retry.stderr);
      assert.match(retry.stderr, new RegExp(`interrupted.*piewf resume ${id}`));
    }
    // The killed process's shell can still be waiting for this file. It cannot journal a result after the crash.
    const firstResume = startCli(paths, ["resume", id, "--approve"]);
    t.after(() => { firstResume.child.kill("SIGKILL"); });
    if (signal === "SIGKILL") {
      const secondResume = startCli(paths, ["resume", id, "--approve"]);
      t.after(() => { secondResume.child.kill("SIGKILL"); });
      const loser = await Promise.race([firstResume.done, secondResume.done]);
      assert.equal(loser.code, 1, loser.stderr);
      assert.match(loser.stderr, /owned by process \d+/);
      writeFileSync(join(paths.cwd, "release"), "");
      const results = await Promise.all([firstResume.done, secondResume.done]);
      const winners = results.filter(({ code }) => code === 0);
      assert.equal(winners.length, 1, JSON.stringify(results));
      assert.equal(winners[0]?.stdout, '"resumed"\n');
      assert.equal(printedRunId(winners[0].stderr), id);
      assert.match(winners[0].stderr, /adopted original session .*: 1 completed, 1 known remaining operations/);
    } else {
      writeFileSync(join(paths.cwd, "release"), "");
      const resumed = await firstResume.done;
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.equal(resumed.stdout, '"resumed"\n');
      assert.equal(printedRunId(resumed.stderr), id);
      for (const [target, error] of [[id, /completed.*cannot/], ["unknown", /not found.*original project/]] as const) {
        const refusal = await startCli(paths, ["resume", target, "--approve"]).done;
        assert.equal(refusal.code, 1, refusal.stderr);
        assert.match(refusal.stderr, error);
      }
    }
    assert.equal(readFileSync(join(paths.cwd, "counter"), "utf8"), "x");
    assert.equal(readFileSync(entered, "utf8"), "xx");
  });
}

void test("retry refuses a live owner, then takes over a dead lease but refuses another active child", async (t) => {
  const paths = fixture();
  t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
  // Use a registered function for the first failure: unsuccessful functions are not journaled.
  const definition = `cliRetryOwner: { description: "Fail once", input: { type: "object", additionalProperties: false }, output: { type: "string" }, run: async (_input, context) => { const fs = await import("node:fs/promises"); const { join } = await import("node:path"); const marker = join(context.run.cwd, "retry-ready"); try { await fs.writeFile(marker, "", { flag: "wx" }); } catch (error) { if (error.code === "EEXIST") return "retry"; throw error; } throw new Error("first failure"); } }`;
  writeFileSync(join(paths.cwd, "workflow.js"), `await shell("printf x >> counter"); await cliRetryOwner({}); await shell("touch entered; until test -f release; do sleep 0.05; done", { timeoutMs: 12000 }); return "done";`);
  const first = runIsolatedCli(paths, definition, ["run", "--script", "workflow.js", "--approve"]);
  assert.equal(first.status, 1, first.stderr);
  const source = printedRunId(first.stderr);
  const cliResume = runIsolatedCli(paths, definition, ["resume", source, "--approve"]);
  assert.equal(cliResume.status, 1, cliResume.stderr);
  assert.match(cliResume.stderr, new RegExp(`failed.*piewf retry ${source}`));
  const script = writeIsolatedCli(paths, definition, ["retry", source, "--approve"]);
  const retry = startCli(paths, [], script);
  t.after(() => { retry.child.kill("SIGKILL"); });
  await waitFor(() => existsSync(join(paths.cwd, "entered")), "retry startup");
  assert.match(retry.stderr(), /adopted original session .*: 1 completed, 1 known remaining operations/);
  const active = printedRunId(retry.stderr());
  assert.notEqual(active, source);
  const owned = await startCli(paths, ["retry", source, "--approve"]).done;
  assert.equal(owned.code, 1, owned.stderr);
  assert.match(owned.stderr, new RegExp(`owned by process ${String(retry.child.pid)}\\b`));
  retry.child.kill("SIGKILL");
  await retry.done;
  const duplicate = await startCli(paths, ["retry", source, "--approve"]).done;
  assert.equal(duplicate.code, 1, duplicate.stderr);
  assert.match(duplicate.stderr, /active retry child already exists/);
  writeFileSync(join(paths.cwd, "release"), "");
  const resumed = runIsolatedCli(paths, definition, ["resume", active, "--approve"]);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(printedRunId(resumed.stderr), active);
  assert.equal(readFileSync(join(paths.cwd, "counter"), "utf8"), "x");
});

void test("resume enforces retained budget usage and explicit approval in a new process", async (t) => {
  const paths = fixture();
  t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
  // Budget-exhausted source from the Pi workspace; launch CLI recovery in fresh processes.
  const id = randomUUID();
  const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
  const budget = { tokens: { hard: 10 }, agentLaunches: { hard: 1 } };
  const store = new RunStore(paths.cwd, sessionId, id, paths.root);
  await store.create({ id, workflowName: "budget", cwd: paths.cwd, sessionId, state: "budget_exhausted", agents: [], agentSessions: [], budget, usage: { tokens: 10, costUsd: 0, durationMs: 200, agentLaunches: 1 } }, createLaunchSnapshot({ script: "return 42;", args: null, metadata: { name: "budget" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [], budget }));
  for (const [options, error] of [
    [[], /every exhausted hard budget/i],
    [["--budget", '{"tokens":{"hard":20}}', "--approve-budget"], /every exhausted hard budget/i],
    [["--approve", "--budget", '{"tokens":{"hard":20},"agentLaunches":null}'], /requires --approve-budget/],
  ] as const) {
    const result = await startCli(paths, ["resume", id, ...options]).done;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, error);
  }
  const approved = await startCli(paths, ["resume", id, "--budget", '{"tokens":{"hard":20},"agentLaunches":null}', "--approve-budget"]).done;
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal(approved.stdout, "42\n");
  assert.equal(printedRunId(approved.stderr), id);
});

for (const action of ["pause", "cancel-pause", "double-ctrl-c", "stop", "bundle-ctrl-c"] as const) {
  void test(`foreground keyboard: ${action}`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const keyboard = new PassThrough();
    const stdin = Object.assign(keyboard, { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; return this; } });
    const rows = 5;
    const previousRows = process.stderr.rows;
    Object.defineProperty(process.stderr, "rows", { configurable: true, value: rows });
    t.after(() => { Object.defineProperty(process.stderr, "rows", { configurable: true, value: previousRows }); });
    const shell = 'await shell("touch entered; until test -f release; do sleep 0.05; done; printf x >> counter", { timeoutMs: 12000 });';
    if (action === "pause") {
      const extension = new URL("../../../core/dist/src/index.js", import.meta.url).href;
      const entry = join(paths.agentDir, "function.mjs");
      writeFileSync(entry, `
        import { registerWorkflowExtension } from ${JSON.stringify(extension)};
        export default function () {
          registerWorkflowExtension({ version: "1.0.0", headline: "Registered operation", source: import.meta.url, functions: {
            drainingOperation: { description: "Drain before pausing", input: {type: "object"}, output: {type: "boolean"},
              run: async (_input, context) => { ${shell.replace("await shell", "await context.shell")} await context.shell("touch drained"); return true; },
            },
          }});
        }
      `);
      writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [entry] }));
    }
    writeFileSync(join(paths.cwd, "workflow.js"), `
      phase("Preparing"); phase("Waiting");
      ${action === "pause" ? "await drainingOperation({});" : shell}
      await shell("touch following");
      return "finished";
    `);
    let stderr = "";
    let stdout = "";
    const controller = new AbortController();
    t.after(() => { controller.abort(); });
    await withHome(paths.root, async () => {
      const completion = runCli(["run", "--script", "workflow.js", "--approve"], {
        cwd: paths.cwd, agentDir: paths.agentDir, isTTY: true, stdin: stdin as unknown as ReadStream,
        signal: controller.signal, bundleRecoveryUnsupported: action === "bundle-ctrl-c", stderr: (text) => { stderr += text; },
      }, (text) => { stdout += text; });
      const screen = () => emulateTerminal(stderr, rows).screen.join("\n");
      try {
        await waitFor(() => existsSync(join(paths.cwd, "entered")), "the foreground shell");
        if (action === "bundle-ctrl-c") {
          assert.match(screen(), /\[Stop \(S\)\]/);
          assert.doesNotMatch(screen(), /pause/i);
          keyboard.write("p\x03");
          assert.equal(await completion, 2, stderr);
          assert.match(stderr, /Bundle run recovery is not supported/);
          assert.doesNotMatch(stderr, /pausing|piewf (resume|retry)/i);
          const inspected = await startCli(paths, ["inspect", "--summary"]).done;
          assert.match(inspected.stdout, new RegExp(`${printedRunId(stderr)} workflow interrupted agents=0`));
          return;
        }
        assert.match(screen(), /\[Pause \(P\)\] {2}Stop \(S\)/);
        assert.ok(emulateTerminal(stderr, rows).history.every((line) => !line.includes("Pause (P)")));
        if (action === "stop") {
          keyboard.write("\x1b[C\r");
          await waitFor(() => screen().includes("Stop permanently? [Cancel]"), "Stop confirmation with Cancel focused");
          keyboard.write("\r");
          await waitFor(() => screen().includes("[Pause (P)]"), "the default action after cancelling Stop");
          keyboard.write("s");
          await waitFor(() => screen().includes("Stop permanently? [Cancel]"), "the Stop shortcut");
          keyboard.write("\x1b[C\r");
          assert.equal(await completion, 1, stderr);
          assert.match(stderr, /stopped and cannot be resumed or retried/);
          assert.equal(existsSync(join(paths.cwd, "counter")), false);
          for (const command of ["retry", "resume"]) {
            const refusal = await startCli(paths, [command, printedRunId(stderr), "--approve"]).done;
            assert.equal(refusal.code, 1, refusal.stderr);
            assert.match(refusal.stderr, /stopped.*cannot/);
          }
        } else {
          keyboard.write(action === "cancel-pause" ? "p" : "\x03");
          await waitFor(() => /Pausing….*Cancel pause.*Finishing: 1 shell/.test(screen()), "a pending pause and active operation");
          if (action === "double-ctrl-c") keyboard.write("\x03");
          else {
            if (action === "cancel-pause") {
              keyboard.write("p");
              await waitFor(() => screen().includes("[Pause (P)]"), "the cancelled pause");
            }
            writeFileSync(join(paths.cwd, "release"), "");
          }
          assert.equal(await completion, action === "cancel-pause" ? 0 : 2, stderr);
          if (action === "cancel-pause") assert.equal(stdout, '"finished"\n');
          else {
            const id = printedRunId(stderr);
            assert.ok(stderr.includes(`piewf resume ${id}`), stderr);
            const inspected = await startCli(paths, ["inspect", "--summary"]).done;
            assert.match(inspected.stdout, new RegExp(`${id} workflow interrupted${action === "pause" ? " \\(pause\\)" : " agents=0"}`));
            assert.equal(existsSync(join(paths.cwd, "following")), false);
            if (action === "pause") {
              assert.equal(readFileSync(join(paths.cwd, "counter"), "utf8"), "x");
              assert.ok(existsSync(join(paths.cwd, "drained")), "the admitted registered operation drained before exit");
              const resumed = await startCli(paths, ["resume", id, "--approve"]).done;
              assert.equal(resumed.code, 0, resumed.stderr);
              assert.equal(printedRunId(resumed.stderr), id);
              assert.equal(readFileSync(join(paths.cwd, "counter"), "utf8"), "x");
            } else assert.equal(existsSync(join(paths.cwd, "counter")), false);
          }
        }
        assert.equal(stdin.isRaw, false);
        assert.equal(stdin.listenerCount("keypress"), 0);
      } finally { controller.abort(); await completion; }
    });
  });
}

for (const input of ["headless", "keyboard", "TTY signals", "keyboard with unavailable storage"] as const) {
  void test(`a further Ctrl-C forces exit when interrupting a stuck operation (${input})`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const definition = `stuck: { description: "Ignore cancellation", input: { type: "object" }, output: { type: "boolean" },
      run: async (_input, context) => {
        const fs = await import("node:fs");
        fs.writeFileSync(context.run.cwd + "/entered", "");
        if (!fs.existsSync(context.run.cwd + "/release")) await new Promise(resolve => setTimeout(resolve, 30000));
        return true;
      },
    }`;
    writeFileSync(join(paths.cwd, "workflow.js"), "return await stuck({});");
    const script = writeIsolatedCli(paths, definition, ["run", "--script", "workflow.js", "--approve"]);
    if (input !== "headless") {
      writeFileSync(script, `Object.defineProperty(process.stderr, "isTTY", { value: true });
        Object.assign(process.stdin, { isTTY: true, isRaw: false, setRawMode(mode) { this.isRaw = mode; return this; } });
        ${readFileSync(script, "utf8")}`);
    }
    const first = startCli(paths, [], script, input !== "headless");
    t.after(() => { first.child.kill("SIGKILL"); });
    const ctrlC = () => input.startsWith("keyboard") ? first.child.stdin.write("\x03") : first.child.kill("SIGINT");
    await waitFor(() => existsSync(join(paths.cwd, "entered")), "registered operation");
    const id = printedRunId(first.stderr());
    ctrlC();
    let runDirectory: string | undefined;
    const offlineDirectory = join(paths.root, "offline-run");
    if (input !== "headless") {
      await waitFor(() => /Pausing….*Cancel pause/.test(first.stderr()), "pending pause");
      if (input === "keyboard with unavailable storage") {
        const inspected = await startCli(paths, ["inspect", "--json"]).done;
        assert.equal(inspected.code, 0, inspected.stderr);
        const { sessions } = JSON.parse(inspected.stdout) as { sessions: PersistedSessionSummary[] };
        runDirectory = sessions[0]?.runs.find((run) => run.runId === id)?.artifacts.runDirectory;
        assert.ok(runDirectory, inspected.stdout);
        // Make the run's real storage temporarily inaccessible, without mocking host control.
        renameSync(runDirectory, offlineDirectory);
      }
      ctrlC();
    }
    if (runDirectory) await waitFor(() => first.stderr().includes("Error: ENOENT"), "persistence error while interrupting");
    else await waitFor(() => first.stderr().includes("[interrupted]"), "interrupted run before force exit");
    ctrlC();
    const result = await first.done;
    assert.equal(result.signal, "SIGINT", result.stderr);
    assert.ok(result.stderr.includes(`Resume: piewf resume ${id}`), result.stderr);
    if (runDirectory) {
      assert.match(result.stderr, /Ctrl-C again to force exit\./);
      renameSync(offlineDirectory, runDirectory);
    }
    const inspected = await startCli(paths, ["inspect", "--summary"]).done;
    assert.match(inspected.stdout, new RegExp(`${id} workflow ${runDirectory ? "pausing" : "interrupted"}`));
    if (runDirectory) {
      writeFileSync(join(paths.cwd, "release"), "");
      const resumed = runIsolatedCli(paths, definition, ["resume", id, "--approve"]);
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(resumed.stdout, "true\n");
      assert.equal(printedRunId(resumed.stderr), id);
    }
  });
}
