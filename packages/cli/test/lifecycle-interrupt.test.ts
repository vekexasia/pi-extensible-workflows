import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PersistedSessionSummary } from "../src/session-inspector.js";
import { fixture, printedRunId, runIsolatedCli, startCli, waitFor, writeIsolatedCli } from "./workflow-cli-fixture.js";

for (const input of ["headless", "keyboard", "TTY signals", "confirmed Stop", "keyboard with unavailable storage"] as const) {
  void test(`cancelling an operation that ignores abort (${input})`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const definition = `stuck: { description: "Ignore cancellation", input: { type: "object" }, output: { type: "boolean" },
      run: async (_input, context) => {
        const fs = await import("node:fs");
        fs.writeFileSync(context.run.cwd + "/entered", "");
        if (!fs.existsSync(context.run.cwd + "/release")) await new Promise(resolve => {
          ${input === "keyboard" ? `const timer = setInterval(() => {
            if (fs.existsSync(context.run.cwd + "/release")) { clearInterval(timer); resolve(); }
          }, 20).unref();` : `setTimeout(resolve, 30000)${input === "headless" ? "" : ".unref()"};`}
        });
        fs.writeFileSync(context.run.cwd + "/returned", "");
        return true;
      },
    }`;
    writeFileSync(join(paths.cwd, "workflow.js"), "return await stuck({});");
    const args = ["run", "--script", "workflow.js", "--approve"];
    let first: ReturnType<typeof startCli>;
    if (input === "headless") {
      const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
      const entry = join(paths.agentDir, "stuck-function.mjs");
      writeFileSync(entry, `import { registerWorkflowExtension } from ${JSON.stringify(extension)};
        export default function () { registerWorkflowExtension({ version: "1.0.0", headline: "Stuck function", source: import.meta.url, functions: { ${definition} } }); }`);
      writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [entry] }));
      first = startCli(paths, args);
    } else {
      const script = writeIsolatedCli(paths, definition, args);
      writeFileSync(script, `Object.defineProperty(process.stderr, "isTTY", { value: true });
        Object.assign(process.stdin, { isTTY: true, isRaw: false, setRawMode(mode) { this.isRaw = mode; return this; } });
        ${readFileSync(script, "utf8")}
        ${input === "keyboard" ? `const fs = await import("node:fs");
          fs.writeFileSync("release", "");
          for (let i = 0; i < 50 && !fs.existsSync("returned"); i++) await new Promise(resolve => setTimeout(resolve, 20));` : ""}`);
      first = startCli(paths, [], script, true);
    }
    t.after(() => { first.child.kill("SIGKILL"); });
    const ctrlC = () => input.startsWith("keyboard") ? first.child.stdin.write("\x03") : first.child.kill("SIGINT");
    await waitFor(() => existsSync(join(paths.cwd, "entered")), "registered operation");
    const id = printedRunId(first.stderr());
    if (input === "confirmed Stop") first.child.stdin.write("s\x1b[C\r");
    else ctrlC();
    let runDirectory: string | undefined;
    const offlineDirectory = join(paths.root, "offline-run");
    if (input !== "headless" && input !== "confirmed Stop") {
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
    if (runDirectory) {
      await waitFor(() => first.stderr().includes("Error: ENOENT"), "persistence error while interrupting");
      ctrlC();
    }
    const result = await first.done;
    if (runDirectory) assert.equal(result.signal, "SIGINT", result.stderr);
    else assert.equal(result.code, input === "confirmed Stop" ? 1 : 2, result.stderr);
    if (input === "confirmed Stop") assert.match(result.stderr, /stopped and cannot be resumed or retried/);
    else assert.ok(result.stderr.includes(`Resume: piewf resume ${id}`), result.stderr);
    if (runDirectory) {
      assert.match(result.stderr, /Ctrl-C again to force exit\./);
      renameSync(offlineDirectory, runDirectory);
    }
    const inspected = await startCli(paths, ["inspect", "--summary"]).done;
    assert.match(inspected.stdout, new RegExp(`${id} workflow ${runDirectory ? "pausing" : input === "confirmed Stop" ? "stopped" : "interrupted"}`));
    if (runDirectory || input === "keyboard") {
      if (input === "keyboard") assert.ok(existsSync(join(paths.cwd, "returned")), "the cancelled function returned after CLI shutdown");
      writeFileSync(join(paths.cwd, "release"), "");
      rmSync(join(paths.cwd, "entered"));
      const resumed = runIsolatedCli(paths, definition, ["resume", id, "--approve"]);
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(resumed.stdout, "true\n");
      assert.equal(printedRunId(resumed.stderr), id);
      assert.ok(existsSync(join(paths.cwd, "entered")), "no late success was replayed after cancellation");
    }
  });
}

