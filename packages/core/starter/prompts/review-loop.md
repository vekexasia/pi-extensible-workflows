---
description: Implement a task with the developer-and-reviewer loop workflow
argument-hint: "<task> [max iterations]"
---

Run the bundled `reviewLoop` workflow for this task. Do not implement it yourself.

Launch it with the `workflow` tool: a named run whose script normalizes the task argument before calling `reviewLoop`:

```javascript
const input = typeof args === "string" ? { task: args } : args;
const task = input?.task;
if (typeof task !== "string" || task.trim().length === 0) throw new Error("reviewLoop requires a non-empty task");
return await reviewLoop(input);
```

If a max iteration count is given, pass `maxIterations` too. If I asked for a shared or persistent reviewer, pass `sharedReviewer: true`. Leave the run in the background unless I asked to wait.

When the run completes, report whether the reviewer passed the implementation, how many iterations ran, and any remaining findings.

Task:

$@
