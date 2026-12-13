import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { fixture, printedRunId, runIsolatedCli, startCli, waitFor, writeIsolatedCli } from "./workflow-cli-fixture.js";

// The crash kills the CLI's timeout. The detached shell must also have its own exit condition.
const boundedRelease = 'i=0; until test -f release; do i=$((i+1)); test $i -lt 240 && test -d "$PWD" || exit 1; sleep 0.05; done';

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
      await shell(${JSON.stringify(`printf x >> entered; ${boundedRelease}`)}, { timeoutMs: 12000 });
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
  writeFileSync(join(paths.cwd, "workflow.js"), `await shell("printf x >> counter"); await cliRetryOwner({}); await shell(${JSON.stringify(`touch entered; ${boundedRelease}`)}, { timeoutMs: 12000 }); return "done";`);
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

void test("retry preserves a retention-eligible source during slow recovery preparation", async (t) => {
  const paths = fixture();
  t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
  const id = randomUUID();
  const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
  const store = new RunStore(paths.cwd, sessionId, id, paths.root);
  await store.create({ id, workflowName: "retained", cwd: paths.cwd, sessionId, state: "failed", agents: [], agentSessions: [] }, createLaunchSnapshot({ script: "return 42;", args: null, metadata: { name: "retained" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
  await store.complete("saved-operation", "saved");
  const journal = readFileSync(join(store.directory, "journal.json"), "utf8");
  utimesSync(join(store.directory, "state.json"), new Date(0), new Date(0));
  writeFileSync(join(paths.agentDir, "pi-extensible-workflows", "settings.json"), JSON.stringify({ retention: { olderThanDays: 1 } }));
  const script = writeIsolatedCli(paths, "", ["retry", id, "--approve"]);
  const code = readFileSync(script, "utf8").replace("functions: {  }", 'functions: {}, modelAliases: { slow: { resolve: async () => { await new Promise(resolve => setTimeout(resolve, 500)); return "openai/gpt-4o"; } } }');
  writeFileSync(script, code);
  const result = await startCli(paths, [], script).done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "42\n");
  assert.equal((await store.load()).run.state, "failed");
  assert.equal(readFileSync(join(store.directory, "journal.json"), "utf8"), journal);
  const child = new RunStore(paths.cwd, sessionId, printedRunId(result.stderr), paths.root);
  assert.equal((await child.load()).run.parentRunId, id);
});

void test("a configured workflow extension without lifecycle controls still runs ordinary workflows", async (t) => {
  const paths = fixture();
  t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
  const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
  const configured = join(paths.agentDir, "configured-host.mjs");
  writeFileSync(configured, `
    import workflowExtension from ${JSON.stringify(extension)};
    export default function (pi) {
      workflowExtension({ ...pi, registerTool(definition) {
        const copy = { ...definition };
        for (const symbol of Object.getOwnPropertySymbols(copy)) delete copy[symbol];
        if (copy.name !== "workflow_retry") pi.registerTool(copy);
      } });
    }
  `);
  writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [configured] }));
  writeFileSync(join(paths.cwd, "workflow.js"), "return 42;");
  const launched = await startCli(paths, ["run", "--script", "workflow.js"]).done;
  assert.equal(launched.code, 0, launched.stderr);
  assert.equal(launched.stdout, "42\n");
  const recovery = await startCli(paths, ["resume", printedRunId(launched.stderr)]).done;
  assert.equal(recovery.code, 1, recovery.stderr);
  assert.match(recovery.stderr, /does not support CLI lifecycle controls/);
});
