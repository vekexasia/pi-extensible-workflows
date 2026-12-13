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
