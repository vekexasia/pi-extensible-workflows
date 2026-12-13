import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { fixture, printedRunId, startCli } from "./workflow-cli-fixture.js";

void test("legacy resume and retry do not acquire project access from current approval", async (t) => {
  const paths = fixture();
  t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
  const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
  writeFileSync(join(paths.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["./project-function.mjs"] }));
  writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  writeFileSync(join(paths.cwd, ".pi", "project-function.mjs"), `
    import { writeFileSync } from "node:fs";
    import { registerWorkflowExtension } from ${JSON.stringify(extension)};
    export default function () { registerWorkflowExtension({ version: "1.0.0", headline: "Legacy trust fixture", source: import.meta.url, functions: {
      projectOnly: { description: "Project operation", input: {type: "object"}, output: {type: "boolean"},
        run: (_input, context) => { writeFileSync(context.run.cwd + "/project-only", ""); return true; },
      },
    }}); }
  `);
  const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
  for (const action of ["resume", "retry"] as const) {
    const state = action === "resume" ? "interrupted" : "failed";
    // These are pre-upgrade snapshots: neither project trust nor the function inventory was recorded.
    for (const needsProject of [true, false]) {
      const useFunction = action === "resume" ? "projectOnly" : 'globalThis["projectOnly"]';
      const script = needsProject ? `
        function local() {
          { function projectOnly() { return false; } }
          projectOnly = () => true;
          return projectOnly();
        }
        local();
        await shell("touch recovery-started");
        const finish = ${useFunction};
        projectOnly = local;
        return await finish({});
      ` : 'return typeof projectOnly;';
      const id = randomUUID();
      await new RunStore(paths.cwd, sessionId, id, paths.root).create({ id, workflowName: "legacy", cwd: paths.cwd, sessionId, state, agents: [], agentSessions: [] }, createLaunchSnapshot({ script, args: null, metadata: { name: "legacy" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
      if (needsProject) {
        const blocked = await startCli(paths, [action, id, "--approve"]).done;
        assert.equal(blocked.code, 1, blocked.stderr);
        assert.match(blocked.stderr, /original.*project.*not recorded.*without --approve.*new run/i);
        assert.doesNotMatch(blocked.stderr, /Run ID:/);
        const before = await startCli(paths, ["inspect", "--summary"]).done;
        assert.match(before.stdout, new RegExp(`${id} legacy ${state}`));
        const missing = await startCli(paths, [action, id]).done;
        const after = await startCli(paths, ["inspect", "--summary"]).done;
        assert.equal(existsSync(join(paths.cwd, "recovery-started")), false, missing.stderr);
        assert.equal(missing.code, 1, missing.stderr);
        assert.match(missing.stderr, /original.*approval.*not recorded.*new run/i);
        assert.match(missing.stderr, /could not verify initialization or availability for: projectOnly/i);
        assert.doesNotMatch(missing.stderr, /Run ID:/);
        assert.equal(after.stdout, before.stdout);
      } else {
        const recovered = await startCli(paths, [action, id]).done;
        assert.equal(recovered.code, 0, recovered.stderr);
        assert.equal(recovered.stdout, '"undefined"\n');
      }
      assert.equal(existsSync(join(paths.cwd, "project-only")), false);
    }
  }
});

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