for (const input of ["SIGINT", "double Ctrl-C", "Stop"] as const) {
  void test(`${input} releases the run even while a detached descendant holds the shell pipe`, { skip: process.platform === "win32" }, async (t) => {
    const paths = fixture();
    const pidFile = join(paths.cwd, "descendant");
    t.after(() => {
      if (existsSync(pidFile)) {
        try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* Already exited. */ }
      }
      rmSync(paths.root, { recursive: true, force: true });
    });
    writeFileSync(join(paths.cwd, "pipe-holder.cjs"), `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { detached: true, stdio: "inherit" });
      require("node:fs").writeFileSync("descendant", String(child.pid));
      child.unref();
    `);
    const command = 'if test -f release; then touch reran; else node pipe-holder.cjs; fi';
    const nested = input === "double Ctrl-C";
    const definition = `nestedPipe: { description: "Run the shell", input: {type: "object"}, output: {type: "boolean"},
      run: async (_input, context) => { await context.shell(${JSON.stringify(command)}); return true; } }`;
    writeFileSync(join(paths.cwd, "workflow.js"), nested ? "return await nestedPipe({});" : `await shell(${JSON.stringify(command)}); return true;`);
    const args = ["run", "--script", "workflow.js"];
    const keyboard = input !== "SIGINT";
    let first: ReturnType<typeof startCli>;
    if (keyboard) {
      const script = writeIsolatedCli(paths, definition, args);
      writeFileSync(script, `Object.defineProperty(process.stderr, "isTTY", { value: true });
        Object.assign(process.stdin, { isTTY: true, isRaw: false, setRawMode(mode) { this.isRaw = mode; return this; } });
        ${readFileSync(script, "utf8")}`);
      first = startCli(paths, [], script, true);
    } else first = startCli(paths, args);
    t.after(() => { first.child.kill("SIGKILL"); });
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, "detached pipe holder");
    const id = printedRunId(first.stderr());
    if (input === "Stop") first.child.stdin.write("s\x1b[C\r");
    else if (input === "SIGINT") first.child.kill("SIGINT");
    else {
      first.child.stdin.write("\x03");
      await waitFor(() => /Pausing….*Cancel pause/.test(first.stderr()), "pending pause");
      first.child.stdin.write("\x03");
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([first.done, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => { reject(new Error(`CLI still open after cancellation: ${first.stderr()}`)); }, 3500);
    })]).finally(() => { clearTimeout(deadline); });
    assert.equal(result.code, input === "Stop" ? 1 : 2, result.stderr);
    process.kill(Number(readFileSync(pidFile, "utf8")), 0); // The holder is still alive; its pipe cannot delay exit.
    const inspected = await startCli(paths, ["inspect", "--json"]).done;
    assert.equal(inspected.code, 0, inspected.stderr);
    const { sessions } = JSON.parse(inspected.stdout) as { sessions: PersistedSessionSummary[] };
    const persisted = sessions.flatMap(({ runs }) => runs).find(({ runId }) => runId === id);
    assert.equal(persisted?.state, input === "Stop" ? "stopped" : "interrupted");
    assert.deepEqual(persisted.replayablePaths, [], "no cancelled operation was journaled as a success");
    writeFileSync(join(paths.cwd, "release"), "");
    const resumed = nested ? runIsolatedCli(paths, definition, ["resume", id]) : await startCli(paths, ["resume", id]).done;
    assert.equal("status" in resumed ? resumed.status : resumed.code, input === "Stop" ? 1 : 0, resumed.stderr);
    if (input === "Stop") assert.match(resumed.stderr, /stopped and cannot be resumed or retried/);
    else assert.equal(printedRunId(resumed.stderr), id);
    assert.equal(existsSync(join(paths.cwd, "reran")), input !== "Stop", "cancelled shell must not replay as a success");
  });
}
