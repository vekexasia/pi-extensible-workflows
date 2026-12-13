import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ReadStream } from "node:tty";
import { runCli } from "../src/cli.js";
import { emulateTerminal, fixture, printedRunId, startCli, waitFor, withHome } from "./workflow-cli-fixture.js";

for (const action of ["pause", "narrow-stop", "narrow-cancel-pause", "cancel-pause", "double-ctrl-c", "stop", "bundle-ctrl-c"] as const) {
  void test(`foreground keyboard: ${action}`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const keyboard = new PassThrough();
    const stdin = Object.assign(keyboard, { isTTY: true, isRaw: false, setRawMode(mode: boolean) { this.isRaw = mode; return this; } });
    const rows = 5;
    const narrow = action.startsWith("narrow-");
    const stop = action === "stop" || action === "narrow-stop";
    const cancelPause = action === "cancel-pause" || action === "narrow-cancel-pause";
    const previousColumns = process.stderr.columns;
    Object.defineProperty(process.stderr, "columns", { configurable: true, value: narrow ? 32 : 80 });
    t.after(() => { Object.defineProperty(process.stderr, "columns", { configurable: true, value: previousColumns }); });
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
              run: async (_input, context) => { ${shell.replace("await shell", "await context.shell")} await context.shell("printf x >> drained"); return true; },
            },
          }});
        }
      `);
      writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [entry] }));
    }
    writeFileSync(join(paths.cwd, "workflow.js"), `
      phase("Preparing"); phase("Waiting");
      ${action === "pause" ? `const draining = drainingOperation({});
        await shell("touch waiting-for-phase; until test -f queue-phase; do sleep 0.05; done; touch phase-queued", { timeoutMs: 12000 });
        phase("Following"); await draining;` : shell}
      await shell("touch following");
      return "finished";
    `);
    let stderr = "";
    let stdout = "";
    let terminalOutput = "";
    const controller = new AbortController();
    t.after(() => { controller.abort(); });
    await withHome(paths.root, async () => {
      const completion = runCli(["run", "--script", "workflow.js", "--approve"], {
        cwd: paths.cwd, agentDir: paths.agentDir, isTTY: true, stdin: stdin as unknown as ReadStream,
        signal: controller.signal, bundleRecoveryUnsupported: action === "bundle-ctrl-c", stderr: (text) => { stderr += text; terminalOutput += text; },
      }, (text) => { stdout += text; terminalOutput += text; });
      const screen = () => emulateTerminal(terminalOutput, rows).screen.join("\n");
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
        if (stop) {
          keyboard.write("\x1b[C\r");
          await waitFor(() => /\[Cancel\] +Confirm Stop/.test(screen()), "Stop confirmation with Cancel focused");
          keyboard.write("\r");
          await waitFor(() => screen().includes("[Pause (P)]"), "the default action after cancelling Stop");
          keyboard.write("s");
          await waitFor(() => /\[Cancel\] +Confirm Stop/.test(screen()), "the Stop shortcut");
          keyboard.write("\x1b[C");
          await waitFor(() => /Cancel +\[Confirm Stop\]/.test(screen()), "visible destructive selection");
          keyboard.write("\r");
          assert.equal(await completion, 1, stderr);
          assert.match(stderr, /stopped and cannot be resumed or retried/);
          assert.equal(existsSync(join(paths.cwd, "counter")), false);
          for (const command of ["retry", "resume"]) {
            const refusal = await startCli(paths, [command, printedRunId(stderr), "--approve"]).done;
            assert.equal(refusal.code, 1, refusal.stderr);
            assert.match(refusal.stderr, /stopped.*cannot/);
          }
        } else {
          if (action === "pause") {
            // The second shell starts before Pause and queues a phase while the function is still draining.
            // Keep it admitted by waiting for its actual progress before requesting Pause.
            await waitFor(() => existsSync(join(paths.cwd, "waiting-for-phase")), "both admitted shells");
          }
          keyboard.write(cancelPause ? "p" : "\x03");
          await waitFor(() => (narrow ? /\[Cancel pause.*\] +Stop/.test(screen()) : /Pausing….*Cancel pause.*Finishing: [12] shell/.test(screen())), "a pending pause and active operation");
          if (action === "double-ctrl-c") keyboard.write("\x03");
          else {
            if (cancelPause) {
              keyboard.write("p");
              await waitFor(() => screen().includes("[Pause (P)]"), "the cancelled pause");
            }
            if (action === "pause") {
              writeFileSync(join(paths.cwd, "queue-phase"), "");
              await waitFor(() => /Finishing: 1 shell/.test(screen()), "second shell has finished ahead of the admitted function");
            }
            writeFileSync(join(paths.cwd, "release"), "");
          }
          assert.equal(await completion, cancelPause ? 0 : 2, stderr);
          if (cancelPause) {
            assert.equal(stdout, '"finished"\n');
            assert.match(screen(), /^"finished"$/m, "the result remains visible when stdout and stderr share a terminal");
          } else {
            const id = printedRunId(stderr);
            assert.ok(stderr.includes(`piewf resume ${id}`), stderr);
            const inspected = await startCli(paths, ["inspect", "--summary"]).done;
            assert.match(inspected.stdout, new RegExp(`${id} workflow interrupted${action === "pause" ? " \\(pause\\)" : " agents=0"}`));
            assert.equal(existsSync(join(paths.cwd, "following")), false);
            if (action === "pause") {
              assert.equal(readFileSync(join(paths.cwd, "counter"), "utf8"), "x");
              assert.equal(readFileSync(join(paths.cwd, "drained"), "utf8"), "x");
              const resumed = await startCli(paths, ["resume", id, "--approve"]).done;
              assert.equal(resumed.code, 0, resumed.stderr);
              assert.equal(printedRunId(resumed.stderr), id);
              assert.equal(readFileSync(join(paths.cwd, "drained"), "utf8"), "x");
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
