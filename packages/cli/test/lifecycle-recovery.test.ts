import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createLaunchSnapshot, DEFAULT_SETTINGS, RunStore } from "pi-extensible-workflows";
import { fixture, printedRunId, startCli, waitFor } from "./workflow-cli-fixture.js";

for (const [command, decision] of [["resume", "answered"], ["retry", "answered"], ["resume", "pending"], ["retry", "pending"], ["resume", "new"], ["retry", "new"]] as const) {
  void test(`${command} ${decision} Pi checkpoint`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const id = randomUUID();
    const sessionId = SessionManager.inMemory(paths.cwd).getSessionId();
    const store = new RunStore(paths.cwd, sessionId, id, paths.root);
    const state = command === "retry" ? "failed" : "interrupted";
    await store.create({ id, workflowName: "approval", cwd: paths.cwd, sessionId, state, agents: [], agentSessions: [] }, createLaunchSnapshot({ script: `return await checkpoint({ name: "review", prompt: "Proceed?", context: null });`, args: null, metadata: { name: "approval" }, launchMode: "foreground", settings: DEFAULT_SETTINGS, models: ["openai/gpt"], tools: [], agentConfigurations: {}, schemas: [] }));
    if (decision !== "new") await store.awaitCheckpoint({ path: "checkpoint/review", name: "review", prompt: "Proceed?", context: null });
    if (decision === "answered") await store.answerCheckpoint("review", false);
    const result = await startCli(paths, [command, id]).done;
    if (decision === "answered") {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, '"rejected"\n');
      if (command === "resume") assert.equal(printedRunId(result.stderr), id);
      else assert.notEqual(printedRunId(result.stderr), id);
    } else {
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /checkpoint.*original Pi session/i);
      const inspected = await startCli(paths, ["inspect", "--summary"]).done;
      assert.match(inspected.stdout, new RegExp(`${id} approval ${state}`));
      if (decision === "new") {
        const blocked = printedRunId(result.stderr);
        assert.match(inspected.stdout, new RegExp(`${blocked} approval interrupted`));
      } else assert.doesNotMatch(result.stderr, /Run ID:/);
    }
  });
}

for (const action of ["resume", "retry"] as const) {
  void test(`${action} requires fresh approval for an approved project and keeps the original trust ceiling`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
    const entry = join(paths.cwd, ".pi", "project-function.mjs");
    writeFileSync(entry, `
      import { writeFileSync } from "node:fs";
      import { registerWorkflowExtension } from ${JSON.stringify(extension)};
      export default function () {
        registerWorkflowExtension({ version: "1.0.0", headline: "Project-only fixture", source: import.meta.url, functions: {
          projectOnly: { description: "Project operation", input: {type: "object"}, output: {type: "boolean"},
            run: (_input, context) => { writeFileSync(context.run.cwd + "/project-only", ""); return true; },
          },
        }});
      }
    `);
    writeFileSync(join(paths.cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["./project-function.mjs"] }));
    writeFileSync(join(paths.cwd, "workflow.js"), `
      await shell("touch entered; i=0; until test -f release; do i=$((i+1)); test $i -lt 240 || exit 1; sleep 0.05; done", { timeoutMs: 12000 });
      ${action === "retry" ? "await failOnce({});" : ""}
      return await projectOnly({});
    `);
    // Use an unjournaled failure so retry reaches a new project operation.
    if (action === "retry") {
      const globalEntry = join(paths.agentDir, "fail-once.mjs");
      writeFileSync(globalEntry, `
        import { existsSync, writeFileSync } from "node:fs";
        import { registerWorkflowExtension } from ${JSON.stringify(extension)};
        export default function () { registerWorkflowExtension({ version: "1.0.0", headline: "Fail once fixture", source: import.meta.url, functions: {
          failOnce: { description: "Fail once", input: {type: "object"}, output: {type: "boolean"}, run: (_input, context) => {
            const marker = context.run.cwd + "/allow";
            if (existsSync(marker)) return true;
            writeFileSync(marker, ""); throw new Error("first failure");
          } },
        }}); }
      `);
      writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions: [globalEntry] }));
    }
    for (const approved of [true, false]) {
      for (const name of ["release", "entered", "allow", "project-only"]) rmSync(join(paths.cwd, name), { force: true });
      const source = startCli(paths, ["run", "--script", "workflow.js", approved ? "--approve" : "--no-approve"]);
      t.after(() => { source.child.kill("SIGKILL"); });
      await waitFor(() => existsSync(join(paths.cwd, "entered")), "first operation starts");
      if (action === "resume") source.child.kill("SIGINT");
      else writeFileSync(join(paths.cwd, "release"), "");
      const first = await source.done;
      assert.equal(first.code, action === "resume" ? 2 : 1, first.stderr);
      const id = printedRunId(first.stderr);
      writeFileSync(join(paths.cwd, "release"), "");
      const forbidden = await startCli(paths, [action, id, ...(approved ? [] : ["--approve"])]).done;
      assert.equal(forbidden.code, 1, forbidden.stderr);
      assert.match(forbidden.stderr, approved ? /approval.*--approve/i : /original.*did not allow project/i);
      assert.doesNotMatch(forbidden.stderr, /Run ID:/);
      assert.equal(existsSync(join(paths.cwd, "project-only")), false);
      if (approved) {
        assert.match(first.stderr, new RegExp(`piewf ${action} ${id} --approve`));
        renameSync(entry, `${entry}.disabled`);
        const missing = await startCli(paths, [action, id, "--approve"]).done;
        assert.equal(missing.code, 1, missing.stderr);
        assert.match(missing.stderr, /Required workflow functions are unavailable:.*projectOnly/);
        assert.doesNotMatch(missing.stderr, /Run ID:/);
        renameSync(`${entry}.disabled`, entry);
        const recovered = await startCli(paths, [action, id, "--approve"]).done;
        assert.equal(recovered.code, 0, recovered.stderr);
        assert.equal(recovered.stdout, "true\n");
        if (action === "resume") assert.equal(printedRunId(recovered.stderr), id);
        else assert.notEqual(printedRunId(recovered.stderr), id);
      }
    }
  });
}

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
        assert.match(missing.stderr, /Required workflow functions are unavailable: projectOnly.*original.*approval.*not recorded.*new run/i);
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
  ["a block function", "{ function answer() { return 42; } } return answer();"],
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

