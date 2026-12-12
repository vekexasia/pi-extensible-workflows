import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { PersistedSessionSummary } from "../src/session-inspector.js";
import { fixture, printedRunId, runIsolatedCli, startCli, waitFor, writeIsolatedCli } from "./workflow-cli-fixture.js";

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
