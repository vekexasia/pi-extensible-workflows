import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { fixture, startCli } from "./workflow-cli-fixture.js";

for (const [binding, script] of [
  ["a sequence assignment", "total = 41, other = 1; return total + 1;"],
  ["initialization after an await", 'await shell("true"); await 1; total = 41; return total + 1;'],
] as const) {
  void test(`legacy recovery explains uncertain initialization with ${binding}`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const scriptPath = join(paths.cwd, "legacy.js");
    writeFileSync(scriptPath, script);
    const fresh = await startCli(paths, ["run", "--script", scriptPath]).done;
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.equal(fresh.stdout, "42\n");

    const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
    const expectedRuns: string[] = [];
    for (const [action, state] of [["resume", "interrupted"], ["retry", "failed"]] as const) {
      const id = randomUUID();
      await new RunStore(paths.cwd, sessionId, id, paths.root).create({ id, workflowName: "legacy", cwd: paths.cwd, sessionId, state, agents: [], agentSessions: [] }, createLaunchSnapshot({ script, args: null, metadata: { name: "legacy" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
      expectedRuns.push(`${sessionId} ${id} legacy ${state}`);
      await t.test(action, async () => {
        const result = await startCli(paths, [action, id]).done;
        assert.equal(result.code, 1, result.stderr);
        assert.match(result.stderr, /could not verify initialization or availability for: total/i);
        assert.doesNotMatch(result.stderr, /required workflow functions are unavailable|restore .*extensions|project access/i);
        assert.doesNotMatch(result.stderr, /Run ID:/);
      });
    }
    const inspection = await startCli(paths, ["inspect", sessionId, "--summary"]).done;
    assert.equal(inspection.code, 0, inspection.stderr);
    assert.deepEqual(inspection.stdout.trim().split("\n").map((line) => line.split(" ").slice(0, 4).join(" ")).sort(), expectedRuns.sort());
  });
}
