import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { fixture, printedRunId, startCli } from "./workflow-cli-fixture.js";

for (const [binding, script] of [
  ["an implicit global", "total = 41; return total + 1;"],
  ["an implicit global after a shell operation", 'await shell("true"); total = 41; return total + 1;'],
  ["a block function", "{ function answer() { return 42; } } return answer();"],
  ["a helper declared before global initialization", "const f = () => total; total = 41; return f() + 1;"],
  ["a globalThis assignment", "globalThis.total = 41; return total + 1;"],
] as const) {
  for (const action of ["resume", "retry"] as const) {
    void test(`${action} a legacy run using ${binding}`, async (t) => {
      const paths = fixture();
      t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
      const id = randomUUID();
      const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
      const state = action === "resume" ? "interrupted" : "failed";
      await new RunStore(paths.cwd, sessionId, id, paths.root).create({ id, workflowName: "legacy", cwd: paths.cwd, sessionId, state, agents: [], agentSessions: [] }, createLaunchSnapshot({ script, args: null, metadata: { name: "legacy" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
      const result = await startCli(paths, [action, id]).done;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "42\n");
      if (action === "resume") assert.equal(printedRunId(result.stderr), id);
      else assert.notEqual(printedRunId(result.stderr), id);
    });
  }
}

const marker = 'await shell("touch recovery-started");';
const unverifiedProjectFunction = /could not verify initialization or availability for: projectOnly/i;
for (const [dependency, script, guidance] of [
  ["a conditional global assignment", `${marker} if (args && args.mock) projectOnly = () => true; return await projectOnly({});`, unverifiedProjectFunction],
  ["a call before a global assignment", "await projectOnly({}); projectOnly = () => 1; return 1;", unverifiedProjectFunction],
  ["a call after a shell operation before a global assignment", `${marker} await projectOnly({}); projectOnly = () => 1; return 1;`, unverifiedProjectFunction],
  ["a computed global lookup", `${marker} return await globalThis[args.function]({});`, /Cannot verify workflow function dependencies/],
] as const) {
  for (const action of ["resume", "retry"] as const) {
    void test(`${action} refuses a legacy run with ${dependency} before execution`, async (t) => {
      const paths = fixture();
      t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
      const id = randomUUID();
      const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
      const state = action === "resume" ? "interrupted" : "failed";
      await new RunStore(paths.cwd, sessionId, id, paths.root).create({ id, workflowName: "legacy", cwd: paths.cwd, sessionId, state, agents: [], agentSessions: [] }, createLaunchSnapshot({ script, args: { function: "projectOnly" }, metadata: { name: "legacy" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
      const result = await startCli(paths, [action, id]).done;
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, guidance);
      assert.doesNotMatch(result.stderr, /Run ID:/);
      assert.equal(existsSync(join(paths.cwd, "recovery-started")), false);
      const inspection = await startCli(paths, ["inspect", "--summary"]).done;
      assert.equal(inspection.code, 0, inspection.stderr);
      assert.deepEqual(inspection.stdout.trim().split("\n").map((line) => line.split(" ").slice(0, 4)), [[sessionId, id, "legacy", state]]);
    });
  }
}