for (const action of ["resume", "retry"] as const) {
  void test(`${action} checks required functions without requiring unused extensions`, async (t) => {
    const paths = fixture();
    t.after(() => { rmSync(paths.root, { recursive: true, force: true }); });
    const extension = fileURLToPath(new URL("../../../core/dist/src/index.js", import.meta.url));
    const writeExtension = (name: string, run: string) => {
      const entry = join(paths.agentDir, `${name}.mjs`);
      writeFileSync(entry, `
        import { existsSync } from "node:fs";
        import { registerWorkflowExtension } from ${JSON.stringify(extension)};
        export default function () { registerWorkflowExtension({ version: "1.0.0", headline: ${JSON.stringify(name)}, source: import.meta.url, functions: {
          ${name}: { description: "Fixture operation", input: {type: "object"}, output: {type: "boolean"}, run: ${run} },
        }}); }
      `);
      return entry;
    };
    const required = writeExtension("finishRun", `(_input, context) => {
      if (!existsSync(context.run.cwd + "/ready")) throw new Error("not ready");
      return true;
    }`);
    const unused = writeExtension("unusedFn", "() => true");
    const added = writeExtension("addedFn", "() => true");
    const configure = (...extensions: string[]) => { writeFileSync(join(paths.agentDir, "settings.json"), JSON.stringify({ extensions })); };
    configure(required, unused);
    const shell = action === "resume" ? 'touch entered; i=0; until test -f ready; do i=$((i+1)); test $i -lt 240 || exit 1; sleep 0.05; done' : "touch entered";
    writeFileSync(join(paths.cwd, "workflow.js"), `
      await shell(${JSON.stringify(shell)}, { timeoutMs: 12000 });
      const finish = ${action === "resume" ? "finishRun" : 'globalThis["finishRun"]'};
      const local = (({ unusedFn }) => {
        const globalThis = { unusedFn };
        return globalThis.unusedFn;
      })({ unusedFn: 42 });
      return { required: await finish({}), local, added: typeof addedFn };
    `);
    const first = startCli(paths, ["run", "--script", "workflow.js"]);
    t.after(() => { first.child.kill("SIGKILL"); });
    await waitFor(() => existsSync(join(paths.cwd, "entered")), "first operation starts");
    if (action === "resume") first.child.kill("SIGINT");
    const launched = await first.done;
    assert.equal(launched.code, action === "resume" ? 2 : 1, launched.stderr);
    const id = printedRunId(launched.stderr);
    writeFileSync(join(paths.cwd, "ready"), "");

    configure(unused, added);
    const refused = await startCli(paths, [action, id]).done;
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, /Required workflow functions are unavailable: finishRun/);
    assert.doesNotMatch(refused.stderr, /Run ID:/);

    configure(required, added);
    const recovered = await startCli(paths, [action, id]).done;
    assert.equal(recovered.code, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), { required: true, local: 42, added: "undefined" });
    if (action === "resume") assert.equal(printedRunId(recovered.stderr), id);
    else assert.notEqual(printedRunId(recovered.stderr), id);
  });
}
