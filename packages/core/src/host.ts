import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";
import { copyToClipboard, getAgentDir, ModelSelectorComponent, SettingsManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ExtensionToolContext, type ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { FairAgentScheduler, getAgentAttempts, WorkflowAgentExecutor, localAgentTransport, type AgentActivity, type AgentAttempt, type AgentExecutionRoot, type AgentProgress, type AgentProviderFailure, type AgentProviderRecovery } from "./agent-execution.js";
import { RunLifecycle, WorkflowEventPublisher, evidenceBridge, hostSessionContext, nextNamedOccurrence, withWorkflowFunctions, withoutActiveShells, workflowRunContext, type WorkflowEventSink, type WorkflowRunRecord, type WorkflowToolUpdate } from "./host-runtime.js";
import { createWorkflowRecovery, persistedFailure, type ModelRegistryCapability, type WorkflowRecoveryContext } from "./host-recovery.js";
import { registerWorkflowNavigator, type WorkflowNavigatorDependencies } from "./host-navigator.js";
import { acquireSessionLease, isPersistedRun, listPersistedSessionIds, listRunIds, RunStore, SessionLease, structuralPath as operationPath } from "./persistence.js";
import { retainTerminalRuns } from "./retention.js";
import type { PersistedRun, WorktreeReference } from "./persistence.js";
import { validateBudget, WorkflowBudgetRuntime } from "./budget.js";
import { SerialLane, asWorkflowError, createLaunchSnapshot, errorCode, errorText, fail, isNodeError, jsonValue, modelAliasErrorName, object, parseModelReference, positiveInteger, reachableTools, resolveModelReference, VIRTUAL_MODEL_PROVIDER, sanitizeDisplayText, validateModelAliases } from "./utils.js";
import { loadCodemodeToolsSetting, preflight, resolveAgentResourcePolicy, scriptWorkflowFunctionReferences, staticAgentPreparationOptions, resolveWorkflowSettings, validateCheckpoint, validateModelAliasAvailability, validateWorkflowLaunchWithRegistry, workflowProjectSettingsPath, workflowSettingsPath, workflowToolExposure } from "./validation.js";
import { beginWorkflowExtensionLoading, loadingRegistry, resetWorkflowRegistryIfIdle, retainWorkflowRegistry, type WorkflowRegistryApi } from "./registry.js";
import { agentHandleTurnPath, agentIdentityPath, agentWorktree, encoded, executeShellCommand, persistActiveAgentAttempt, persistAgentAttempts, readShellResult, runWorkflow, shellIdentityPath, toolIdentityPath } from "./execution.js";
import { prepareScriptToolLoadout, scriptTool, scriptToolContext, scriptToolValue, validateScriptToolReferences } from "./script-tools.js";
import backgroundWidget, { type AgentsOpener, type BackgroundSubagent, type BackgroundWidgetAPI } from "./background-widget.js";
import { createTrajectoryRunLoader, createTrajectoryRunMetadataLoader, createTrajectorySubagentLoader, createTrajectorySubagentMetadataLoader, createTrajectoryTranscriptLoader, trajectoryRunUsage, type TrajectoryActionRequest, type TrajectoryActionResult, type TrajectorySubagent } from "./trajectory.js";
import { getTrajectoryHost, type TrajectoryPublisherProvider } from "./trajectory-host-handle.js";
import { getSubagentManager } from "./subagent-manager-handle.js";
import { getSubagentsHandle } from "./subagent-actions-handle.js";
import { runAgentsWorkspace, type AgentsWorkspaceLoop } from "./agents-command.js";
import { createPiActionUi, uiHostCapabilities } from "./pi-action-ui.js";
import { createWorkflowActionProvider } from "./workflow-actions.js";
import { openAgentsWorkspace, type OpenAgentsWorkspace } from "./agents-workspace.js";
import { createSessionAgentsSource, type SessionAgentsScope } from "./session-agents.js";
import { openSessionTranscript } from "./session-transcript.js";
import { createTranscriptView } from "./transcript-components.js";
import { HARD_TERMINAL_RUN_STATES, LAUNCH_SNAPSHOT_IDENTITY_VERSION, THINKING_LEVELS, WORKFLOW_AGENT_STATE_CHANGED_EVENT, WORKFLOW_BLOCKED_EVENT, WORKFLOW_PHASE_CHANGED_EVENT, WORKFLOW_RUN_STARTED_EVENT, WORKFLOW_RUN_STATE_CHANGED_EVENT, WorkflowError, type WorkflowFunction, isContextFileScope, isExternallyEndedRunState, isHardTerminalRunState, type AgentAccounting, type AgentIdentity, type AgentRecord, type AgentResourcePolicy, type AgentTransport, type JsonValue, type LaunchSnapshot, type LiveSessionHandoff, type HardTerminalRunState, type ModelSpec, type PreparedAgentSession, type RunState, type ShellIdentity, type ShellOptions, type ShellResult, type ToolIdentity, type WorkflowAgentSession, type WorkflowErrorCode, type WorkflowMetadata, type WorkflowModelAliasResolverContext, type WorkflowSettings, type WorkflowScriptCall, type WorkflowSettingsResolution, type WorkflowWorktreeReference } from "./types.js";
import type { SubagentManagerContext } from "../subagents/src/contracts.js";
import { SETTLED_AGENT_STATES, catalogResultValue, formatWorkflowCatalog, styledTextBlock, textBlock, workflowCatalogBlock, workflowControlCall, workflowControlResult, workflowProgressBlock, type WorkflowProgressRenderState } from "./host-view.js";
import { DELIVERY_LIMIT_BYTES, ForegroundDeliveryController, markWorkflowFailureDiagnostics, WORKFLOW_LOG_ENTRY, completionDescriptor, completionDeliveryFromStore, createWorkflowFailureDiagnostics, failureDiagnosticsFrom, formatWorkflowFailure, formatWorkflowFailureDelivery, formatWorkflowFailureDeliveryFallback, formatWorkflowFailureDiagnostics, isWorkflowFailureDiagnostics, serializeWorkflowFailureDiagnostics, utf8Prefix, type CompletionDeliveryContext, type ForegroundDelivery, type ForegroundDetachResult, type WorkflowLogEntry } from "./host-delivery.js";

export type WorkflowExtensionAPI = Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "getThinkingLevel" | "on" | "registerCommand" | "registerTool" | "sendMessage"> & Partial<Pick<ExtensionAPI, "getAllTools">> & Pick<BackgroundWidgetAPI, "events" | "registerEntryRenderer" | "registerShortcut">;

export {
  agentBreadcrumb,
  agentBreadcrumbParts,
  formatBudgetStatus,
  formatNavigatorDashboard,
  formatNavigatorRun,
  formatStalledDuration,
  formatWorkflowPhaseDashboard,
  formatWorkflowProgress,
  navigatorAttentionSort,
  truncateWorkflowProgress,
} from "./host-view.js";
export { buildWorkflowPhaseModel, buildWorkflowPhaseTree, navigateWorkflowPhaseTree, preserveWorkflowPhaseSelection, preserveWorkflowPhaseTreeSelection, workflowPhaseTreeInitialExpanded, workflowPhaseTreeVisibleNodes } from "./host-phases.js";
export type {
  WorkflowPhaseAgentCounts,
  WorkflowPhaseModel,
  WorkflowPhaseSelection,
  WorkflowPhaseState,
  WorkflowPhaseTree,
  WorkflowPhaseTreeDirection,
  WorkflowPhaseTreeNode,
  WorkflowPhaseTreeNodeKind,
  WorkflowPhaseTreeSelection,
  WorkflowPhaseView,
} from "./host-phases.js";
export type { WorkflowProgressStyles } from "./host-view.js";
export { formatWorkflowFailure, formatWorkflowFailureDelivery, formatWorkflowFailureDiagnostics } from "./host-delivery.js";
export { RunLifecycle } from "./host-runtime.js";

const INTERNAL_WORKFLOW_TOOLS: readonly string[] = ["workflow", "workflow_respond", "workflow_stop", "workflow_status", "workflow_resume", "workflow_retry", "workflow_catalog"];
const SHUTDOWN_TERMINAL_RUN_STATES: ReadonlySet<string> = new Set(["completed", "failed", "stopped", "budget_exhausted"]);
function snapshotResourcePolicy(snapshot: Readonly<LaunchSnapshot>, cwd: string, projectTrusted: boolean, globalSettingsPath: string): AgentResourcePolicy {
  const selectors = snapshot.settings;
  const empty = { skills: [], extensions: [] };
  const effective = { skills: selectors.skills ?? [], extensions: selectors.extensions ?? [], ...(selectors.tools === undefined ? {} : { tools: selectors.tools }) };
  const source = { ...(selectors.skills === undefined ? {} : { skills: selectors.skills }), ...(selectors.extensions === undefined ? {} : { extensions: selectors.extensions }), ...(selectors.tools === undefined ? {} : { tools: selectors.tools }) };
  return { globalSettingsPath, projectSettingsPath: workflowProjectSettingsPath(cwd), projectTrusted, global: empty, project: empty, effective, unmatchedSkills: [], unmatchedExtensions: [], unmatchedTools: [], selectorSources: { global: source, project: {} } };
}
type WorkflowLaunchSettings = { settings: Readonly<WorkflowSettings>; resolution: WorkflowSettingsResolution; resourcePolicy: AgentResourcePolicy };
function workflowLaunchSettings(cwd: string, projectTrusted: boolean, globalSettingsPath: string, concurrency?: number): WorkflowLaunchSettings {
  const resolution = resolveWorkflowSettings(cwd, projectTrusted, globalSettingsPath);
  const settings = Object.freeze({ ...resolution.effective, ...(concurrency === undefined ? {} : { concurrency }) });
  return { settings, resolution, resourcePolicy: resolveAgentResourcePolicy(cwd, projectTrusted, globalSettingsPath) };
}
function frozenResourcePolicy(policy: AgentResourcePolicy): () => AgentResourcePolicy { return () => structuredClone(policy); }
function resumedSnapshotSettings(snapshot: Readonly<LaunchSnapshot>, resolution: WorkflowSettingsResolution, modelAliases: Readonly<Record<string, string>>): { settings: WorkflowSettings; settingsSources?: NonNullable<LaunchSnapshot["settingsSources"]> } {
  const settings: WorkflowSettings = { ...snapshot.settings, concurrency: snapshot.settingsSources === undefined || snapshot.settingsSources.concurrency === "per-run options" ? snapshot.settings.concurrency : resolution.effective.concurrency, backgroundWidget: resolution.effective.backgroundWidget ?? true, ...(resolution.effective.skills === undefined ? {} : { skills: resolution.effective.skills }), ...(resolution.effective.extensions === undefined ? {} : { extensions: resolution.effective.extensions }), ...(resolution.effective.tools === undefined ? {} : { tools: resolution.effective.tools }), ...(resolution.effective.retention === undefined ? {} : { retention: resolution.effective.retention }), modelAliases };
  const settingsSources = snapshot.settingsSources === undefined ? undefined : { ...snapshot.settingsSources, modelAliases: resolution.sources.modelAliases, ...(resolution.sources.skills === undefined ? {} : { skills: resolution.sources.skills }), ...(resolution.sources.extensions === undefined ? {} : { extensions: resolution.sources.extensions }), ...(resolution.sources.tools === undefined ? {} : { tools: resolution.sources.tools }), ...(resolution.sources.retention === undefined ? {} : { retention: resolution.sources.retention }), concurrency: snapshot.settingsSources.concurrency === "per-run options" ? "per-run options" : resolution.sources.concurrency };
  return { settings, ...(settingsSources === undefined ? {} : { settingsSources }) };
}
function mainAgentError(error: unknown): WorkflowError {
  const typed = asWorkflowError(error);
  const presented = new WorkflowError(typed.code, formatWorkflowFailure(typed));
  Object.assign(presented, typed);
  return presented;
}
/** The structured counterpart of {@link completionControlContent}: the result without the persisted run, with the full value. */
function completionControlValue(result: Readonly<Record<string, unknown>>, controlRunId?: string): Record<string, unknown> {
  const record: Record<string, unknown> = { ...(controlRunId === undefined ? {} : { runId: controlRunId }), ...result };
  delete record.run;
  delete record.completion;
  return record;
}
function completionControlContent(result: unknown, controlRunId?: string): string {
  const record = object(result) ? { ...result } : undefined;
  if (record && controlRunId !== undefined && record.runId === undefined) record.runId = controlRunId;
  const completion = record && object(record.completion) ? record.completion : undefined;
  if (!record || !completion || typeof completion.content !== "string") {
    const serialized = JSON.stringify(record ?? result);
    return typeof serialized === "string" ? serialized : String(result);
  }
  let value: unknown;
  try { value = JSON.parse(completion.content) as unknown; }
  catch { value = completion.content; }
  delete record.value;
  delete record.completion;
  delete record.run;
  return JSON.stringify({ ...record, value });
}
export function formatWorkflowPreview(args: { script?: unknown; scriptPath?: unknown; name?: unknown; description?: unknown }): string {
  const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "workflow";
  if (typeof args.script !== "string" || !args.script.trim()) return `workflow ${name}`;
  return [`workflow ${name}`, typeof args.description === "string" && args.description.trim() ? args.description.trim() : ""].filter(Boolean).join("\n");
}
export const WORKFLOW_TOOL_LABEL = "Workflow";
export const WORKFLOW_TOOL_DESCRIPTION = "Run a deterministic JavaScript workflow with a named inline or file-backed parallel-to-summary path by default. Scripts call this session's tools as `await tools.<name>(args)`, outside withWorktree: a tool resolves to its text unless its description gives a `tools.<name>(args)` result shape, and failures reject"
export const WORKFLOW_TOOL_PROMPT_SNIPPET = "Run a deterministic, resumable JavaScript workflow. Prefer a named inline script that fans out independent work with parallel(...), awaits the keyed results before interpolating them into one summarizing agent(...), and returns. Provide exactly one of script or scriptPath and a non-empty name. Registered catalog functions are available as globals inside the script; call them there, for example return await someFunction(args). Advanced controls include registered functions, outputSchema, budgets, checkpoints, worktrees, retry/resume, CLI export, and pipelines. Runs are in the background by default; completion arrives as a follow-up message. Set foreground: true when the caller must wait for the final value. Manage runs from the interactive /workflow picker; use workflow_status, workflow_resume, workflow_retry, workflow_stop, and workflow_respond for explicit tool controls. If a foreground call detaches before its result is accepted, its terminal success or failure is promoted to one follow-up message. Foreground results include the completed run ID. Recovery inherits the source launch mode; legacy snapshots without launchMode recover in the background. Set foreground: true or false on workflow_resume/workflow_retry to override it; foreground recovery waits for terminal value and run details, while background recovery returns immediately and delivers completion or failure as a follow-up. After failure follow-ups, especially CANCELLED or interrupted runs, call workflow_status({ runId }) before recovery or replacement work, then pass its state as expectedState to workflow_retry/workflow_resume so recovery cannot act on a state that changed. Recovery map: agent(..., { retries }) reruns one agent call in the same run for transient failures; workflow_retry({ runId, expectedState?, foreground? }) replays a failed run into a child; workflow_resume({ runId, expectedState?, budget?, foreground? }) continues a budget_exhausted run; parentRunId on a new launch only borrows named worktrees and never replays or resumes."
export const WORKFLOW_TOOL_PARAMETERS = Type.Object({
  name: Type.String({ description: "Required non-empty workflow name" }),
  description: Type.Optional(Type.String({ description: "Optional human-readable workflow description" })),
  script: Type.Optional(Type.String({ description: "Immutable inline workflow source; provide exactly one of script or scriptPath" })),
  scriptPath: Type.Optional(Type.String({ description: "Path to a JavaScript workflow file, read once at launch and persisted as the inline source; provide exactly one of script or scriptPath" })),
  args: Type.Optional(Type.Unknown({ description: "JSON-compatible values available inside the workflow script as args" })),
  foreground: Type.Optional(Type.Boolean({ description: "Wait for completion instead of the default background launch" })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 16, description: "Advanced: optional per-run active-agent limit" })),
  budget: Type.Optional(Type.Unknown({ description: "Advanced: optional aggregate soft and hard run budgets" })),
  parentRunId: Type.Optional(Type.String({ description: "Advanced: terminal run whose named worktrees may be reused" })),
}, { additionalProperties: false });
export const WORKFLOW_STATUS_PARAMETERS = Type.Object({ runId: Type.String({ description: "Workflow run ID visible in the current project" }) }, { additionalProperties: false });
export const WORKFLOW_RETRY_PARAMETERS = Type.Object({ runId: Type.String({ description: "Explicit failed workflow run ID" }), expectedState: Type.Optional(Type.String({ description: "Persisted source state observed before recovery" })), foreground: Type.Optional(Type.Boolean({ description: "Override the source launch mode for this recovery" })) });
// Structured results codemode scripts receive instead of the JSON text; nested records stay loose so they cannot drift from persistence.
const WORKFLOW_ERROR_OUTPUT = Type.Object({ code: Type.String(), message: Type.String() });
const WORKFLOW_LAUNCH_OUTPUT = Type.Object({ runId: Type.String(), state: Type.String(), detached: Type.Optional(Type.Boolean()), value: Type.Optional(Type.Unknown()) });
const WORKFLOW_STATUS_OUTPUT = Type.Object({ runId: Type.String(), workflowName: Type.String(), state: Type.String(), error: Type.Optional(WORKFLOW_ERROR_OUTPUT), failedAt: Type.Optional(Type.String()), budget: Type.Optional(Type.Unknown()), usage: Type.Optional(Type.Unknown()), phase: Type.Optional(Type.String()), delivery: Type.Optional(Type.Object({ mode: Type.String(), state: Type.String() })), agents: Type.Array(Type.Object({ id: Type.String(), label: Type.Optional(Type.String()), path: Type.String(), state: Type.String(), lastEventAt: Type.Optional(Type.Number()), accounting: Type.Optional(Type.Unknown()) })) });
const WORKFLOW_STOP_OUTPUT = Type.Object({ runId: Type.String(), state: Type.String(), stopped: Type.Boolean(), reason: Type.Optional(Type.String()) });
const WORKFLOW_RECOVERY_OUTPUT = Type.Object({ state: Type.String(), runId: Type.Optional(Type.String()), parentRunId: Type.Optional(Type.String()), proposalId: Type.Optional(Type.String()), value: Type.Optional(Type.Unknown()) });
const WORKFLOW_RESPOND_OUTPUT = Type.Object({ state: Type.String(), approved: Type.Boolean(), reason: Type.String(), accepted: Type.Optional(Type.Boolean()), runId: Type.Optional(Type.String()), value: Type.Optional(Type.Unknown()) });
const WORKFLOW_CATALOG_ALIAS_OUTPUT = Type.Object({ name: Type.String(), kind: Type.String(), provenance: Type.String(), version: Type.Optional(Type.String()), headline: Type.Optional(Type.String()) });
// The index without a name; with one, the function, the model alias, or { error }.
const WORKFLOW_CATALOG_OUTPUT = Type.Union([
  Type.Object({ functions: Type.Array(Type.Object({ name: Type.String(), description: Type.String(), input: Type.Unknown() })), modelAliasEntries: Type.Optional(Type.Array(WORKFLOW_CATALOG_ALIAS_OUTPUT)), settings: Type.Optional(Type.Unknown()) }),
  Type.Object({ name: Type.String(), version: Type.String(), headline: Type.String(), description: Type.String(), input: Type.Unknown(), output: Type.Unknown() }),
  WORKFLOW_CATALOG_ALIAS_OUTPUT,
  Type.Object({ error: Type.Object({ code: Type.String(), name: Type.String(), message: Type.String() }) }),
]);

function workflowToolUpdate(run: PersistedRun): WorkflowToolUpdate {
  //NOTE: renderers read details.run; the partial text stays O(1) so high-frequency updates never format the whole tree.
  const done = run.agents.filter((agent) => SETTLED_AGENT_STATES.has(agent.state)).length;
  return { content: [{ type: "text", text: `Workflow: ${run.workflowName} (${String(done)}/${String(run.agents.length)} done) [${run.state}]` }], details: { runId: run.id, run } };
}
function agentWithProgress(agent: AgentRecord, progress: AgentProgress): AgentRecord {
  const next = { ...agent, accounting: progress.accounting, toolCalls: progress.toolCalls };
  if (progress.state !== undefined) {
    next.model = progress.state.model;
    next.tools = progress.state.tools;
    if (progress.state.systemPrompt !== undefined) next.systemPrompt = progress.state.systemPrompt;
  }
  delete next.activity;
  if (progress.lastEventAt !== undefined) next.lastEventAt = progress.lastEventAt;
  return next;
}

type WorkflowToolResult = { runId?: string; run?: PersistedRun; value?: JsonValue; preview?: string };
function isWorkflowToolResult(value: unknown): value is WorkflowToolResult {
  return object(value) && (value.runId === undefined || typeof value.runId === "string") && (value.run === undefined || isPersistedRun(value.run)) && (value.value === undefined || jsonValue(value.value)) && (value.preview === undefined || typeof value.preview === "string");
}

function deliver(pi: WorkflowExtensionAPI, content: string, triggerTurn: boolean): void {
  if (typeof pi.sendMessage !== "function") return;
  pi.sendMessage({ customType: "workflow", content, display: true }, { deliverAs: "followUp", triggerTurn });
}
const WORKFLOW_WARNING_ENTRY = "workflow-warning";
const PROGRESS_COALESCE_MS = 100;
interface WorkflowWarningEntry { message: string }
function deliverWarning(pi: WorkflowExtensionAPI, content: string): void {
  pi.appendEntry<WorkflowWarningEntry>(WORKFLOW_WARNING_ENTRY, { message: content });
}

function projectTrusted(ctx: unknown): boolean {
  const check = object(ctx) ? ctx.isProjectTrusted : undefined;
  return typeof check === "function" ? Boolean(Reflect.apply(check, ctx, [])) : true;
}
function asFn(value: unknown): ((...args: never[]) => unknown) | undefined { return typeof value === "function" ? value as (...args: never[]) => unknown : undefined; }
function completionContext(ctx: unknown): CompletionDeliveryContext {
  const host = object(ctx) ? ctx : undefined;
  if (!host) return {};
  const getContextUsage = asFn(host.getContextUsage);
  const getModel = () => {
    const model = object(ctx) && object(ctx.model) ? ctx.model : undefined;
    const contextWindow = typeof model?.contextWindow === "number" ? model.contextWindow : undefined;
    const maxTokens = typeof model?.maxTokens === "number" ? model.maxTokens : undefined;
    return contextWindow === undefined && maxTokens === undefined ? undefined : { ...(contextWindow === undefined ? {} : { contextWindow }), ...(maxTokens === undefined ? {} : { maxTokens }) };
  };
  return {
    ...(getContextUsage ? { getContextUsage: () => Reflect.apply(getContextUsage, ctx, []) as ReturnType<NonNullable<CompletionDeliveryContext["getContextUsage"]>> } : {}),
    getModel,
  };
}
type PiHostCapabilities = { registerEntryRenderer?: ExtensionAPI["registerEntryRenderer"]; events?: WorkflowEventSink };
function isWorkflowEventSink(value: unknown): value is WorkflowEventSink { return object(value) && typeof value.emit === "function"; }
function piHostCapabilities(pi: unknown): PiHostCapabilities {
  if (!object(pi)) return {};
  const registerEntryRenderer = asFn(pi.registerEntryRenderer) as NonNullable<PiHostCapabilities["registerEntryRenderer"]> | undefined;
  const events = pi.events;
  return { ...(registerEntryRenderer ? { registerEntryRenderer } : {}), ...(isWorkflowEventSink(events) ? { events } : {}) };
}
type ContextHostCapabilities = { modelRegistry?: ModelRegistryCapability };
type ModelRegistryGetter = () => readonly Model<Api>[];
function contextHostCapabilities(ctx: unknown): ContextHostCapabilities {
  if (!object(ctx) || !object(ctx.modelRegistry)) return {};
  const registry = ctx.modelRegistry;
  const getAll = asFn(registry.getAll) as ModelRegistryGetter | undefined;
  const getAvailable = asFn(registry.getAvailable) as ModelRegistryGetter | undefined;
  const find = asFn(registry.find) as ModelRegistryCapability["find"];
  const refresh = asFn(registry.refresh) as ModelRegistryCapability["refresh"];
  const getError = asFn(registry.getError) as ModelRegistryCapability["getError"];
  return { modelRegistry: { ...(getAll ? { getAll: () => getAll.call(registry) } : {}), ...(getAvailable ? { getAvailable: () => getAvailable.call(registry) } : {}), ...(find ? { find: (provider, model) => find.call(registry, provider, model) } : {}), ...(refresh ? { refresh: () => refresh.call(registry) } : {}), ...(getError ? { getError: () => getError.call(registry) } : {}) } };
}
function modelInventory(root: ModelSpec | undefined, registry: ModelRegistryCapability | undefined): { knownModels: ReadonlySet<string>; availableModels: ReadonlySet<string> } {
  const all = registry?.getAll?.() ?? registry?.getAvailable?.() ?? [];
  const available = registry?.getAvailable?.() ?? registry?.getAll?.() ?? [];
  const knownModels = new Set(all.map((model) => `${model.provider}/${model.id}`));
  const availableModels = new Set(available.map((model) => `${model.provider}/${model.id}`));
  const rootName = root?.provider && root.model ? `${root.provider}/${root.model}` : undefined;
  if (rootName) { knownModels.add(rootName); availableModels.add(rootName); }
  return { knownModels, availableModels };
}
function resumeHostContext(ctx: unknown): WorkflowRecoveryContext {
  const model = object(ctx) && object(ctx.model) && typeof ctx.model.provider === "string" && typeof ctx.model.id === "string" ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
  return { headless: object(ctx) && ctx.headless === true, model, modelRegistry: contextHostCapabilities(ctx).modelRegistry, deliveryContext: completionContext(ctx), toolContext: scriptToolContext(ctx) };
}
// State is rewritten on every update, so large shell inputs and errors are kept as prefixes.
const SCRIPT_CALL_TEXT_LIMIT_BYTES = 16 * 1024;
function scriptCallInput(input: JsonValue): Pick<WorkflowScriptCall, "input" | "inputBytes"> {
  const text = JSON.stringify(input);
  const bytes = Buffer.byteLength(text);
  return bytes <= SCRIPT_CALL_TEXT_LIMIT_BYTES ? { input } : { input: utf8Prefix(text, SCRIPT_CALL_TEXT_LIMIT_BYTES), inputBytes: bytes };
}
/** Records a script call as started, replacing the record of an attempt that an interruption left unfinished. */
function startScriptCall(run: PersistedRun, call: WorkflowScriptCall): PersistedRun {
  const recorded = { ...call, ...(run.phase === undefined ? {} : { phase: run.phase }) };
  const calls = run.scriptCalls ?? [];
  return { ...run, scriptCalls: calls.some(({ path }) => path === call.path) ? calls.map((current) => current.path === call.path ? recorded : current) : [...calls, recorded] };
}
function finishScriptCall(run: PersistedRun, path: string, error?: WorkflowError): PersistedRun {
  const finishedAt = Date.now();
  return { ...run, scriptCalls: (run.scriptCalls ?? []).map((call) => call.path === path ? { ...call, finishedAt, ...(error ? { error: { code: error.code, ...(call.kind === "shell" ? { message: utf8Prefix(error.message, SCRIPT_CALL_TEXT_LIMIT_BYTES) } : {}) } } : {}) } : call) };
}
type AliasVirtualModel = { provider: string; id: string; name: string; thinkingLevels: readonly string[]; route: (request: { thinkingLevel: string }, ctx: ExtensionContext) => { model: Model<Api>; thinkingLevel: string } };
/** Lists workflow model aliases in `/model` as virtual models; needs a Pi host with `registerVirtualModel`. */
function registerAliasVirtualModels(pi: unknown, names: readonly string[], settingsPath: string): void {
  const register = object(pi) ? asFn(pi.registerVirtualModel) : undefined;
  if (!register) return;
  for (const name of names) {
    const definition: AliasVirtualModel = {
      provider: VIRTUAL_MODEL_PROVIDER, id: name, name: `${name} (workflow alias)`, thinkingLevels: THINKING_LEVELS,
      route: (request, ctx) => {
        // Settings are read per request so alias edits apply without a reload.
        const aliases = resolveWorkflowSettings(ctx.cwd, projectTrusted(ctx), settingsPath).effective.modelAliases ?? {};
        const target = resolveModelReference(name, aliases, new Set(ctx.modelRegistry.getAll().map((model) => `${model.provider}/${model.id}`)), settingsPath);
        const model = ctx.modelRegistry.find(target.provider, target.model);
        if (!model) throw new WorkflowError("UNKNOWN_MODEL", `Unknown model alias ${name} resolved to ${target.provider}/${target.model}`);
        return { model, thinkingLevel: request.thinkingLevel };
      },
    };
    Reflect.apply(register, pi, [definition]);
  }
}
async function resolveLaunchAliases(registry: WorkflowRegistryApi, staticAliases: Readonly<Record<string, string>>, context: Readonly<WorkflowModelAliasResolverContext>, availableModels: ReadonlySet<string>, knownModels: ReadonlySet<string>, settingsPath: string): Promise<{ aliases: Readonly<Record<string, string>>; dynamicNames: readonly string[] }> {
  const dynamic = typeof registry.resolveModelAliases === "function" ? await registry.resolveModelAliases(context, new Set(Object.keys(staticAliases))) : {};
  const dynamicNames = Object.keys(dynamic);
  try {
    const aliases = validateModelAliases({ ...dynamic, ...staticAliases }, settingsPath);
    validateModelAliasAvailability(aliases, dynamicNames, availableModels, knownModels, settingsPath);
    return { aliases, dynamicNames };
  } catch (error) {
    const name = modelAliasErrorName(error);
    const descriptor = name && typeof registry.modelAliases === "function" ? registry.modelAliases().find((candidate) => candidate.name === name) : undefined;
    if (descriptor && errorCode(error) !== "CANCELLED") throw new WorkflowError(errorCode(error) ?? "CONFIG_ERROR", `${errorText(error)} (extension: ${descriptor.headline})`);
    throw error;
  }
}

/**
 * Prepares each completely static agent configuration in inspection mode, so preparation plugins resolve their own aliases
 * and options without persisting a configuration. Any preparation failure rejects launch before effects; cancellation stops
 * the remaining inspections.
 */
async function inspectStaticAgentConfigurations(executor: WorkflowAgentExecutor, script: string, workflowName: string, signal: AbortSignal, functions: Readonly<Record<string, WorkflowFunction>>): Promise<void> {
  // NOTE: inspection uses the launch cwd; agents inside withWorktree(...) prepare against their checkout at runtime.
  for (const agentOptions of staticAgentPreparationOptions(script, functions)) {
    if (signal.aborted) throw new WorkflowError("CANCELLED", "Workflow launch cancelled");
    await executor.prepare({ label: "agent", workflowName, agentOptions }, undefined, signal, "inspection");
  }
  if (signal.aborted) throw new WorkflowError("CANCELLED", "Workflow launch cancelled");
}

/** The background widget's way into /agents: it opens the workspace with the widget's own session context, in the TUI. */
export function widgetAgentsOpener(open: (ctx: ExtensionContext, key: string) => Promise<void>): AgentsOpener {
  const available = (ctx: ExtensionContext): boolean => ctx.mode === "tui" && ctx.hasUI;
  return { available, open: (ctx, key) => { if (available(ctx)) void open(ctx, key).catch(() => {}); } };
}

interface HeadlessWorkflowHost {
  ensureSessionLease(cwd: string, sessionId: string): Promise<void>;
  ready(): Promise<void> | undefined;
  adoptSession(): void;
  resumeHeadless(runId: string, context: unknown, signal: AbortSignal, budget: JsonValue | undefined, approveBudget: boolean, update: NonNullable<WorkflowRunRecord["update"]>): Promise<unknown>;
  controlForeground(runId: string, action: "pause" | "cancel-pause" | "stop" | "interrupt"): Promise<void>;
}
// The CLI can load a separate copy of the core extension through Pi's resource loader.
const headlessWorkflowHost = Symbol.for("pi-extensible-workflows/headless-workflow-host-v1");
export function getHeadlessWorkflowHost(definition: object): HeadlessWorkflowHost | undefined {
  const host: unknown = Reflect.get(definition, headlessWorkflowHost);
  if (object(host) && typeof host.ensureSessionLease === "function" && typeof host.ready === "function" && typeof host.adoptSession === "function" && typeof host.resumeHeadless === "function" && typeof host.controlForeground === "function") return host as unknown as HeadlessWorkflowHost;
  return undefined;
}

export default function workflowExtension(pi: WorkflowExtensionAPI, home?: string, clipboard = copyToClipboard, transport: AgentTransport = localAgentTransport, agentDir?: string, additionalSkillPaths: readonly string[] = [], openWorkspace: OpenAgentsWorkspace = openAgentsWorkspace) {
  beginWorkflowExtensionLoading();
  const registry = loadingRegistry();
  const extensionAgentDir = agentDir ?? getAgentDir();
  const registerEntryRenderer = piHostCapabilities(pi).registerEntryRenderer;
  registerEntryRenderer?.<WorkflowLogEntry>(WORKFLOW_LOG_ENTRY, (entry) => {
    const data = entry.data;
    return textBlock(data ? `Workflow ${data.workflowName}: ${data.message}` : "");
  });
  registerEntryRenderer?.<WorkflowWarningEntry>(WORKFLOW_WARNING_ENTRY, (entry) => {
    const data = entry.data;
    return textBlock(data ? `Warning: ${data.message}` : "");
  });
  let backgroundWidgetEnabled = true;
  try {
    const globalSettings = resolveWorkflowSettings(process.cwd(), false, workflowSettingsPath(extensionAgentDir)).effective;
    backgroundWidgetEnabled = globalSettings.backgroundWidget ?? true;
    // Registered at load, before Pi resolves --model and restores the session model. Project aliases need project trust, which is unknown here.
    registerAliasVirtualModels(pi, Object.keys(globalSettings.modelAliases ?? {}), workflowSettingsPath(extensionAgentDir));
  } catch { /* Keep the optional UI enabled; the launch path reports settings errors. */ }
  // The widget draws the background subagents this host observes (liveSubagents, below) after the runs.
  const backgroundWidgetController = backgroundWidget(pi, backgroundWidgetEnabled, widgetAgentsOpener((ctx, key) => openAgents(ctx, key)), () => liveSubagents.values());
  const codemodeTools = loadCodemodeToolsSetting(extensionAgentDir);
  const logBridge = (store: RunStore, lifecycle: RunLifecycle, workflowName: string) => async (message: string) => {
    const timestamp = Date.now();
    const bounded = utf8Prefix(message, DELIVERY_LIMIT_BYTES);
    await lifecycle.enter();
    try {
      const active = runs.get(store.runId);
      const update = active?.foreground ? active.update : undefined;
      const event = { type: "log", message: bounded, timestamp };
      const persisted = await store.updateState((current) => ({ ...current, events: [...(current.events ?? []), event] }));
      if (update && persisted.delivery?.mode === "foreground" && persisted.delivery.state === "attached") { update(workflowToolUpdate(persisted)); return; }
      pi.appendEntry<WorkflowLogEntry>(WORKFLOW_LOG_ENTRY, { workflowName, message: bounded });
    } finally { await lifecycle.leave(); }
  };
  const eventPublisher = new WorkflowEventPublisher(piHostCapabilities(pi).events);
  const reportWorkflowBlocked = (active: boolean, label?: string): void => { try { piHostCapabilities(pi).events?.emit(WORKFLOW_BLOCKED_EVENT, { active, ...(label === undefined ? {} : { label }) }); } catch { /* Workflow state is advisory and must not alter recovery. */ } };
  pi.on("resources_discover", () => {
    if (!pi.getActiveTools().includes("workflow")) return;
    const extensionDir = dirname(fileURLToPath(import.meta.url));
    const skillPath = [join(extensionDir, "../skills"), join(extensionDir, "../../skills")].find((path) => existsSync(path));
    return skillPath ? { skillPaths: [skillPath] } : undefined;
  });
  const runs = new Map<string, WorkflowRunRecord>();
  // Extension load failures a headless launcher reported for this host. They hold for the whole process, so every executor,
  // including those that paused resume, cold resume and retry create, keeps failing ownerless options closed.
  let extensionLoad: AgentExecutionRoot["extensionLoad"];
  // Set once session_shutdown starts; the session is never started again. Deliveries made after it, such as a run interrupted
  // by the shutdown, are still recorded in the session but must not start a turn in a session that is being disposed.
  let shuttingDown = false;
  const deliveryController = new ForegroundDeliveryController({ runs, warn: (content: string) => { deliverWarning(pi, content); }, ...(typeof pi.sendMessage === "function" ? { deliver: (content: string) => { deliver(pi, content, !shuttingDown); } } : {}) });
  let releaseWorkflowRegistry: (() => void) | undefined;
  const providerRecoveryLane = new SerialLane();
  const enqueueProviderRecovery = <T>(task: () => Promise<T>): Promise<T> => providerRecoveryLane.run(task);
  const runMutationLane = new SerialLane();
  const coordinateRunMutation = <T>(task: () => Promise<T>): Promise<T> => runMutationLane.run(task);
  // The recovery adapter implements only getAvailableSnapshot, refresh, getModel, and getError from ModelRuntime; the constructor below is the one third-party boundary because it cannot create another authenticated runtime.
  type ModelSelectorRuntimeAdapter = Pick<ModelRuntime, "getAvailableSnapshot" | "refresh" | "getModel" | "getError">;
  const createProviderErrorRecovery = (host: unknown, fallbackModels: ReadonlySet<string>, abort: () => void) => {
    if (!object(host) || host.mode !== "tui" || host.hasUI !== true) return undefined;
    const ui = object(host.ui) ? host.ui : undefined;
    const uiCapabilities = uiHostCapabilities(ui);
    const select = uiCapabilities?.select;
    if (!select) return undefined;
    const hostModels = contextHostCapabilities(host).modelRegistry;
    const choose = (title: string, options: string[], signal: AbortSignal) => select.call(ui, title, options, { signal });
    const chooseModel = async (failure: AgentProviderFailure, signal: AbortSignal): Promise<string | undefined> => {
      const custom = uiCapabilities.custom;
      const getAvailable = hostModels?.getAvailable;
      if (!custom || !getAvailable) {
        const available = getAvailable ? getAvailable().map((model) => `${model.provider}/${model.id}`) : [...fallbackModels];
        return choose(`Available models for subagent "${failure.label}"`, [...new Set(available)].sort(), signal);
      }
      const available = getAvailable();
      const current = hostModels.find?.(failure.provider, failure.model) ?? available.find((model) => model.provider === failure.provider && model.id === failure.model);
      const runtime: ModelSelectorRuntimeAdapter = {
        getAvailableSnapshot: getAvailable,
        refresh: async ({ signal }: { signal?: AbortSignal } = {}) => {
          if (signal?.aborted) return { aborted: true, errors: new Map<string, Error>() };
          try { await hostModels.refresh?.(); return { aborted: false, errors: new Map<string, Error>() }; }
          catch (error) { return { aborted: false, errors: new Map([["models", error instanceof Error ? error : new Error(String(error))]]) }; }
        },
        getModel: (provider: string, model: string) => hostModels.find?.(provider, model) ?? getAvailable().find((candidate) => candidate.provider === provider && candidate.id === model),
        getError: () => hostModels.getError?.(),
      };
      // custom() takes no signal, but its done closes the picker; Pi disposes only a picker it has shown, so a cancel disposes it too.
      return await custom.call(ui, (tui, _theme, _keybindings, done) => {
        const finish = (result: string | undefined): void => { signal.removeEventListener("abort", onAbort); done(result); };
        const picker = new ModelSelectorComponent(tui, current, runtime as ModelRuntime, [], (model) => { finish(`${model.provider}/${model.id}`); }, () => { finish(undefined); });
        const onAbort = (): void => { done(undefined); picker.dispose(); };
        if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
        return picker;
      }) as string | undefined;
    };
    return (failure: AgentProviderFailure, signal: AbortSignal): Promise<AgentProviderRecovery> => enqueueProviderRecovery(async () => {
      // A cancelled attempt no longer waits for an answer: its dialog closes, or is not shown, and the next failure gets the lane.
      const cancelled = (): boolean => signal.aborted;
      if (cancelled()) return "abort";
      reportWorkflowBlocked(true, `Subagent "${failure.label}" failed`);
      try {
        for (;;) {
          const action = await choose(`Subagent "${failure.label}" failed\nCurrent provider/model: ${failure.provider}/${failure.model}\nProvider error: ${failure.error}\nChoose what to do`, ["Retry", "Change model", "Abort workflow"], signal);
          if (cancelled()) return "abort";
          if (action === "Retry") return "retry";
          if (action === "Change model") {
            const selected = await chooseModel(failure, signal);
            if (cancelled()) return "abort";
            if (selected) return { model: selected };
            continue;
          }
          abort();
          return "abort";
        }
      } finally {
        reportWorkflowBlocked(false);
      }
    });
  };
  const liveAgents = new LiveAgentRegistry();
  /** The latest status of every subagent observed, for the trajectory overlay (which drops a settled one) and the widget (which draws only running background ones). */
  const liveSubagents = new Map<string, BackgroundSubagent>();
  const clearSubagentStatusObserver = (): void => { liveSubagents.clear(); registry.setSubagentStatusObserver(undefined); };
  /** The open agents workspaces' listeners (AgentsWorkspaceOptions.changes); a subagent status may mean a subagent started. */
  const workspaceListeners = new Set<() => void>();
  registry.setSubagentStatusObserver((status, request) => {
    liveSubagents.set(status.id, { status, request });
    backgroundWidgetController.subagentsChanged();
    for (const listener of workspaceListeners) listener();
  });
  /**
   * AgentsWorkspaceOptions.changes: a run event of this Pi (a run started or changing state, an agent or a phase changing) or a
   * subagent status it observes. Another Pi changes no run of this session while the workspace holds its lease; its subagents
   * report nothing here, and the workspace's slow tick shows them.
   */
  const workspaceChanges = (listener: () => void): (() => void) => {
    const events = pi.events;
    const on = typeof events?.on === "function" ? events.on.bind(events) : undefined;
    const unsubscribes = [WORKFLOW_RUN_STARTED_EVENT, WORKFLOW_RUN_STATE_CHANGED_EVENT, WORKFLOW_AGENT_STATE_CHANGED_EVENT, WORKFLOW_PHASE_CHANGED_EVENT].map((name) => on?.(name, listener));
    workspaceListeners.add(listener);
    return () => { workspaceListeners.delete(listener); for (const unsubscribe of unsubscribes) unsubscribe?.(); };
  };
  const trajectoryRuns = (context: unknown) => {
    const { cwd, sessionId } = hostSessionContext(context);
    if (!cwd || !sessionId) throw new WorkflowError("RUN_NOT_FOUND", "Trajectory requires the current project and Pi session");
    return { cwd, sessionId };
  };
  const trajectoryAction = async (request: Readonly<TrajectoryActionRequest>, context: unknown): Promise<TrajectoryActionResult | undefined> => {
    if (request.target.kind === "subagent") {
      if (!request.target.id.trim()) throw new WorkflowError("RUN_NOT_FOUND", "Trajectory action requires a subagent ID");
      const manager = getSubagentManager();
      if (!manager) throw new WorkflowError("INTERNAL_ERROR", "Trajectory subagent actions require the subagents extension");
      const managerContext: SubagentManagerContext = { toolCallId: "trajectory", signal: undefined, onUpdate: undefined, extensionContext: context as ExtensionContext };
      if (request.action === "steer") {
        const payload = object(request.payload) ? request.payload : undefined;
        const message = typeof payload?.message === "string" ? payload.message : undefined;
        if (message === undefined || !message.trim()) throw new WorkflowError("INVALID_METADATA", "Trajectory steer requires a message");
        await manager.steer({ id: request.target.id, message }, managerContext);
        return;
      }
      if (request.action === "stop") { await manager.stop({ id: request.target.id }, managerContext); return; }
      if (request.action === "retry") {
        const result = await manager.retry({ id: request.target.id }, { ...managerContext, waitForForeground: false });
        if (!object(result) || typeof result.id !== "string" || result.state !== "running") throw new WorkflowError("INTERNAL_ERROR", "Subagent retry returned an invalid result");
        return { id: result.id, state: "running" };
      }
      throw new WorkflowError("INVALID_METADATA", `Trajectory action ${request.action} is not supported for subagent targets`);
    }
    if (!request.target.id.trim()) throw new WorkflowError("RUN_NOT_FOUND", "Trajectory action requires a run ID");
    const runId = request.target.id;
    const run = runs.get(runId);
    if (request.action === "checkpoint-approve" || request.action === "checkpoint-reject") {
      if (!request.name || !await answerCheckpoint(runId, request.name, request.action === "checkpoint-approve", true)) throw new WorkflowError("RUN_NOT_FOUND", "Checkpoint is no longer awaiting a response");
      return;
    }
    if (request.action === "pause") { if (!run) throw new WorkflowError("RUN_NOT_FOUND", "Workflow run is not active"); await run.lifecycle.pause(); return; }
    if (request.action === "stop") { const result = await stopWorkflowRun(runId); if (!result.stopped && result.reason !== "already_terminal") throw new WorkflowError("RUN_NOT_FOUND", "Workflow run is not active"); return; }
    if (request.action === "resume") { await resumeSelectedWorkflow(runId, false, context); return; }
    if (request.action !== "retry") throw new WorkflowError("INVALID_METADATA", `Trajectory action ${request.action} is handled by the Trajectory extension`);
    await recovery.retryWorkflowRun(runId, context);
  };
  const trajectoryProvider: TrajectoryPublisherProvider = (context) => {
    const { cwd, sessionId } = trajectoryRuns(context);
    const trusted = projectTrusted(context);
    const settings = resolveWorkflowSettings(cwd, trusted, workflowSettingsPath(extensionAgentDir)).effective.extensionSettings?.trajectory;
    const port = settings?.port;
    const loadRuns = createTrajectoryRunLoader(cwd, sessionId, home, overlayLiveRun);
    const loadSubagents = createTrajectorySubagentLoader(cwd, sessionId, extensionAgentDir, overlayLiveSubagent);
    const loadRunsMetadata = createTrajectoryRunMetadataLoader(cwd, sessionId, home, overlayLiveRun);
    const loadSubagentsMetadata = createTrajectorySubagentMetadataLoader(cwd, sessionId, extensionAgentDir, overlayLiveSubagent);
    const loadTranscript = createTrajectoryTranscriptLoader(cwd, sessionId, home, extensionAgentDir, (subagentId) => {
      const live = liveSubagents.get(subagentId);
      return live?.status.sessionId === sessionId ? live.status.attemptDetails?.at(-1)?.session : undefined;
    });
    return { cwd, sessionId, ...(port === undefined ? {} : { port }), loadRuns, loadSubagents, loadMetadata: async () => ({ runs: await loadRunsMetadata(), subagents: await loadSubagentsMetadata() }), loadTranscript, handleAction: (request: Readonly<TrajectoryActionRequest>) => trajectoryAction(request, context) };
  };
  const withLiveActivities = (run: PersistedRun): PersistedRun => {
    const live = liveAgents.overlay(run);
    const operations = run.state === "pausing" ? runs.get(run.id)?.lifecycle.operations : undefined;
    return operations?.length ? { ...live, activeTools: [...(live.activeTools ?? []), ...operations] } : live;
  };
  /** Overlays the in-memory lifecycle state and budget usage of an active run onto its persisted record. */
  const overlayLiveRun = (run: PersistedRun): PersistedRun => {
    const active = runs.get(run.id);
    const live = withLiveActivities(run);
    return active ? { ...live, state: active.lifecycle.state, usage: trajectoryRunUsage(active.lifecycle.state, active.budget.usage, live.usage) } : live;
  };
  /** Overlays the freshest observed status of a live subagent onto its persisted summary; a settled status that already matches is dropped from the live map. */
  const overlayLiveSubagent = (subagent: TrajectorySubagent): TrajectorySubagent => {
    const live = liveSubagents.get(subagent.id);
    if (!live || live.status.sessionId !== subagent.sessionId) return subagent;
    if (live.status.state !== "running" && live.status.finishedAt === subagent.finishedAt) { liveSubagents.delete(subagent.id); return subagent; }
    const attempt = live.status.attemptDetails?.at(-1) ?? subagent.attempt;
    const tools = live.status.progress?.state?.tools ?? attempt?.setup.tools ?? subagent.tools;
    const model = live.status.progress?.state?.model ?? attempt?.setup.model ?? subagent.model;
    return { ...subagent, request: live.request, mode: live.request.mode ?? subagent.mode, state: live.status.state, tools, ...(live.status.startedAt === undefined ? {} : { startedAt: live.status.startedAt }), ...(live.status.finishedAt === undefined ? {} : { finishedAt: live.status.finishedAt }), ...(live.status.attempts === undefined ? {} : { attempts: live.status.attempts }), ...(live.status.error === undefined ? {} : { error: live.status.error }), ...(live.status.worktree === undefined ? {} : { worktree: live.status.worktree }), ...(model === undefined ? {} : { model }), ...(live.status.progress === undefined ? {} : { progress: live.status.progress }), ...(attempt === undefined ? {} : { attempt }) };
  };
  const terminalRunStates = new Map<string, HardTerminalRunState>();
  let sessionLease: SessionLease | undefined;
  let sessionLeasePromise: Promise<SessionLease> | undefined;
  const ensureSessionLease = async (cwd: string, sessionId: string) => {
    if (sessionLease?.active) return;
    const pending = sessionLeasePromise ?? (sessionLeasePromise = acquireSessionLease(cwd, sessionId, home));
    try { sessionLease = await pending; }
    finally { if (sessionLeasePromise === pending) sessionLeasePromise = undefined; }
  };
  const releaseSessionLease = async () => {
    const lease = sessionLease ?? await sessionLeasePromise?.catch(() => undefined);
    sessionLease = undefined;
    sessionLeasePromise = undefined;
    await lease?.release();
  };
  /** Releases what session_start acquired: subagent observer, session lease, registry retention. */
  const releaseSessionResources = async () => {
    clearSubagentStatusObserver();
    try { await releaseSessionLease(); } finally {
      if (releaseWorkflowRegistry) {
        releaseWorkflowRegistry();
        releaseWorkflowRegistry = undefined;
      } else {
        resetWorkflowRegistryIfIdle();
      }
    }
  };
  const persistRunState = async (store: RunStore, metadata: WorkflowMetadata, update: (run: PersistedRun) => PersistedRun | Promise<PersistedRun>): Promise<PersistedRun> => {
    const persisted = await store.updateState(update);
    await eventPublisher.budget(store, metadata, persisted);
    return persisted;
  };
  pi.on("tool_result", async (event) => {
    const delivery = event.toolName === "workflow" ? deliveryController.foregroundDeliveries.get(event.toolCallId) : undefined;
    if (delivery && !delivery.detached) deliveryController.foregroundDeliveries.delete(event.toolCallId);
    if (event.toolName !== "workflow" || !event.isError) return;
    const pending = deliveryController.pendingFailureDiagnostics.get(event.toolCallId);
    if (!pending) return;
    deliveryController.pendingFailureDiagnostics.delete(event.toolCallId);
    const run = (await pending.store.load()).run;
    return { content: [{ type: "text" as const, text: serializeWorkflowFailureDiagnostics(pending.diagnostic) }], details: { ...pending.diagnostic, run }, isError: true };
  });
  // Per run: the latest phase update, and the calls that entered the host but have not recorded their start yet. A call waits for
  // the pending phase update, and a phase update waits for the calls entered before it to record (not finish), so every shell,
  // tool call and agent lands in the phase that was current when the call was entered, for worker RPCs and registered functions alike.
  const phaseOrders = new WeakMap<RunStore, { phase: Promise<void>; starting: Set<Promise<void>> }>();
  const phaseOrder = (store: RunStore) => {
    const order = phaseOrders.get(store) ?? { phase: Promise.resolve(), starting: new Set<Promise<void>>() };
    phaseOrders.set(store, order);
    return order;
  };
  /** Replaces `lifecycle.enter()` at the top of a call: registers synchronously, waits for earlier phase updates, and returns `registered` to call (idempotent) once the start is recorded. */
  const enterCall = async (store: RunStore, lifecycle: RunLifecycle): Promise<() => void> => {
    const order = phaseOrder(store);
    let registered = () => undefined;
    const starting = new Promise<void>((resolve) => { registered = () => { order.starting.delete(starting); resolve(); }; });
    order.starting.add(starting);
    await lifecycle.waitForPhase(order.phase);
    await lifecycle.enter().catch((error: unknown) => { registered(); throw error; });
    return registered;
  };
  const phaseBridge = (store: RunStore, metadata: WorkflowMetadata, lifecycle: RunLifecycle) => {
    let cursor = 0;
    return async (phase: string): Promise<void> => {
      const order = phaseOrder(store);
      const prior = order.phase;
      const entered = [...order.starting];
      const applied = (async () => { await lifecycle.waitForPhase(prior.then(() => Promise.all(entered))); await applyPhase(phase); })();
      order.phase = applied.then(() => undefined, () => undefined);
      await applied;
    };
    async function applyPhase(phase: string): Promise<void> {
      await scheduler.flush(store.runId);
      await lifecycle.enter();
      try {
        let previousPhase: string | undefined;
        const persisted = await persistRunState(store, metadata, (current) => {
          previousPhase = current.phase;
          const history = current.phaseHistory ?? [];
          if (history[cursor]?.phase === phase) {
            const phaseHistoryIndex = cursor;
            cursor += 1;
            return { ...current, phase, phaseHistoryIndex };
          }
          const phaseHistoryIndex = history.length;
          cursor = history.length + 1;
          return { ...current, phase, phaseHistoryIndex, phaseHistory: [...history, { phase, afterAgent: current.agents.length, startedAt: Date.now() }] };
        });
        await eventPublisher.phase(store, metadata, previousPhase, phase);
        runs.get(store.runId)?.update?.(workflowToolUpdate(persisted));
      } finally { await lifecycle.leave(); }
    }
  };
  const persistWorktree = async (store: RunStore, metadata: WorkflowMetadata, owner: string): Promise<WorktreeReference> => {
    const existing = (await store.worktrees()).some((worktree) => worktree.owner === owner);
    const worktree = await store.worktree(owner);
    if (!existing && await store.ownsWorktree(owner)) await eventPublisher.worktree(store, metadata, worktree);
    return worktree;
  };
  const resolveWorktree = async (store: RunStore, metadata: WorkflowMetadata, owner: string): Promise<Readonly<WorkflowWorktreeReference>> => {
    const run = runs.get(store.runId);
    if (!run) fail("INTERNAL_ERROR", `Unknown production run: ${store.runId}`);
    await run.lifecycle.enter();
    try {
      const worktree = await persistWorktree(store, metadata, owner);
      return { path: worktree.path, branch: worktree.branch };
    } finally { await run.lifecycle.leave(); }
  };
  const shellForRun = async (store: RunStore, metadata: WorkflowMetadata, lifecycle: RunLifecycle, command: string, options: ShellOptions, signal: AbortSignal, identity: ShellIdentity): Promise<ShellResult> => {
    const registered = await enterCall(store, lifecycle);
    try {
      const path = shellIdentityPath(identity);
      const replayed = await store.replay(path);
      if (replayed) return readShellResult(replayed.value);
      const shellStartedAt = Date.now();
      let shellPhaseIndex = -1;
      // Env values stay out of the record: they may carry secrets, and a shared trajectory publishes run state.
      const call: WorkflowScriptCall = { kind: "shell", name: "shell", path, ...scriptCallInput({ command, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }), ...(options.env === undefined ? {} : { env: Object.keys(options.env) }), ...(identity.worktreeOwner ? { worktree: identity.worktreeOwner } : {}) }), startedAt: shellStartedAt };
      let failure: WorkflowError | undefined;
      const started = await persistRunState(store, metadata, (run) => {
        const current = startScriptCall(run, call);
        const history = current.phaseHistory ?? [];
        if (current.phase !== undefined) shellPhaseIndex = current.phaseHistoryIndex ?? (history.length ? history.length - 1 : 0);
        const phaseActivities = [...(current.activeShellsByPhase ?? [])];
        const phaseActivityIndex = phaseActivities.findIndex(({ phaseIndex }) => phaseIndex === shellPhaseIndex);
        const nextPhaseActivities = phaseActivityIndex >= 0
          ? phaseActivities.map((activity, index) => index === phaseActivityIndex ? { ...activity, active: activity.active + 1 } : activity)
          : [...phaseActivities, { phaseIndex: shellPhaseIndex, active: 1, startedAt: shellStartedAt }];
        const activeShells = current.activeShells ?? 0;
        return { ...current, activeShells: activeShells + 1, ...(activeShells > 0 && current.activeShellStartedAt !== undefined ? {} : { activeShellStartedAt: shellStartedAt }), activeShellsByPhase: nextPhaseActivities };
      });
      registered();
      runs.get(store.runId)?.update?.(workflowToolUpdate(withLiveActivities(started)));
      try {
        const cwd = identity.worktreeOwner ? (await persistWorktree(store, metadata, identity.worktreeOwner)).cwd : store.cwd;
        const result = await executeShellCommand(command, options, signal, cwd);
        if (signal.aborted) fail("CANCELLED", "Workflow cancelled");
        if (!jsonValue(result)) fail("SHELL_FAILED", "Shell result is not JSON-compatible");
        await store.complete(path, result);
        return result;
      } catch (error) {
        failure = asWorkflowError(error);
        throw error;
      } finally {
        const stopped = await persistRunState(store, metadata, (run) => {
          const current = finishScriptCall(run, path, failure);
          const phaseActivities = [...(current.activeShellsByPhase ?? [])];
          const phaseActivityIndex = phaseActivities.findIndex(({ phaseIndex }) => phaseIndex === shellPhaseIndex);
          const phaseActivity = phaseActivities[phaseActivityIndex];
          const nextPhaseActivities = phaseActivityIndex < 0 ? phaseActivities : phaseActivity && phaseActivity.active > 1
            ? phaseActivities.map((activity, index) => index === phaseActivityIndex ? { ...activity, active: activity.active - 1 } : activity)
            : phaseActivities.filter((_, index) => index !== phaseActivityIndex);
          const activeShells = Math.max(0, (current.activeShells ?? 0) - 1);
          if (activeShells > 0) {
            const next = { ...current, activeShells };
            if (nextPhaseActivities.length) next.activeShellsByPhase = nextPhaseActivities; else delete next.activeShellsByPhase;
            return next;
          }
          return withoutActiveShells(current);
        });
        runs.get(store.runId)?.update?.(workflowToolUpdate(withLiveActivities(stopped)));
      }
    } finally { registered(); await lifecycle.leave(); }
  };
  /** A script `tools.<id>(args)` call: replayed from the journal, otherwise run through the session's tool pipeline and journaled. */
  const toolForRun = async (store: RunStore, lifecycle: RunLifecycle, context: ExtensionToolContext | undefined, identifier: string, args: Readonly<Record<string, JsonValue>>, signal: AbortSignal, identity: ToolIdentity): Promise<JsonValue> => {
    const registered = await enterCall(store, lifecycle);
    try {
      const path = toolIdentityPath(identifier, args, identity);
      const replayed = await store.replay(path);
      if (replayed) return replayed.value;
      if (!context) fail("UNKNOWN_TOOL", `tools.${identifier} needs a run launched or recovered by a Pi tool call; runs resumed from /workflow or at session start, and headless launches, only replay journaled tool calls`);
      // Rendering is best-effort: it must never lose or mask a completed call.
      const render = async () => { try { const update = runs.get(store.runId)?.update; if (update) update(workflowToolUpdate(withLiveActivities((await store.load()).run))); } catch { /* best-effort progress */ } };
      // Inspection writes must not prevent execution, mask errors, or reject a journaled success.
      const record = async (update: (run: PersistedRun) => PersistedRun) => { try { await store.updateState(update); } catch { /* best-effort call metadata */ } };
      let value: JsonValue;
      try {
        const tool = scriptTool(context, identifier);
        if (!tool) fail("UNKNOWN_TOOL", `tools.${identifier} is not a tool this session can call`);
        const cancelled = (): boolean => signal.aborted;
        if (cancelled()) fail("CANCELLED", "Workflow cancelled");
        await record((run) => startScriptCall(run, { kind: "tool", name: tool.name, path, startedAt: Date.now() }));
        registered();
        const finished = liveAgents.toolStarted(store.runId, tool.name);
        try {
          await render();
          const outcome = await context.executeTool(tool.name, args, { signal });
          if (cancelled()) fail("CANCELLED", "Workflow cancelled");
          value = scriptToolValue(tool, outcome);
        } finally { finished(); }
      } catch (error) {
        // A stale context throws plain errors from ctx.tools; report them as tool failures.
        const failure = error instanceof WorkflowError ? error : new WorkflowError("TOOL_FAILED", `tools.${identifier}: ${errorText(error)}`);
        await record((run) => finishScriptCall(run, path, failure));
        throw failure;
      }
      await store.complete(path, value);
      await record((run) => finishScriptCall(run, path));
      await render();
      return value;
    } finally { registered(); await lifecycle.leave(); }
  };
  const lifecycleFor = (store: RunStore, state: RunState, metadata: WorkflowMetadata) => new RunLifecycle(state, async (next, previous, reason) => {
    const run = runs.get(store.runId);
    if (!run) throw new WorkflowError("INTERNAL_ERROR", `Unknown production run: ${store.runId}`);
    if (next !== "pausing") run.budget.transition(next);
    const persisted = await persistRunState(store, metadata, (current) => {
      const nextRun = { ...current, state: next, ...run.budget.snapshot() };
      if (next === "interrupted" && reason === "pause") nextRun.interruptionReason = "pause";
      else delete nextRun.interruptionReason;
      if (next === "running" || next === "completed") { delete nextRun.error; delete nextRun.failedAt; }
      if (next === "running" && (previous === "paused" || previous === "interrupted" || previous === "budget_exhausted") && nextRun.delivery?.state === "delivered") nextRun.delivery = { ...nextRun.delivery, state: "pending" };
      return nextRun;
    });
    await eventPublisher.runState(store, metadata, previous, next, reason);
    if (next === "interrupted" && reason === "pause") {
      run.abortController.abort();
      run.execution?.cancel();
    }
    runs.get(store.runId)?.update?.(workflowToolUpdate(withLiveActivities(persisted)));
  });
  const scheduler = new FairAgentScheduler(async ({ id, runId, tuiIndex, parentId, prompt, options, signal, setSteer }) => {
    const run = runs.get(runId);
    if (!run) throw new WorkflowError("INTERNAL_ERROR", `Unknown production run: ${runId}`);
    const applyProgress = async (progress: AgentProgress) => {
      let runState: PersistedRun;
      if (progress.persist) {
        runState = await persistRunState(run.store, run.metadata, (current) => current.agents.some((agent) => agent.id === id) ? { ...current, ...run.budget.snapshot(), agents: current.agents.map((agent) => agent.id === id ? agentWithProgress(agent, progress) : agent) } : current);
      } else {
        const loaded = await run.store.loadStatus();
        if (!loaded.agents.some((agent) => agent.id === id)) return;
        runState = { ...loaded, ...run.budget.snapshot(), agents: loaded.agents.map((agent) => agent.id === id ? agentWithProgress(agent, progress) : agent) };
      }
      if (!runState.agents.some((agent) => agent.id === id)) return;
      liveAgents.setActivity(runId, id, progress.activity);
      liveAgents.setEventTime(runId, id, progress.lastEventAt);
      run.update?.(workflowToolUpdate(withLiveActivities(runState)));
    };
    // Display-only progress bursts coalesce to one trailing apply per window; persisted progress always applies immediately.
    let deferred: AgentProgress | undefined;
    let deferredTimer: NodeJS.Timeout | undefined;
    let appliedAt = 0;
    const cancelDeferredProgress = () => {
      if (deferredTimer) clearTimeout(deferredTimer);
      deferredTimer = undefined;
      deferred = undefined;
    };
    const onProgress = async (progress: AgentProgress) => {
      const now = Date.now();
      if (progress.persist || (!deferredTimer && now - appliedAt >= PROGRESS_COALESCE_MS)) {
        cancelDeferredProgress();
        appliedAt = now;
        await applyProgress(progress);
        return;
      }
      deferred = progress;
      deferredTimer ??= setTimeout(() => {
        deferredTimer = undefined;
        const next = deferred;
        deferred = undefined;
        if (!next) return;
        appliedAt = Date.now();
        void applyProgress(next).catch(() => undefined);
      }, Math.max(0, PROGRESS_COALESCE_MS - (now - appliedAt))).unref();
    };
    try {
      const budget = run.budget.forAgent(id);
      const onAttempt = async (attempt: AgentAttempt) => {
        liveAgents.setSession(runId, id, attempt.liveSession);
        liveAgents.setHandoff(runId, id, attempt);
        await scheduler.flush(runId);
        scheduler.attemptStarted(id);
        const lastEventAt = Date.now();
        liveAgents.setEventTime(runId, id, lastEventAt);
        await scheduler.flush(runId);
        const before = (await run.store.load()).run;
        await persistActiveAgentAttempt(run.store, id, attempt);
        const active = (await run.store.load()).run;
        await eventPublisher.agentStates(run.store, run.metadata, before.agents, active.agents);
        const persisted = await persistRunState(run.store, run.metadata, (current) => ({ ...current, ...run.budget.snapshot(), agents: current.agents.map((agent) => agent.id === id ? { ...agent, lastEventAt } : agent) }));
        run.update?.(workflowToolUpdate(withLiveActivities(persisted)));
      };
      const result = await run.executor.execute(prompt, { label: options.label, workflowName: run.metadata.name, tuiIndex, tuiLabel: options.requestedLabel ?? options.label, agentNodeId: id, ...(options.extensionSettings === undefined ? {} : { inheritedExtensionSettings: options.extensionSettings }), onProgress, onAttempt, budget, ...(run.providerErrorRecovery ? { providerErrorRecovery: run.providerErrorRecovery } : {}), ...(parentId ? { parent: parentId, cwd: options.cwd, ...(options.worktreeOwner ? { worktreeOwner: options.worktreeOwner } : {}) } : options.worktreeOwner ? { worktreeOwner: options.worktreeOwner } : {}), ...(options.model ? { model: options.model } : {}), ...(options.contextFiles ? { contextFiles: options.contextFiles } : {}), tools: options.tools, ...(options.skills ? { skills: options.skills } : {}), ...(options.extensions ? { extensions: options.extensions } : {}), effectiveTools: options.tools, ...(options.schema ? { schema: options.schema } : {}), ...(options.retries === undefined ? {} : { retries: options.retries }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }), ...(options.sessionPath ? { sessionPath: options.sessionPath } : {}), ...(options.agentOptions ? { agentOptions: options.agentOptions } : {}), ...(options.agentIdentity ? { agentIdentity: options.agentIdentity } : {}), ...(options.configuration ? { configuration: options.configuration } : {}), ...(options.capabilities ? { capabilities: options.capabilities } : {}), ...(options.projectTrusted === undefined ? {} : { projectTrusted: options.projectTrusted }), ...(options.inheritedExcludeTools ? { inheritedExcludeTools: options.inheritedExcludeTools } : {}), onConfiguration: (configuration) => scheduler.setConfiguration(id, configuration) }, signal, scheduler.toolsFor(id), setSteer, () => { scheduler.cancelChildren(id); scheduler.retry(id); });
      cancelDeferredProgress();
      const before = (await run.store.load()).run;
      await persistAgentAttempts(run.store, id, result.attempts);
      const completed = (await run.store.load()).run;
      await eventPublisher.agentStates(run.store, run.metadata, before.agents, completed.agents);
      const persisted = await persistRunState(run.store, run.metadata, (current) => ({ ...current, ...run.budget.snapshot() }));
      liveAgents.setActivity(runId, id);
      liveAgents.setSession(runId, id);
      run.update?.(workflowToolUpdate(withLiveActivities(persisted)));
      return result.value;
    } catch (error) {
      cancelDeferredProgress();
      liveAgents.setSession(runId, id);
      const attempts = getAgentAttempts(error);
      if (attempts?.length) {
        const before = (await run.store.load()).run;
        await persistAgentAttempts(run.store, id, attempts);
        const failed = (await run.store.load()).run;
        await eventPublisher.agentStates(run.store, run.metadata, before.agents, failed.agents);
      }
      const persisted = await persistRunState(run.store, run.metadata, (current) => ({ ...current, ...run.budget.snapshot() }));
      liveAgents.setActivity(runId, id);
      run.update?.(workflowToolUpdate(withLiveActivities(persisted)));
      throw error;
    }
  }, 16, async (runId, ownership) => {
    const run = runs.get(runId);
    if (!run) return;
    await run.store.saveOwnership(ownership);
    let previousAgents: readonly AgentRecord[] = [];
    const runState = await persistRunState(run.store, run.metadata, (current) => {
      previousAgents = current.agents;
      const existing = new Map(current.agents.map((agent) => [agent.id, agent]));
      const agents = ownership.map((node) => {
        const previous = existing.get(node.id);
        const requested = { label: node.options.label, workflowName: run.metadata.name, ...(node.options.skills ? { skills: node.options.skills } : {}), ...(node.options.extensions ? { extensions: node.options.extensions } : {}), ...(node.options.model ? { model: node.options.model } : {}), ...(node.options.contextFiles ? { contextFiles: node.options.contextFiles } : {}), ...(node.options.configuration ? { configuration: node.options.configuration } : {}) };
        let effective: { model: ModelSpec; requestedModel?: string; tools: readonly string[] };
        try { effective = { ...run.executor.resolve({ ...requested, effectiveTools: node.options.tools }), tools: node.options.tools }; }
        catch { effective = previous ? { model: previous.model, ...(previous.requestedModel ? { requestedModel: previous.requestedModel } : {}), tools: previous.tools } : { model: node.options.model ? modelSpec(node.options.model, run.model) : run.model, ...(node.options.model ? { requestedModel: node.options.model } : {}), tools: node.options.tools }; }
        const resultPath = !node.parentId && node.options.agentIdentity ? agentIdentityPath(node.options.agentIdentity) : undefined;
        const now = Date.now();
        const lastEventAt = node.state === "running" ? previous?.state === "running" && previous.lastEventAt !== undefined ? previous.lastEventAt : now : previous?.lastEventAt;
        const startedAt = previous?.startedAt ?? (node.state === "running" ? now : undefined);
        const durationMs = previous?.durationMs ?? (SETTLED_AGENT_STATES.has(node.state) && startedAt !== undefined ? Math.max(0, now - startedAt) : undefined);
        return { ...(previous?.systemPrompt === undefined ? {} : { systemPrompt: previous.systemPrompt }), ...(node.prompt !== undefined ? { prompt: node.prompt } : previous?.prompt !== undefined ? { prompt: previous.prompt } : {}), id: node.id, name: node.label, ...(node.options.requestedLabel ? { label: node.options.requestedLabel } : {}), path: node.id, state: node.state, ...(node.parentId ? { parentId: node.parentId } : {}), structuralPath: [...(node.options.agentIdentity?.structuralPath ?? [])], ...(resultPath ? { resultPath } : {}), ...(node.options.parentBreadcrumb ? { parentBreadcrumb: node.options.parentBreadcrumb } : {}), ...(node.options.worktreeOwner ? { worktreeOwner: node.options.worktreeOwner } : {}), ...(node.options.agentIdentity?.handle === undefined ? {} : { handle: node.options.agentIdentity.handle, ...(node.options.agentIdentity.turn === undefined ? {} : { turn: node.options.agentIdentity.turn }), ...(node.options.continuity ? { continuity: node.options.continuity } : {}) }), ...(effective.requestedModel ? { requestedModel: effective.requestedModel } : {}), model: effective.model, tools: effective.tools, attempts: previous?.attempts ?? 0, ...(startedAt === undefined ? {} : { startedAt }), ...(durationMs === undefined ? {} : { durationMs }), ...(previous?.attemptDetails ? { attemptDetails: previous.attemptDetails } : {}), ...(previous?.accounting ? { accounting: previous.accounting } : {}), ...(previous?.toolCalls ? { toolCalls: previous.toolCalls } : {}), ...(previous?.activity ? { activity: previous.activity } : {}), ...(lastEventAt === undefined ? {} : { lastEventAt }) };
      });
      return { ...current, agents };
    });
    await eventPublisher.agentStates(run.store, run.metadata, previousAgents, runState.agents);
    run.update?.(workflowToolUpdate(withLiveActivities(runState)));
  });
  const cleanupTerminalRun = async (runId: string): Promise<void> => {
    const run = runs.get(runId);
    if (!run) return;
    const state = run.lifecycle.state;
    if (!isHardTerminalRunState(state)) return;
    await scheduler.cancelRun(runId);
    await scheduler.flush(runId);
    if (runs.get(runId) !== run) return;
    scheduler.removeRun(runId);
    terminalRunStates.set(runId, state);
    run.checkpointResolvers.clear();
    liveAgents.deleteRun(runId);
    eventPublisher.removeRun(runId);
    runs.delete(runId);
  };
  type WorkflowStopResult = { runId: string; state: RunState | "unknown"; stopped: boolean; reason?: "unknown_run" | "already_terminal" };
  const stopWorkflowRun = async (runId: string): Promise<WorkflowStopResult> => {
    const run = runs.get(runId);
    const terminalState = terminalRunStates.get(runId);
    if (!run) return terminalState ? { runId, state: terminalState, stopped: false, reason: "already_terminal" } : { runId, state: "unknown", stopped: false, reason: "unknown_run" };
    const state = run.lifecycle.state;
    if (isHardTerminalRunState(state)) return { runId, state, stopped: false, reason: "already_terminal" };
    await run.lifecycle.terminal("stopped");
    run.abortController.abort();
    run.execution?.cancel();
    await scheduler.cancelRun(run.store.runId);
    await scheduler.flush(run.store.runId);
    await cleanupTerminalRun(runId);
    return { runId, state: "stopped", stopped: true };
  };
  type WorkflowStatusAgent = { id: string; label?: string; path: string; state: AgentRecord["state"]; lastEventAt?: number; accounting?: AgentAccounting };
  type WorkflowStatusResult = { runId: string; workflowName: string; state: RunState; error?: { code: WorkflowErrorCode; message: string }; failedAt?: string; budget?: NonNullable<PersistedRun["budget"]>; usage?: NonNullable<PersistedRun["usage"]>; phase?: string; delivery?: Pick<NonNullable<PersistedRun["delivery"]>, "mode" | "state">; agents: readonly WorkflowStatusAgent[] };
  const workflowStatusRun = async (runId: string, context: unknown): Promise<WorkflowStatusResult> => {
    const { cwd } = hostSessionContext(context);
    if (!cwd || !runId.trim()) throw new WorkflowError("RUN_NOT_FOUND", `Unknown workflow run ${runId} in the current project`);
    for (const sessionId of await listPersistedSessionIds(cwd, home)) {
      if (!(await listRunIds(cwd, sessionId, home, false)).includes(runId)) continue;
      const store = new RunStore(cwd, sessionId, runId, home);
      try {
        const run = await store.loadStatus();
        const failedAt = run.failedAt ?? run.error?.failedAt;
        return {
          runId: run.id, workflowName: run.workflowName, state: run.state,
          ...(run.error ? { error: { code: run.error.code, message: run.error.message } } : {}),
          ...(failedAt ? { failedAt } : {}),
          ...(run.budget === undefined ? {} : { budget: run.budget, ...(run.usage === undefined ? {} : { usage: run.usage }) }),
          ...(run.phase ? { phase: run.phase } : {}),
          ...(run.delivery ? { delivery: { mode: run.delivery.mode, state: run.delivery.state } } : {}),
          agents: run.agents.map((agent) => ({ id: agent.id, ...(agent.label === undefined ? {} : { label: agent.label }), path: agent.path, state: agent.state, ...(agent.lastEventAt === undefined ? {} : { lastEventAt: agent.lastEventAt }), ...(agent.accounting === undefined ? {} : { accounting: agent.accounting }) })),
        };
      } catch {
        continue;
      }
    }
    throw new WorkflowError("RUN_NOT_FOUND", `Unknown workflow run ${runId} in the current project`);
  };
  const answerCheckpoint = async (runId: string, name: string, approved: boolean, silent = false) => {
    const run = runs.get(runId);
    if (!run) return false;
    const checkpoint = await run.store.answerCheckpoint(name, approved);
    if (!checkpoint) return false;
    await eventPublisher.checkpoint(run.store, run.metadata, checkpoint.name, approved ? "approved" : "rejected");
    if ((await run.store.awaitingCheckpoints()).length === 0) await run.lifecycle.resolveAwaitingInput();
    run.checkpointResolvers.get(checkpoint.path)?.(approved);
    run.checkpointResolvers.delete(checkpoint.path);
    if (!silent) deliver(pi, `Workflow ${run.metadata.name} checkpoint ${name}: ${approved ? "Approved" : "Rejected"}.`, !shuttingDown);
    return true;
  };
  const backgroundCheckpointDeliveries = new Set<string>();
  const deliverBackgroundCheckpoint = (workflowName: string, runId: string, checkpoint: { path: string; name: string; prompt: string; context: JsonValue }): void => {
    const key = `${runId}:${checkpoint.path}`;
    if (backgroundCheckpointDeliveries.has(key)) return;
    backgroundCheckpointDeliveries.add(key);
    deliver(pi, `Workflow ${workflowName} checkpoint ${checkpoint.name}: ${checkpoint.prompt}\nContext: ${JSON.stringify(checkpoint.context)}\nRespond with workflow_respond.`, !shuttingDown);
  };
  const checkpointBridge = (runId: string, store: RunStore, metadata: WorkflowMetadata, foreground: boolean | (() => boolean), ui?: { select?: (prompt: string, options: string[]) => Promise<string | undefined> }, headless = false, recovering = false) => {
    const checkpointCounters = new Map<string, number>();
    const isForeground = () => typeof foreground === "function" ? foreground() : foreground;
    return async (raw: Readonly<Record<string, JsonValue>>, signal: AbortSignal): Promise<boolean> => {
      const input = validateCheckpoint(raw);
      const label = nextNamedOccurrence(checkpointCounters, input.name);
      const path = operationPath("checkpoint", label);
      if (headless) {
        const run = runs.get(runId);
        if (!run) fail("CANCELLED", "Workflow cancelled");
        await run.lifecycle.enter();
        try {
          if (signal.aborted) fail("CANCELLED", "Workflow cancelled");
          const answer = await store.awaitCheckpoint({ ...input, name: label, path }, recovering);
          if (answer !== undefined) return answer;
          if (recovering) fail("CHECKPOINT_REQUIRES_UI", `Checkpoint ${label} needs a decision. Open the original Pi session and use /workflow to continue and answer it.`);
          fail("RESUME_INCOMPATIBLE", "Headless CLI checkpoints are unsupported");
        } finally { await run.lifecycle.leave(); }
      }
      if (isForeground() && !ui?.select) fail("RESUME_INCOMPATIBLE", "Foreground checkpoints require UI");
      const alreadyAwaiting = (await store.awaitingCheckpoints()).some((checkpoint) => checkpoint.path === path);
      const replayed = await store.awaitCheckpoint({ ...input, name: label, path });
      if (replayed !== undefined) return replayed;
      if (!alreadyAwaiting) await eventPublisher.checkpoint(store, metadata, label, "awaiting");
      const run = runs.get(runId);
      await run?.lifecycle.enterAwaitingInput();
      if (!alreadyAwaiting && (!isForeground() || !ui?.select)) deliverBackgroundCheckpoint(metadata.name, runId, { ...input, name: label, path });
      const decision = new Promise<boolean>((resolve, reject) => {
        run?.checkpointResolvers.set(path, resolve);
        if (signal.aborted) reject(new WorkflowError("CANCELLED", "Workflow cancelled"));
        else signal.addEventListener("abort", () => { run?.checkpointResolvers.delete(path); reject(new WorkflowError("CANCELLED", "Workflow cancelled")); }, { once: true });
      });
      const answered = await store.awaitCheckpoint({ ...input, name: label, path });
      if (answered !== undefined) {
        if ((await store.awaitingCheckpoints()).length === 0) await run?.lifecycle.resolveAwaitingInput();
        run?.checkpointResolvers.get(path)?.(answered);
        run?.checkpointResolvers.delete(path);
      }
      if (ui?.select && isForeground()) void (async () => {
        while (!signal.aborted && run?.checkpointResolvers.has(path)) {
          const choice = await ui.select?.(input.prompt, ["Approve", "Reject"]);
          if (!choice) {
            if (isForeground()) continue;
            deliverBackgroundCheckpoint(metadata.name, runId, { ...input, name: label, path });
            return;
          }
          if (await answerCheckpoint(runId, label, choice === "Approve", true)) return;
        }
        if (!isForeground() && !signal.aborted && run?.checkpointResolvers.has(path)) deliverBackgroundCheckpoint(metadata.name, runId, { ...input, name: label, path });
      //NOTE: background checkpoint-UI poll loop; swallow so a transient render error stops polling silently instead of surfacing as an unhandled rejection — the pending checkpoint resolves via the normal delivery path below.
      })().catch(() => undefined);
      return decision;
    };
  };
  const registerControlTool = <P extends TSchema>(
    name: string,
    label: string,
    description: string,
    parameters: P,
    outputSchema: TSchema,
    run: (params: Static<P>, signal: AbortSignal, ctx: unknown, onUpdate?: WorkflowRunRecord["update"]) => Promise<{ text: string; details: unknown; structured: unknown }>,
  ) => {
    pi.registerTool({
      name,
      label,
      description,
      parameters,
      outputSchema,
      ...workflowToolExposure(name, codemodeTools),
      async execute(_id, params, signal: AbortSignal, onUpdate, ctx) {
        try {
          const result = await run(params, signal, ctx, onUpdate);
          return { content: [{ type: "text" as const, text: result.text }], details: result.details, structuredContent: result.structured as JsonValue };
        } catch (error) {
          throw mainAgentError(error);
        }
      },
      renderCall(args, theme) { return styledTextBlock(workflowControlCall(name, args, theme)); },
      renderResult(result, options, theme, context) { return workflowCatalogBlock(workflowControlResult(name, context.args, result, options.expanded, theme, context.isError), options.expanded); },
    });
  };

  registerControlTool(
    "workflow_respond",
    "Workflow Respond",
    "Approve or reject one pending workflow checkpoint or budget decision",
    Type.Object({ runId: Type.String(), name: Type.Optional(Type.String()), proposalId: Type.Optional(Type.String()), approved: Type.Boolean() }, { additionalProperties: false }),
    WORKFLOW_RESPOND_OUTPUT,
    async (params, signal, ctx) => {
      if (params.proposalId) {
        const result = await recovery.answerBudgetDecision(params.runId, params.proposalId, params.approved, false, ctx, signal);
        if (!result) { const denied = { state: "budget_exhausted" as const, approved: false, reason: "proposal_not_pending" }; return { text: JSON.stringify(denied), details: denied, structured: denied }; }
        const reason = params.approved ? "approved" : "rejected";
        return { text: completionControlContent(result, params.runId), details: { ...result, reason }, structured: { ...completionControlValue(result, params.runId), reason } };
      }
      if (!params.name) throw new WorkflowError("INVALID_METADATA", "workflow_respond requires name or proposalId");
      const accepted = await answerCheckpoint(params.runId, params.name, params.approved);
      const details = { accepted, state: accepted ? "checkpoint_answered" : "not_pending", approved: params.approved, reason: "checkpoint" };
      return { text: accepted ? "Checkpoint response accepted." : "Checkpoint is not awaiting a response.", details, structured: details };
    },
  );
  registerControlTool(
    "workflow_stop",
    "Workflow Stop",
    "Stop an active workflow run by ID",
    Type.Object({ runId: Type.String() }, { additionalProperties: false }),
    WORKFLOW_STOP_OUTPUT,
    async (params) => {
      const result = await stopWorkflowRun(params.runId);
      return { text: JSON.stringify(result), details: result, structured: result };
    },
  );
  registerControlTool(
    "workflow_status",
    "Workflow Status",
    "Read a compact summary of a workflow run in the current project",
    WORKFLOW_STATUS_PARAMETERS,
    WORKFLOW_STATUS_OUTPUT,
    async (params, _signal, ctx) => {
      const result = await workflowStatusRun(params.runId, ctx);
      return { text: JSON.stringify(result), details: result, structured: result };
    },
  );
  let catalogRegistered = false;
  const registerCatalog = (cwd: string, trustedProject: boolean) => {
    if (catalogRegistered || !pi.getActiveTools().includes("workflow")) return;
    const catalog = registry.catalog({ cwd, projectTrusted: trustedProject, globalSettingsPath: workflowSettingsPath(extensionAgentDir) });
    const hasAliases = Object.keys(catalog.modelAliases ?? {}).length > 0 || Boolean(catalog.modelAliasEntries?.length);
    const hasSettings = catalog.settings !== undefined && [catalog.settings.globalSettingsPath, catalog.settings.projectSettingsPath].some((path) => existsSync(path));
    if (!catalog.functions.length && !hasAliases && !hasSettings) return;
    pi.registerTool({
      name: "workflow_catalog",
      ...workflowToolExposure("workflow_catalog", codemodeTools),
      outputSchema: WORKFLOW_CATALOG_OUTPUT,
      label: "Workflow Catalog",
      description: "List reusable workflow functions and model aliases; pass `name` to load one entry in full",
      parameters: Type.Object({ name: Type.Optional(Type.String({ description: "Registered function or model alias name for full detail" })) }, { additionalProperties: false }),
      async execute(_id, params = {}) {
        const context = { cwd, projectTrusted: trustedProject, globalSettingsPath: workflowSettingsPath(extensionAgentDir) };
        const result = params.name === undefined ? registry.catalogIndex(context) : registry.catalogDetail(params.name, context);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result, structuredContent: result as unknown as JsonValue };
      },
      renderCall(args, theme) {
        const title = theme.fg("toolTitle", theme.bold("workflow_catalog"));
        return styledTextBlock(args.name === undefined ? title : `${title} ${theme.fg("accent", args.name)}`);
      },
      renderResult(result, options, theme) {
        return workflowCatalogBlock(formatWorkflowCatalog(catalogResultValue(result), options.expanded, theme), options.expanded);
      },
    });
    catalogRegistered = true;
  };
  const createAgentExecutor = (root: Omit<AgentExecutionRoot, "agentDir" | "agentSetupHooks">) => new WorkflowAgentExecutor({ ...root, ...(extensionLoad ? { extensionLoad } : {}), agentDir: extensionAgentDir, ...(additionalSkillPaths.length ? { additionalSkillPaths } : {}), agentPreparationHooks: registry.agentPreparationHooks(), agentSetupHooks: registry.agentSetupHooks(), validateExtensionSettings: registry.validateExtensionSettings, onResourceWarning: root.onResourceWarning ?? ((message) => { deliverWarning(pi, message); }), onAgentSettings: (agentId, settings) => { scheduler.setExtensionSettings(agentId, settings); }, onAgentCapabilities: (agentId, capabilities, projectTrusted) => { scheduler.setAttemptCapabilities(agentId, capabilities, projectTrusted); } }, transport);
  const activeSnapshotTools = (tools: readonly string[], active: ReadonlySet<string> | "session") => active === "session"
    ? new Set(tools.filter((tool) => reachableTools(pi).includes(tool) && tool !== "workflow_catalog"))
    : new Set(tools.filter((tool) => active.has(tool) || tool === "workflow_catalog"));
  const validateRecoveryCapabilities = async (store: RunStore, snapshot: Readonly<LaunchSnapshot>, trustedProject: boolean, headless: boolean | undefined): Promise<void> => {
    if (snapshot.projectTrusted === false && trustedProject) fail("RESUME_INCOMPATIBLE", "The original run did not allow project resources. Recover without project approval.");
    const globals = registry.globals();
    const unavailable = snapshot.workflowFunctions?.filter((name) => !Object.hasOwn(globals, name));
    const legacy = headless && unavailable === undefined;
    if (!legacy && !unavailable?.length) return;
    const references = scriptWorkflowFunctionReferences(snapshot.script, unavailable);
    if (!references) fail("RESUME_INCOMPATIBLE", "Cannot verify workflow function dependencies: this older run has no function inventory and accesses the sandbox globals indirectly. Use explicit function references and launch a new run.");
    const unresolved = references.filter((name) => !Object.hasOwn(globals, name));
    // Without an inventory, an unresolved script reference alone does not establish a missing extension function.
    const required = new Set(legacy ? [] : unresolved);
    // Host functions can invoke other functions that the script never names. Check known invocations as well.
    const summary = await store.loadSummary();
    for (const path of [...summary.replayablePaths, ...summary.incompletePaths]) {
      if (!path.startsWith("function/")) continue;
      const name = decodeURIComponent(path.split("/").at(-2) ?? "");
      if (name && (legacy ? !Object.hasOwn(globals, name) : unavailable?.includes(name))) required.add(name);
    }
    if (required.size) {
      const guidance = legacy && snapshot.projectTrusted === undefined
        ? "The original project approval was not recorded, so project resources stay unavailable: restore the original non-project extensions, or launch a new run if it needs project access."
        : "Restore the original extensions and their project approval if needed.";
      fail("RESUME_INCOMPATIBLE", `Required workflow functions are unavailable: ${[...required].join(", ")}. ${guidance}`);
    }
    if (legacy && unresolved.length) fail("RESUME_INCOMPATIBLE", `Cannot verify workflow function dependencies: this older run has no function inventory. Recovery could not verify initialization or availability for: ${unresolved.join(", ")}. If the original run used non-project extensions to supply any of these names, restore those extensions and try again. If recovery is still refused, launch a new run.`);
  };
  const resumeLaunchPrologue = async (input: {
    snapshot: Readonly<LaunchSnapshot>;
    cwd: string;
    trustedProject: boolean;
    rootModel: ModelSpec;
    modelRegistry?: ModelRegistryCapability | undefined;
    signal: AbortSignal;
    resolvedAliases?: Readonly<Record<string, string>>;
    resolvedDynamicAliasNames?: readonly string[];
    blockedAliases?: ReadonlySet<string>;
    blockedAliasTargets?: Readonly<Record<string, string>>;
    withPreflight: boolean;
  }) => {
    const active = new Set(reachableTools(pi).filter((tool) => !INTERNAL_WORKFLOW_TOOLS.includes(tool)));
    const missing = input.snapshot.tools.filter((tool) => tool !== "workflow_catalog").find((tool) => !active.has(tool));
    if (missing) throw new WorkflowError("RESUME_INCOMPATIBLE", `Required tool is unavailable: ${missing}`);
    const settingsPath = workflowSettingsPath(extensionAgentDir);
    const resolution = resolveWorkflowSettings(input.cwd, input.trustedProject, settingsPath);
    const extensionSettings = input.snapshot.settings.extensionSettings;
    const extensionSettingsPath = input.snapshot.settingsSources?.extensionSettings ?? input.snapshot.settingsPath ?? settingsPath;
    registry.validateExtensionSettings(extensionSettings, { source: "effective", cwd: input.cwd, projectTrusted: input.trustedProject, settingsPath: extensionSettingsPath });
    const currentPolicy = resolveAgentResourcePolicy(input.cwd, input.trustedProject, settingsPath);
    const staticAliases = resolution.effective.modelAliases ?? {};
    const previousAliases = input.snapshot.modelAliases ?? input.snapshot.settings.modelAliases ?? {};
    const inventory = modelInventory(input.rootModel, input.modelRegistry);
    const knownModels = input.modelRegistry ? inventory.knownModels : new Set([...input.snapshot.models, ...inventory.knownModels]);
    const availableModels = input.modelRegistry ? inventory.availableModels : new Set([...input.snapshot.models, ...inventory.availableModels]);
    const resolved = input.resolvedAliases ? { aliases: input.resolvedAliases, dynamicNames: input.resolvedDynamicAliasNames ?? [] } : await resolveLaunchAliases(registry, staticAliases, { cwd: input.cwd, projectTrusted: input.trustedProject, rootModel: input.rootModel, knownModels, availableModels, signal: input.signal }, availableModels, knownModels, settingsPath);
    const currentAliases = resolved.aliases;
    const dynamicAliasNames = resolved.dynamicNames;
    const blockedAliases = input.blockedAliases ?? new Set(Object.keys(previousAliases).filter((name) => !Object.prototype.hasOwnProperty.call(currentAliases, name)));
    const blockedAliasTargets = input.blockedAliasTargets ?? Object.fromEntries(Object.entries(previousAliases).filter(([name]) => !Object.prototype.hasOwnProperty.call(currentAliases, name)));
    const script = input.withPreflight ? input.snapshot.script : undefined;
    if (script !== undefined) {
      const resumeAliases = { ...previousAliases, ...currentAliases };
      preflight(script, { models: availableModels, tools: active, modelAliases: resumeAliases, knownModels, settingsPath, skipModelAvailability: true }, input.snapshot.schemas, input.snapshot.metadata, true);
    }
    const refreshed = resumedSnapshotSettings(input.snapshot, resolution, currentAliases);
    const snapshot = createLaunchSnapshot({ ...input.snapshot, settingsPath, ...refreshed, modelAliases: currentAliases });
    return { active, settingsPath, resolution, currentPolicy, previousAliases, knownModels, availableModels, currentAliases, dynamicAliasNames, blockedAliases, blockedAliasTargets, snapshot, script };
  };
  const workflowAgentHandler = (store: RunStore, metadata: WorkflowMetadata, lifecycle: RunLifecycle, executor: WorkflowAgentExecutor, cwd: string, runId: string) => {
    // Replay lookup and spawn are serialised per run so concurrent agent(...) calls reach the scheduler in call order.
    const admission = new SerialLane();
    return async (prompt: string, options: Readonly<Record<string, JsonValue>>, agentSignal: AbortSignal, identity: AgentIdentity) => {
      const registered = await enterCall(store, lifecycle);
      try {
        const path = agentIdentityPath(identity);
        const admitted = await admission.run(async () => {
          const replayed = await store.replay(path);
          if (replayed) return { replayed };
          const worktree = agentWorktree(identity);
          const agentCwd = worktree.worktreeOwner ? (await persistWorktree(store, metadata, worktree.worktreeOwner)).cwd : cwd;
          const model = typeof options.model === "string" ? options.model : undefined;
          const requestedLabel = typeof options.label === "string" ? options.label : undefined;
          const skills = Array.isArray(options.skills) ? options.skills as string[] : undefined;
          const extensions = Array.isArray(options.extensions) ? options.extensions as string[] : undefined;
          const contextFiles = Array.isArray(options.contextFiles) && options.contextFiles.every(isContextFileScope) ? options.contextFiles : undefined;
          // A paused resume replaces the run executor with refreshed aliases; new identities must prepare against it.
          const current = runs.get(runId)?.executor ?? executor;
          const configuration = await current.prepare({ label: requestedLabel ?? "agent", workflowName: metadata.name, agentOptions: options, agentIdentity: identity, ...(worktree.worktreeOwner ? { worktreeOwner: worktree.worktreeOwner } : {}) }, agentCwd, agentSignal);
          const resolved = configuration;
          const label = requestedLabel ?? configuration.label ?? resolved.model.model;
          const tools = resolved.tools;
          const schema = object(options.outputSchema) ? options.outputSchema : undefined;
          const sessionPath = identity.handle !== undefined && identity.turn !== undefined ? await handleTurnInput(store, identity.handle, identity.turn) : undefined;
          const continuity = identity.handle === undefined ? undefined : sessionPath ? "continued" as const : "fresh" as const;
          if (agentSignal.aborted) fail("CANCELLED", "Workflow cancelled");
          return { spawned: scheduler.spawn(runId, prompt, { label, ...(requestedLabel ? { requestedLabel } : {}), ...(identity.parentBreadcrumb ? { parentBreadcrumb: identity.parentBreadcrumb } : {}), cwd: agentCwd, tools, ...(skills ? { skills } : {}), ...(extensions ? { extensions } : {}), ...worktree, ...(model ? { model } : {}), ...(contextFiles ? { contextFiles } : {}), ...(schema ? { schema } : {}), ...(typeof options.retries === "number" ? { retries: options.retries } : {}), ...(positiveInteger(options.timeoutMs) || options.timeoutMs === null ? { timeoutMs: options.timeoutMs } : {}), ...(sessionPath ? { sessionPath } : {}), ...(continuity ? { continuity } : {}), agentOptions: options, agentIdentity: identity, configuration }) };
        });
        registered();
        if ("replayed" in admitted) return admitted.replayed.value;
        const { spawned } = admitted;
        const cancel = () => { scheduler.cancel(spawned.id); };
        if (agentSignal.aborted) cancel(); else agentSignal.addEventListener("abort", cancel, { once: true });
        const outcome = await spawned.result.finally(() => { agentSignal.removeEventListener("abort", cancel); });
        if (!outcome.ok) throw new WorkflowError(outcome.error.code as WorkflowErrorCode, outcome.error.message);
        try {
          if (agentSignal.aborted) fail("CANCELLED", "Workflow cancelled");
          await store.complete(path, outcome.value);
        } finally { scheduler.releaseResult(spawned.id); }
        return outcome.value;
      } finally { registered(); await lifecycle.leave(); }
    };
  };
  const recovery = createWorkflowRecovery({
    pi, home, runs, scheduler, eventPublisher, persistRunState, projectTrusted, resumeHostContext, ensureSessionLease, coordinateRunMutation, createAgentExecutor, activeSnapshotTools, frozenResourcePolicy, validateRecoveryCapabilities, resolveLaunchPrologue: resumeLaunchPrologue, workflowAgentHandler, shellForRun, toolForRun, resolveWorktree, checkpointBridge, phaseBridge, logBridge, lifecycleFor, createProviderErrorRecovery, cleanupTerminalRun, deliver: (content) => { deliver(pi, content, !shuttingDown); }, deliverTerminal: deliveryController.deliverTerminal, trackDelivery: deliveryController.trackDelivery, workflowToolUpdate, registry, modelSpec,
  });
  const resumeSelectedWorkflow = async (runId: string, foreground: boolean, context: unknown, budgetPatch?: unknown): Promise<{ workflowName: string; state: "running" | "completed" | "awaiting_approval"; attached: boolean; value?: JsonValue }> => {
    const run = runs.get(runId);
    if (!run) throw new WorkflowError("RESUME_INCOMPATIBLE", `Unknown workflow run ${runId} in the current project and Pi session`);
    const host = object(context) ? context : {};
    const hasUI = host.hasUI === true;
    const capabilities = uiHostCapabilities(host.ui);
    const ui = capabilities?.select ? { select: capabilities.select } : {};
    const recoveryContext = { ...resumeHostContext(context) };
    if (run.lifecycle.state === "pausing") {
      await run.lifecycle.resume();
      return { workflowName: run.metadata.name, state: "running", attached: deliveryController.isForegroundAttached(runId) };
    }
    if (run.lifecycle.state === "paused") {
      const wasAttached = deliveryController.isForegroundAttached(runId);
      if (!foreground && wasAttached) await deliveryController.moveForegroundToBackground(runId);
      if (foreground && !wasAttached) {
        run.foreground = true;
        await persistRunState(run.store, run.metadata, (current) => ({ ...current, delivery: { ...(current.delivery ?? {}), mode: "foreground", state: "attached" } }));
        await run.store.setLaunchMode("foreground");
      } else if (!foreground) run.foreground = false;
      else run.foreground = true;
      await recovery.refreshPausedRunAliases(run, { ...recoveryContext, projectTrusted: projectTrusted(context) });
      const claimedForegroundResume = foreground && !wasAttached;
      if (claimedForegroundResume) deliveryController.foregroundResumeClaims.add(run.store);
      const completion = run.completion;
      await run.lifecycle.resume();
      if (!foreground) return { workflowName: run.metadata.name, state: "running", attached: false };
      if (!completion) { if (claimedForegroundResume) deliveryController.foregroundResumeClaims.delete(run.store); return { workflowName: run.metadata.name, state: "running", attached: false }; }
      const markDelivered = async () => { if (!wasAttached) await run.store.updateState((current) => current.delivery?.mode === "foreground" && current.delivery.state === "attached" ? { ...current, delivery: { ...current.delivery, state: "delivered" } } : current); };
      try {
        const completed = await completion as { value?: JsonValue };
        await markDelivered();
        return { workflowName: run.metadata.name, state: "completed", attached: wasAttached, ...(!wasAttached && completed.value !== undefined ? { value: completed.value } : {}) };
      } catch (error) {
        await markDelivered();
        if (wasAttached && error && typeof error === "object") Object.defineProperty(error, "workflowResumeAttached", { value: true });
        throw error;
      }
    }
    if (!foreground && deliveryController.isForegroundAttached(runId)) await deliveryController.moveForegroundToBackground(runId);
    if (run.lifecycle.state === "budget_exhausted") {
      const result = await recovery.resumeWorkflowRun(runId, budgetPatch, context, undefined, foreground, foreground);
      return { workflowName: run.metadata.name, state: result.state === "completed" ? "completed" : result.state === "awaiting_approval" ? "awaiting_approval" : "running", attached: false, ...(result.state === "completed" && result.value !== undefined ? { value: result.value } : {}) };
    }
    if (run.lifecycle.state !== "interrupted") throw new WorkflowError("RESUME_INCOMPATIBLE", `Workflow run state changed: ${run.lifecycle.state}`);
    const completed = await recovery.coldResumeRun(run, hasUI, ui, projectTrusted(context), recoveryContext, foreground, foreground);
    return completed ? { workflowName: run.metadata.name, state: "completed", attached: false, value: completed.value } : { workflowName: run.metadata.name, state: "running", attached: false };
  };
  registerControlTool(
    "workflow_retry",
    "Workflow Retry",
    "Retry a failed workflow run by replaying its completed structural operations",
    WORKFLOW_RETRY_PARAMETERS,
    WORKFLOW_RECOVERY_OUTPUT,
    async (params, signal, ctx, onUpdate) => {
      const result = await recovery.retryWorkflowRun(params.runId, ctx, signal, params.foreground, params.expectedState, onUpdate);
      return { text: completionControlContent(result), details: result, structured: completionControlValue(result) };
    },
  );
  registerControlTool(
    "workflow_resume",
    "Workflow Resume",
    "Resume an exhausted workflow with unchanged or patched aggregate budgets",
    Type.Object({ runId: Type.String(), expectedState: Type.Optional(Type.String({ description: "Persisted source state observed before recovery" })), budget: Type.Optional(Type.Unknown()), foreground: Type.Optional(Type.Boolean({ description: "Override the source launch mode for this recovery" })) }, { additionalProperties: false }),
    WORKFLOW_RECOVERY_OUTPUT,
    async (params, signal, ctx) => {
      const result = await recovery.resumeWorkflowRun(params.runId, params.budget, ctx, signal, params.foreground, true, params.expectedState);
      return { text: completionControlContent(result), details: result, structured: completionControlValue(result) };
    },
  );
  const deliverStaleTerminal = async (store: RunStore, run: PersistedRun): Promise<void> => {
    if (!((run.delivery?.mode === "foreground" && run.delivery.state === "attached") || (run.delivery?.mode === "background" && run.delivery.state === "pending"))) return;
    if (run.state === "completed") {
      const resultPath = join(store.directory, "result.json");
      let resultBytes = 0;
      let hasResult = true;
      try { resultBytes = await store.resultBytes(); } catch (error) { if (!isNodeError(error, "ENOENT")) throw error; hasResult = false; }
      await deliveryController.deliverTerminal(store, completionDescriptor({ runId: run.id, ...(hasResult ? { resultPath } : {}), resultBytes }));
      return;
    }
    const error = run.error ? new WorkflowError(run.error.code, run.error.message) : new WorkflowError(run.state === "stopped" ? "CANCELLED" : "INTERNAL_ERROR", `Workflow ${run.workflowName} ended in ${run.state} without an error`);
    await deliveryController.deliverTerminal(store, formatWorkflowFailureDeliveryFallback(run.workflowName, run.id, store.directory, error, run.state === "failed"), true);
  };
  let startup: Promise<void> | undefined;
  let adoptingSession = false;
  pi.on("session_start", (_event, ctx) => (startup ??= restoreSession(ctx)));
  const restoreSession = async (ctx: ExtensionContext) => {
    try {
    releaseWorkflowRegistry = retainWorkflowRegistry();
    registry.freeze();
    registerCatalog(ctx.cwd, projectTrusted(ctx));
    await ensureSessionLease(ctx.cwd, ctx.sessionManager.getSessionId());
    let retention: WorkflowSettings["retention"];
    try { retention = resolveWorkflowSettings(ctx.cwd, projectTrusted(ctx), workflowSettingsPath(extensionAgentDir)).effective.retention; } catch { retention = undefined; }
    const runIds = await listRunIds(ctx.cwd, ctx.sessionManager.getSessionId(), home);
    for (const runId of runIds) {
      if (runs.has(runId)) continue;
      const store = new RunStore(ctx.cwd, ctx.sessionManager.getSessionId(), runId, home);
      let loaded: { run: PersistedRun; snapshot: Readonly<LaunchSnapshot> };
      try { loaded = await store.load(); } catch { if (!await store.isComplete()) await store.delete(true).catch(() => undefined); continue; }
      // Stale terminal delivery is best effort; a corrupt run must not block session recovery.
      if (isHardTerminalRunState(loaded.run.state)) { terminalRunStates.set(runId, loaded.run.state); await deliverStaleTerminal(store, loaded.run).catch(() => undefined); continue; }
      if (loaded.run.state !== "interrupted" && loaded.run.state !== "budget_exhausted") {
        const previousState = loaded.run.state;
        await store.updateState((current) => {
          if (["completed", "failed", "stopped", "interrupted", "budget_exhausted"].includes(current.state)) return current;
          return withoutActiveShells({ ...current, state: "interrupted" });
        });
        loaded = { ...loaded, run: (await store.load()).run };
        await eventPublisher.runState(store, loaded.snapshot.metadata, previousState, "interrupted", "session_shutdown");
        loaded = { ...loaded, run: (await store.load()).run };
      } else if (loaded.run.activeShells !== undefined || loaded.run.activeShellStartedAt !== undefined || loaded.run.activeShellsByPhase !== undefined) {
        await store.updateState((current) => {
          if (HARD_TERMINAL_RUN_STATES.has(current.state)) return current;
          return withoutActiveShells(current);
        });
        loaded = { ...loaded, run: (await store.load()).run };
      }
      const model = modelSpec(loaded.snapshot.models[0] ?? "", { provider: ctx.model?.provider ?? "", model: ctx.model?.id ?? "", thinking: pi.getThinkingLevel() });
      const budget = validateBudget(loaded.run.budget ?? loaded.snapshot.budget);
      eventPublisher.seedBudget(runId, loaded.run.budgetEvents);
      const budgetRuntime = new WorkflowBudgetRuntime(budget, loaded.run.budgetVersion ?? 1, loaded.run.usage, loaded.run.budgetEvents, { active: loaded.run.state === "running" });
      const lifecycle = lifecycleFor(store, loaded.run.state, loaded.snapshot.metadata);
      const providerPause = async () => { deliver(pi, `Workflow ${loaded.snapshot.metadata.name} paused: provider limit.`, !shuttingDown); await lifecycle.providerPause(); };
      const abortController = new AbortController();
      const providerErrorRecovery = createProviderErrorRecovery(ctx, new Set(loaded.snapshot.models), () => { abortController.abort(); });
      runs.set(runId, { executor: createAgentExecutor({ cwd: ctx.cwd, projectTrusted: projectTrusted(ctx), model, tools: activeSnapshotTools(loaded.snapshot.tools, "session"), resourceSelectors: snapshotResourcePolicy(loaded.snapshot, store.cwd, projectTrusted(ctx), workflowSettingsPath(extensionAgentDir)).effective, extensionSettings: loaded.snapshot.settings.extensionSettings, availableModels: new Set(loaded.snapshot.models), knownModels: new Set(loaded.snapshot.models), ...(loaded.snapshot.modelAliases ?? loaded.snapshot.settings.modelAliases ? { modelAliases: loaded.snapshot.modelAliases ?? loaded.snapshot.settings.modelAliases } : {}), ...(loaded.snapshot.settingsSources?.modelAliases ? { settingsPath: loaded.snapshot.settingsSources.modelAliases } : loaded.snapshot.settingsPath ? { settingsPath: loaded.snapshot.settingsPath } : {}), runStore: store, providerPause, agentResourcePolicy: frozenResourcePolicy(snapshotResourcePolicy(loaded.snapshot, store.cwd, projectTrusted(ctx), workflowSettingsPath(extensionAgentDir))) }), store, metadata: loaded.snapshot.metadata, model, lifecycle, budget: budgetRuntime, abortController, projectTrusted: () => projectTrusted(ctx), checkpointResolvers: new Map(), ...(providerErrorRecovery ? { providerErrorRecovery } : {}) });
      for (const checkpoint of await store.awaitingCheckpoints()) deliver(pi, `Workflow ${loaded.snapshot.metadata.name} checkpoint ${checkpoint.name}: ${checkpoint.prompt}\nContext: ${JSON.stringify(checkpoint.context)}\nRespond with workflow_respond.`, !shuttingDown);
      for (const decision of await store.pendingWorkflowDecisions()) deliver(pi, recovery.budgetDecisionDelivery(loaded.snapshot.metadata, decision), !shuttingDown);
      scheduler.restoreRun(runId, loaded.snapshot.settings.concurrency, loaded.snapshot.identityVersion === LAUNCH_SNAPSHOT_IDENTITY_VERSION ? await store.loadOwnership() : [], () => runs.get(runId)?.budget.checkAgentLaunch(), loaded.snapshot.settings.extensionSettings);
    }
    if (runIds.length > 0) getTrajectoryHost()?.autoAttach(trajectoryProvider, ctx);
    // An adopted session may still need a terminal source until its retry child exists.
    // Defer optional housekeeping to a later ordinary session rather than race recovery.
    if (retention !== undefined && !adoptingSession) void retainTerminalRuns({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), ...(home === undefined ? {} : { home }), allSessions: true, retention }).catch(() => undefined);
    const resumeSelect = uiHostCapabilities(ctx.ui)?.select;
    if (ctx.hasUI && resumeSelect) {
      const interrupted = [...runs.values()].filter((r) => r.lifecycle.state === "interrupted");
      if (interrupted.length > 0) {
        const labels = interrupted.map((r) => `Resume: ${r.metadata.name} (${r.store.runId.slice(0, 8)})`);
        const options = [...labels, ...(interrupted.length > 1 ? ["Resume all"] : []), "Skip"];
        const choice = await resumeSelect(`${String(interrupted.length)} interrupted workflow${interrupted.length > 1 ? "s" : ""} found`, options);
        if (choice && choice !== "Skip") {
          const toResume = choice === "Resume all" ? interrupted : interrupted.filter((_, i) => labels[i] === choice);
          await Promise.all(toResume.map(async (run) => {
            try { await recovery.coldResumeRun(run, true, ctx.ui, projectTrusted(ctx), resumeHostContext(ctx), undefined, false); ctx.ui.notify(`Resumed workflow ${run.metadata.name}.`, "info"); }
            catch (error) { ctx.ui.notify(`Cannot resume ${run.metadata.name}: ${errorText(error)}`, "warning"); }
          }));
        }
      }
    }
    } catch (error) {
      await releaseSessionResources();
      throw error;
    }
  };
  // Local host controls for piewf. These are not registered as agent tools or exposed across processes.
  const localHost: HeadlessWorkflowHost = {
    ensureSessionLease,
    adoptSession: () => { adoptingSession = true; },
    ready: () => startup,
    async resumeHeadless(runId: string, context: unknown, signal: AbortSignal, budget: JsonValue | undefined, approveBudget: boolean, update: NonNullable<WorkflowRunRecord["update"]>) {
      const run = runs.get(runId);
      if (!run || (run.lifecycle.state !== "interrupted" && run.lifecycle.state !== "budget_exhausted")) throw new WorkflowError("RESUME_INCOMPATIBLE", `Run ${runId} is not resumable`);
      run.update = update;
      run.foreground = true;
      if (run.lifecycle.state === "budget_exhausted") return recovery.resumeWorkflowRun(runId, budget, context, signal, true, true, "budget_exhausted", approveBudget);
      if (budget !== undefined || approveBudget) throw new WorkflowError("RESUME_INCOMPATIBLE", "Budget changes are only supported on budget-exhausted runs");
      const result = await recovery.coldResumeRun(run, false, {}, projectTrusted(context), { ...resumeHostContext(context), signal }, true);
      return { state: "completed", value: result?.value };
    },
    async controlForeground(runId: string, action: "pause" | "cancel-pause" | "stop" | "interrupt") {
      const run = runs.get(runId);
      if (!run || run.lifecycle.state === "interrupted" || SHUTDOWN_TERMINAL_RUN_STATES.has(run.lifecycle.state)) return;
      if (action === "stop") { await stopWorkflowRun(runId); await run.lifecycle.idle(); return; }
      if (action === "pause") {
        if (run.lifecycle.state === "running") await run.lifecycle.pause(true);
        else if (run.lifecycle.state === "paused") await run.lifecycle.terminal("interrupted", "pause");
        return;
      }
      if (action === "cancel-pause") { if (run.lifecycle.state === "pausing") await run.lifecycle.resume(); return; }
      await run.lifecycle.terminal("interrupted");
      run.abortController.abort();
      run.execution?.cancel();
      await scheduler.cancelRun(runId);
      await run.lifecycle.idle();
    },
  };
  const workflowTool: ToolDefinition<typeof WORKFLOW_TOOL_PARAMETERS, WorkflowToolResult, WorkflowProgressRenderState> = {
    name: "workflow",
    label: WORKFLOW_TOOL_LABEL,
    description: WORKFLOW_TOOL_DESCRIPTION,
    promptSnippet: WORKFLOW_TOOL_PROMPT_SNIPPET,
    parameters: WORKFLOW_TOOL_PARAMETERS,
    outputSchema: WORKFLOW_LAUNCH_OUTPUT,
    prepareLoadout: prepareScriptToolLoadout,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let resolveDetached: ((result: ForegroundDetachResult) => void) | undefined;
      let foregroundStore: RunStore | undefined;
      let completionInstalled = false;
      const detachedResult = params.foreground ? new Promise<ForegroundDetachResult>((resolve) => { resolveDetached = resolve; }) : undefined;
      const detachedToolResult = (run: PersistedRun) => {
        const detached = { runId: run.id, state: "running" as const, detached: true as const };
        return { content: [{ type: "text" as const, text: JSON.stringify(detached) }], details: { ...detached, run, preview: `Moved workflow ${run.id} to background.` }, structuredContent: detached };
      };
      try {
      const headless = object(ctx) && ctx.headless === true;
      const settingsPath = workflowSettingsPath(extensionAgentDir);
      if (!ctx.model) throw new WorkflowError("UNKNOWN_MODEL", "A launching model is required");
      const budget = validateBudget(params.budget);
      const rootModel: ModelSpec = { provider: ctx.model.provider, model: ctx.model.id, thinking: pi.getThinkingLevel() };
      const rootModelName = `${rootModel.provider}/${rootModel.model}`;
      const modelRegistry = contextHostCapabilities(ctx).modelRegistry;
      const inventory = modelInventory(rootModel, modelRegistry);
      const knownModels = inventory.knownModels;
      const availableModels = inventory.availableModels;
      const rootTools = reachableTools(pi).filter((name) => !INTERNAL_WORKFLOW_TOOLS.includes(name));
      const trustedProject = projectTrusted(ctx);
      const launchCwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
      const launch = workflowLaunchSettings(launchCwd, trustedProject, settingsPath, params.concurrency);
      const runController = new AbortController();
      let foregroundAttached = Boolean(params.foreground);
      const onForegroundAbort = () => { runController.abort(); };
      if (signal?.aborted) runController.abort(); else signal?.addEventListener("abort", onForegroundAbort, { once: true });
      const resolvedAliases = await resolveLaunchAliases(registry, launch.settings.modelAliases ?? {}, { cwd: launchCwd, projectTrusted: trustedProject, rootModel, knownModels, availableModels, signal: runController.signal }, availableModels, knownModels, settingsPath);
      const modelAliases = resolvedAliases.aliases;
      const settings = Object.freeze({ ...launch.settings, ...(Object.keys(modelAliases).length ? { modelAliases } : {}) });
      if (launch.resolution.global.extensionSettings !== undefined) registry.validateExtensionSettings(launch.resolution.global.extensionSettings, { source: "global", cwd: ctx.cwd, projectTrusted: trustedProject, settingsPath: launch.resolution.globalSettingsPath });
      if (trustedProject && launch.resolution.project.extensionSettings !== undefined) registry.validateExtensionSettings(launch.resolution.project.extensionSettings, { source: "project", cwd: ctx.cwd, projectTrusted: true, settingsPath: launch.resolution.projectSettingsPath });
      const validated = validateWorkflowLaunchWithRegistry(params, { cwd: ctx.cwd, agentDir: extensionAgentDir, projectTrusted: trustedProject, availableModels, rootTools: new Set(rootTools), modelAliases, knownModels, settingsPath, ...(settings.extensionSettings === undefined ? {} : { extensionSettings: settings.extensionSettings }) }, registry);
      const { script, checked } = validated;
      const toolContext = scriptToolContext(ctx);
      validateScriptToolReferences(script, toolContext);
      // Headless hosts that tolerated extension load failures report them with the extensions they loaded.
      const strings = (value: unknown) => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
      const loadErrors = object(ctx) ? strings(ctx.extensionLoadErrors) : [];
      if (loadErrors.length) extensionLoad = Object.freeze({ errors: loadErrors, loaded: object(ctx) ? strings(ctx.loadedExtensionPaths) : [] });
      const executorRoot = { cwd: ctx.cwd, projectTrusted: launch.resourcePolicy.projectTrusted, model: rootModel, tools: new Set(rootTools), resourceSelectors: launch.resourcePolicy.effective, extensionSettings: settings.extensionSettings, availableModels, knownModels, modelAliases, dynamicModelAliasNames: resolvedAliases.dynamicNames, settingsPath, agentResourcePolicy: frozenResourcePolicy(launch.resourcePolicy) };
      // Runtime emits the same resource warnings, so inspection stays silent.
      await inspectStaticAgentConfigurations(createAgentExecutor({ ...executorRoot, onResourceWarning: () => undefined }), script, checked.metadata.name, runController.signal, registry.functions());
      await ensureSessionLease(ctx.cwd, ctx.sessionManager.getSessionId());
      // Cancellation can arrive while the lease or a queued parent validation is pending; no run may be created after it.
      const assertLaunchActive = () => { if (runController.signal.aborted) throw new WorkflowError("CANCELLED", "Workflow launch cancelled"); };
      assertLaunchActive();
      const runId = randomUUID();
      const args = params.args ?? null;
      encoded(args);
      const runContext = workflowRunContext(ctx.cwd, ctx.sessionManager.getSessionId(), runId, checked.metadata, args, runController.signal);
      const store = new RunStore(ctx.cwd, ctx.sessionManager.getSessionId(), runId, home);
      const parentRunId = params.parentRunId;
      const snapshotModels = [...new Set([rootModelName, ...checked.referenced.models])];
      const snapshot = createLaunchSnapshot({ script, args, metadata: checked.metadata, projectTrusted: trustedProject, workflowFunctions: Object.keys(registry.globals()), launchMode: params.foreground ? "foreground" : "background", settings, settingsPath, settingsSources: { ...launch.resolution.sources, concurrency: params.concurrency === undefined ? launch.resolution.sources.concurrency : "per-run options" }, ...(Object.keys(modelAliases).length ? { modelAliases } : {}), ...(budget ? { budget } : {}), ...(checked.referenced.phases.length ? { phases: checked.referenced.phases } : {}), models: snapshotModels, tools: rootTools, agentConfigurations: {}, schemas: checked.schemas });
      const budgetRuntime = new WorkflowBudgetRuntime(budget);
      const initialBudget = budgetRuntime.snapshot();
      const createRun = () => { assertLaunchActive(); return store.create({ id: runId, workflowName: checked.metadata.name, cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), state: "running", ...(parentRunId !== undefined ? { parentRunId } : {}), agents: [], agentSessions: [], delivery: params.foreground ? { mode: "foreground", state: "attached", toolCallId } : { mode: "background", state: "pending" }, ...(budget ? { budget } : {}), budgetVersion: 1, ...initialBudget }, snapshot); };
      // Parent validation and persistence share the mutation lane so a manual deletion cannot remove the parent between the two.
      if (parentRunId !== undefined) await coordinateRunMutation(async () => { await store.validateParentRun(parentRunId); await createRun(); });
      else await createRun();
      foregroundStore = params.foreground ? store : undefined;
      getTrajectoryHost()?.autoAttach(trajectoryProvider, ctx);
      if (params.foreground) {
        const delivery: ForegroundDelivery = {
          store, detached: false,
          detach: async () => {
            let moved: boolean | undefined;
            await store.updateState((current) => {
              if (HARD_TERMINAL_RUN_STATES.has(current.state) || current.delivery?.mode !== "foreground" || current.delivery.state !== "attached") return current;
              moved = true;
              return { ...current, delivery: { mode: "background", state: "pending" } };
            });
            if (moved !== true) throw new WorkflowError("RESUME_INCOMPATIBLE", `Workflow ${runId} is no longer an attached foreground run`);
            foregroundAttached = false;
            delivery.detached = true;
            const activeRun = runs.get(runId);
            if (activeRun) { activeRun.foreground = false; delete activeRun.update; }
            await store.setLaunchMode("background");
            for (const checkpoint of await store.awaitingCheckpoints()) deliverBackgroundCheckpoint(checked.metadata.name, runId, checkpoint);
            signal?.removeEventListener("abort", onForegroundAbort);
            const run = (await store.load()).run;
            const result = { runId, state: "running" as const, detached: true as const, run };
            resolveDetached?.(result);
            return result;
          },
        };
        deliveryController.foregroundDeliveries.set(toolCallId, delivery);
      }
      const lifecycle = lifecycleFor(store, "running", checked.metadata);
      const backgroundLaunch = !params.foreground;
      const providerPause = async () => { if (!foregroundAttached) deliver(pi, `Workflow ${checked.metadata.name} paused: provider limit.`, !shuttingDown); await lifecycle.providerPause(); };
      const providerErrorRecovery = createProviderErrorRecovery(ctx, availableModels, () => { runController.abort(); });
      const executor = createAgentExecutor({ ...executorRoot, runStore: store, providerPause, runContext });
      const runRecord: WorkflowRunRecord = { executor, store, metadata: checked.metadata, model: rootModel, lifecycle, budget: budgetRuntime, abortController: runController, foreground: foregroundAttached, projectTrusted: () => projectTrusted(ctx), checkpointResolvers: new Map(), ...(providerErrorRecovery ? { providerErrorRecovery } : {}), ...(params.foreground && onUpdate ? { update: onUpdate } : {}) };
      runs.set(runId, runRecord);
      if (params.foreground && onUpdate) onUpdate(workflowToolUpdate((await store.load()).run));
      scheduler.addRun(runId, settings.concurrency, () => runs.get(runId)?.budget.checkAgentLaunch(), settings.extensionSettings);
      const execution = runWorkflow(script, args, withWorkflowFunctions({ tool: (identifier, toolArgs, signal, identity) => toolForRun(store, lifecycle, toolContext, identifier, toolArgs, signal, identity), shell: (command, options, signal, identity) => shellForRun(store, checked.metadata, lifecycle, command, options, signal, identity), agent: workflowAgentHandler(store, checked.metadata, lifecycle, executor, ctx.cwd, runId), worktree: async (owner) => resolveWorktree(store, checked.metadata, owner), checkpoint: checkpointBridge(runId, store, checked.metadata, () => runs.get(runId)?.foreground ?? foregroundAttached, ctx.hasUI ? ctx.ui : undefined, headless), phase: phaseBridge(store, checked.metadata, lifecycle), log: logBridge(store, lifecycle, checked.metadata.name), evidence: evidenceBridge(store, lifecycle) }, store, runContext, registry, settings.extensionSettings, headless ? lifecycle : undefined), runController.signal);
      runRecord.execution = execution;
      await eventPublisher.runStarted(store, checked.metadata);
      const finish = execution.result.then(async (value) => {
        await scheduler.flush(runId);
        if (isExternallyEndedRunState(lifecycle.state)) throw new WorkflowError("CANCELLED", "Workflow cancelled");
        if (budgetRuntime.hardExhausted) throw new WorkflowError("BUDGET_EXHAUSTED", "Budgeted work was attempted after hard exhaustion");
        const resultPath = await store.saveResult(value);
        const resultBytes = await store.resultBytes();
        if (isExternallyEndedRunState(lifecycle.state)) throw new WorkflowError("CANCELLED", "Workflow cancelled");
        await lifecycle.terminal("completed", "completed");
        await eventPublisher.runCompleted(store, checked.metadata, resultPath);
        return { value, resultPath, resultBytes };
      }).catch(async (error: unknown) => {
        await scheduler.flush(runId);
        const typed = error instanceof WorkflowError ? error : new WorkflowError("INTERNAL_ERROR", String(error));
        if (!isExternallyEndedRunState(lifecycle.state)) await lifecycle.terminal(typed.code === "CANCELLED" ? "stopped" : typed.code === "BUDGET_EXHAUSTED" ? "budget_exhausted" : "failed", typed.code);
        if (headless) await lifecycle.idle();
        const persisted = await persistRunState(store, checked.metadata, (current) => persistedFailure({ ...current, ...budgetRuntime.snapshot() }, typed));
        const ended = lifecycle.state;
        const state = isExternallyEndedRunState(ended) ? ended : "failed";
        await eventPublisher.runFailed(store, checked.metadata, typed, state);
        const diagnostic = await createWorkflowFailureDiagnostics(store, checked.metadata, typed, persisted);
        markWorkflowFailureDiagnostics(typed, diagnostic);
        if (params.foreground) deliveryController.pendingFailureDiagnostics.set(toolCallId, { diagnostic, store });
        throw typed;
      });
      const completion = finish.finally(() => cleanupTerminalRun(runId));
      runRecord.completion = completion;
      completionInstalled = true;
      const deliverFailureContent = (error: unknown): string => {
        const diagnostic = failureDiagnosticsFrom(error);
        return diagnostic ? formatWorkflowFailureDelivery(diagnostic) : formatWorkflowFailureDeliveryFallback(checked.metadata.name, runId, store.directory, error);
      };
      type Completion = { value: JsonValue; resultPath: string; resultBytes: number };
      const completionContent = (mode: "foreground" | "background", result: Completion): (() => Promise<string>) => async () => (await completionDeliveryFromStore({ mode, name: checked.metadata.name, runId, value: result.value, resultPath: result.resultPath, resultBytes: result.resultBytes, store, context: completionContext(ctx) })).content;
      if (backgroundLaunch) {
        deliveryController.trackDelivery(completion.then(async (result) => {
          await deliveryController.deliverTerminal(store, completionContent("background", result));
        }, async (error: unknown) => {
          await deliveryController.deliverTerminal(store, deliverFailureContent(error), true);
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify({ runId, state: "running" }) }], details: { runId, preview: `Started workflow ${runId}.` }, structuredContent: { runId, state: "running" } };
      }
      deliveryController.trackDelivery(completion.then(async (result) => {
        await deliveryController.deliverDetachedTerminal(toolCallId, completionContent("background", result));
      }, async (error: unknown) => {
        await deliveryController.deliverDetachedTerminal(toolCallId, deliverFailureContent(error), true);
      }));
      const outcome = detachedResult === undefined
        ? { kind: "completed" as const, result: await completion }
        : await Promise.race([
          completion.then((result) => ({ kind: "completed" as const, result })),
          detachedResult.then((result) => ({ kind: "detached" as const, result })),
        ]);
      if (outcome.kind === "detached") return detachedToolResult(outcome.result.run);
      const { value, resultPath, resultBytes } = outcome.result;
      const foregroundDelivery = await completionDeliveryFromStore({ mode: "foreground", name: checked.metadata.name, runId, value, resultPath, resultBytes, store, context: completionContext(ctx) });
      const claim = await deliveryController.claimForegroundDelivery(store, toolCallId);
      if (claim === "detached") {
        // deliverTerminal sends only if the detached follow-up handler has not already sent.
        await deliveryController.deliverTerminal(store, completionContent("background", outcome.result));
        deliveryController.foregroundDeliveries.delete(toolCallId);
        return detachedToolResult((await store.load()).run);
      }
      deliveryController.foregroundDeliveries.delete(toolCallId);
      const run = (await store.load()).run;
      return { content: [{ type: "text" as const, text: foregroundDelivery.content }, ...(foregroundDelivery.inlined ? [{ type: "text" as const, text: `Workflow run ID: ${runId}` }] : [])], details: { runId, value, run }, structuredContent: { runId, state: "completed", value } };
      } catch (error) {
        if (params.foreground && foregroundStore && completionInstalled) {
          const claim = await deliveryController.claimForegroundDelivery(foregroundStore, toolCallId);
          if (claim === "detached") {
            // deliverTerminal sends only if the detached follow-up handler has not already sent.
            const failed = await foregroundStore.load();
            const diagnostic = failureDiagnosticsFrom(error);
            await deliveryController.deliverTerminal(foregroundStore, diagnostic ? formatWorkflowFailureDelivery(diagnostic) : formatWorkflowFailureDeliveryFallback(failed.run.workflowName, failed.run.id, foregroundStore.directory, error), true);
            deliveryController.foregroundDeliveries.delete(toolCallId);
            return detachedToolResult((await foregroundStore.load()).run);
          }
          deliveryController.foregroundDeliveries.delete(toolCallId);
        }
        throw mainAgentError(error);
      }
    },
    renderCall(args) {
      return textBlock(formatWorkflowPreview(args));
    },
    renderResult(result, { isPartial, expanded }, theme, context) {
      const details = result.details;
      const runDetails = isWorkflowToolResult(details) ? details : undefined;
      const state = context.state;
      if (runDetails?.run && isPartial && runDetails.run.state === "running" && !state.workflowSpinner) {
        state.workflowSpinner = setInterval(context.invalidate, 80);
        state.workflowSpinner.unref();
      } else if ((!isPartial || runDetails?.run?.state !== "running") && state.workflowSpinner) {
        clearInterval(state.workflowSpinner);
        delete state.workflowSpinner;
      }
      if (isPartial && runDetails?.run?.state === "running") delete state.workflowProgressFrozenAt;
      if (isWorkflowFailureDiagnostics(details)) {
        delete state.workflowProgress;
        delete state.workflowProgressComponent;
        const failureRun = object(details) && isPersistedRun(details.run) ? details.run : undefined;
        if (!failureRun) return textBlock(formatWorkflowFailureDiagnostics(details));
        state.workflowProgressFrozenAt ??= Date.now();
        const failure = workflowProgressBlock(failureRun, theme, undefined, undefined, undefined, formatWorkflowFailureDiagnostics(details), state.workflowProgressFrozenAt);
        failure.setExpanded(expanded);
        return failure;
      }
      if (runDetails?.run) {
        const incoming = runDetails.run;
        if (!isPartial || HARD_TERMINAL_RUN_STATES.has(incoming.state)) state.workflowProgressFrozenAt ??= Date.now();
        else if (incoming.state === "running") delete state.workflowProgressFrozenAt;
        let progress = state.workflowProgress;
        if (!isPartial || !progress || progress.runId !== incoming.id) {
          progress = undefined;
          delete state.workflowProgress;
          delete state.workflowProgressComponent;
          if (isPartial) {
            progress = { runId: incoming.id, inputRun: incoming, run: incoming, lastRefreshAt: 0, runtimeStartedAt: Date.now(), runtimeBaseMs: incoming.usage?.durationMs ?? 0 };
            state.workflowProgress = progress;
          }
        } else if (progress.inputRun !== incoming) {
          if (progress.run.state !== "running" && incoming.state === "running") {
            progress.runtimeBaseMs = incoming.usage?.durationMs ?? 0;
            progress.runtimeStartedAt = Date.now();
          }
          progress.inputRun = incoming;
          progress.run = incoming;
        }
        if (!state.workflowProgressComponent) {
          const requestRender = context.invalidate;
          const currentProgress = progress;
          state.workflowProgressComponent = workflowProgressBlock(currentProgress?.run ?? incoming, theme, currentProgress, async () => {
            const active = runs.get(incoming.id);
            const store = active?.store ?? new RunStore(incoming.cwd, incoming.sessionId, incoming.id, home);
            return withLiveActivities(await store.loadStatus());
          }, () => { if (state.workflowProgress === currentProgress) requestRender(); }, undefined, state.workflowProgressFrozenAt);
        }
        state.workflowProgressComponent.setExpanded(expanded);
        return state.workflowProgressComponent;
      }
      const content = result.content[0];
      return textBlock(isPartial ? "Workflow starting..." : runDetails?.preview ?? (content?.type === "text" ? content.text : "Workflow finished"));
    },
  };
  const definition = { ...workflowTool, ...workflowToolExposure(workflowTool.name, codemodeTools), [headlessWorkflowHost]: localHost };
  pi.registerTool(definition);
  /**
   * The workspace over this Pi session's agents in `scope` with the menus of `loop.providers`; their actions that need Pi's
   * dialogs run with them, and the workspace opens again (runAgentsWorkspace, one at a time across bundles).
   */
  const runAgents = async (ctx: ExtensionContext, scope: SessionAgentsScope, loop: Pick<AgentsWorkspaceLoop, "providers" | "initialKey" | "hasContent" | "onEmpty">): Promise<void> => {
    const editorCommand = (): string | undefined => SettingsManager.create(ctx.cwd, extensionAgentDir, { projectTrusted: projectTrusted(ctx) }).getExternalEditorCommand();
    // The subagents handle types its context as a command's (here and in openAgents) but reads only the session context's members.
    const agents = createSessionAgentsSource(ctx, { home, overlayRun: withLiveActivities, liveAgent: (runId, agentId) => liveAgents.get(runId, agentId)?.session, subagents: getSubagentManager, subagentPresenter: () => getSubagentsHandle()?.presenter(ctx as ExtensionCommandContext) }, scope);
    // The widget shows the same runs: it is quiet while the loop's flag is set (background-widget.ts), as under /subagents.
    await runAgentsWorkspace(ctx, {
      open: openWorkspace,
      options: { agents, openSource: (agent) => openSessionTranscript(agent.session), createView: createTranscriptView, editorCommand, changes: workspaceChanges, shutdown: workspaceShutdown.signal },
      actionUi: (onNotify) => createPiActionUi(ctx, { reportBlocked: reportWorkflowBlocked, onNotify }),
      ...loop,
    });
  };
  const navigatorDependencies: WorkflowNavigatorDependencies = { pi, home, clipboard, extensionAgentDir, runs, terminalRunStates, hardTerminalRunStates: HARD_TERMINAL_RUN_STATES, ensureSessionLease, coordinateRunMutation, answerCheckpoint, recovery, stopWorkflowRun, moveForegroundToBackground: deliveryController.moveForegroundToBackground, isForegroundAttached: deliveryController.isForegroundAttached, liveAgents, registry, projectTrusted, resumeHostContext, resumeSelectedWorkflow, reportBlocked: reportWorkflowBlocked, trajectoryProvider, openWorkflowsWorkspace: (ctx, loop) => runAgents(ctx, "workflows", loop) };
  registerWorkflowNavigator(navigatorDependencies);
  /** The /agents workspace over every agent of the session, selecting `initialKey` when given. */
  const openAgents = async (ctx: ExtensionContext, initialKey?: string): Promise<void> => {
    // As /workflow: the session's runs are listed and changed only by the Pi that holds this session's lease.
    try { await ensureSessionLease(ctx.cwd, ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(`Cannot open the agents workspace: ${errorText(error)}`, "warning"); return; }
    // The subagents extension publishes its actions when it is loaded; without it there is no Subagents group either.
    const subagents = getSubagentsHandle();
    // As /workflow: a run without agents (shell or checkpoint work only) is something to show.
    await runAgents(ctx, "all", { providers: [createWorkflowActionProvider(navigatorDependencies, ctx), ...(subagents ? [subagents.actions(ctx as ExtensionCommandContext)] : [])], ...(initialKey === undefined ? {} : { initialKey }), hasContent: (nodes) => nodes.length > 0, onEmpty: () => { ctx.ui.notify("No agents in this session.", "info"); } });
  };
  pi.registerCommand("agents", {
    description: "Open the agents of this Pi session with their transcripts",
    handler: async (args, ctx) => {
      if (args.trim()) { ctx.ui.notify("/agents takes no arguments. Use /agents to open the agents of this session.", "warning"); return; }
      if (ctx.mode !== "tui") { ctx.ui.notify("/agents needs the TUI.", "warning"); return; }
      await openAgents(ctx);
    },
  });
  /** Aborted by session_shutdown: the agents workspace this extension's command holds open closes (AgentsWorkspaceOptions.shutdown). */
  const workspaceShutdown = new AbortController();
  pi.on("session_shutdown", async (event) => {
    // First, so Pi's screen is back before the runs are interrupted: a signal's shutdown restores the terminal only after this.
    workspaceShutdown.abort(event);
    shuttingDown = true;
    try {
      await Promise.all([...runs.entries()].map(async ([runId, run]) => {
        const isTerminal = SHUTDOWN_TERMINAL_RUN_STATES.has(run.lifecycle.state);
        if (!isTerminal) {
          try { if (run.lifecycle.state !== "interrupted") await run.lifecycle.terminal("interrupted"); } catch (error) { if (!SHUTDOWN_TERMINAL_RUN_STATES.has(run.lifecycle.state)) throw error; }
          run.abortController.abort();
          run.execution?.cancel();
          await scheduler.cancelRun(runId);
        }
        await run.completion?.catch(() => undefined);
      }));
      await scheduler.flush();
      // A run that settled before shutdown may still be writing its terminal delivery to its files.
      await deliveryController.deliveriesSettled();
    } finally {
      await releaseSessionResources();
    }
  });
}

/**
 * In-memory per-agent state that must not be persisted: the live session handle, the prepared
 * session, the handoff, and the freshest activity sample. One map keyed by run then agent replaces
 * five parallel maps that previously had to stay consistent by hand; deleteRun() is the single
 * cleanup point when a run reaches a hard-terminal state.
 */
type LiveAgentState = { session?: WorkflowAgentSession; prepared?: Readonly<PreparedAgentSession>; handoff?: LiveSessionHandoff; activity?: AgentActivity; lastEventAt?: number };
class LiveAgentRegistry {
  readonly #byRun = new Map<string, Map<string, LiveAgentState>>();
  readonly #tools = new Map<string, Set<{ name: string; startedAt: number }>>();
  get(runId: string, agentId: string): Readonly<LiveAgentState> | undefined { return this.#byRun.get(runId)?.get(agentId); }
  setSession(runId: string, agentId: string, session?: WorkflowAgentSession): void {
    if (session) this.#state(runId, agentId).session = session;
    else this.#clear(runId, agentId, (state) => { delete state.session; });
  }
  setHandoff(runId: string, agentId: string, attempt: AgentAttempt): void {
    if (attempt.liveSession && attempt.prepared && attempt.handoff) { const state = this.#state(runId, agentId); state.prepared = attempt.prepared; state.handoff = attempt.handoff; }
    else this.#clear(runId, agentId, (state) => { delete state.prepared; delete state.handoff; });
  }
  setActivity(runId: string, agentId: string, activity?: AgentActivity): void {
    if (activity) this.#state(runId, agentId).activity = { ...activity, text: sanitizeDisplayText(activity.text) };
    else this.#clear(runId, agentId, (state) => { delete state.activity; });
  }
  setEventTime(runId: string, agentId: string, timestamp?: number): void {
    if (timestamp !== undefined) this.#state(runId, agentId).lastEventAt = timestamp;
  }
  /** Marks a script tool call in flight until the returned callback runs. */
  toolStarted(runId: string, name: string): () => void {
    const call = { name, startedAt: Date.now() };
    const calls = this.#tools.get(runId) ?? new Set<{ name: string; startedAt: number }>();
    this.#tools.set(runId, calls.add(call));
    return () => { calls.delete(call); if (!calls.size && this.#tools.get(runId) === calls) this.#tools.delete(runId); };
  }
  deleteRun(runId: string): void { this.#byRun.delete(runId); this.#tools.delete(runId); }
  /** Overlays live activity, freshness, and script tool calls onto a persisted run; returns the input when nothing is live. */
  overlay(run: PersistedRun): PersistedRun {
    const tools = this.#tools.get(run.id);
    const withTools = tools?.size ? { ...run, activeTools: [...tools].map((call) => ({ ...call })) } : run;
    const agents = this.#byRun.get(run.id);
    if (!agents?.size) return withTools;
    const next = run.agents.map((agent) => {
      const live = agents.get(agent.id);
      if (!live || (live.activity === undefined && live.lastEventAt === undefined)) return agent;
      return { ...agent, ...(live.activity === undefined ? {} : { activity: live.activity }), ...(live.lastEventAt === undefined ? {} : { lastEventAt: live.lastEventAt }) };
    });
    return next.some((agent, index) => agent !== run.agents[index]) ? { ...withTools, agents: next } : withTools;
  }
  #state(runId: string, agentId: string): LiveAgentState {
    const agents = this.#byRun.get(runId) ?? new Map<string, LiveAgentState>();
    this.#byRun.set(runId, agents);
    const state = agents.get(agentId) ?? {};
    agents.set(agentId, state);
    return state;
  }
  #clear(runId: string, agentId: string, remove: (state: LiveAgentState) => void): void {
    const agents = this.#byRun.get(runId);
    const state = agents?.get(agentId);
    if (!agents || !state) return;
    remove(state);
    if (Object.keys(state).length === 0) agents.delete(agentId);
    if (agents.size === 0) this.#byRun.delete(runId);
  }
}

/**
 * Copies the transcript a handle turn continues from into the run directory.
 *
 * The agent appends to the copy, so the previous turn's file stays a frozen
 * snapshot: a crash mid-send can never corrupt the input a recovery re-run
 * reads, and recovery needs no special casing.
 *
 * Only journaled turns qualify as a source, so a turn that never completed is walked
 * past; when no previous turn ever completed the send starts fresh, and a turn that
 * completed without a usable session file fails the send instead of silently
 * continuing from an older transcript.
 */
async function handleTurnInput(store: RunStore, handle: string, turn: number): Promise<string | undefined> {
  if (turn <= 1) return undefined;
  const files = await store.agentSessionFiles();
  let source: string | undefined;
  let completed = false;
  for (let previous = turn - 1; previous >= 1; previous -= 1) {
    const path = agentHandleTurnPath(handle, previous);
    if (!files.has(path)) continue;
    completed = true;
    source = files.get(path);
    break;
  }
  if (!completed) return undefined;
  if (source === undefined) fail("AGENT_FAILED", `Agent handle ${handle} cannot continue from its previous turn: the completed turn recorded no session file`);
  const target = join(store.directory, "handles", encodeURIComponent(handle), `turn-${String(turn)}-input.jsonl`);
  try {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
  } catch (error) { fail("AGENT_FAILED", `Agent handle ${handle} cannot continue from its previous turn: ${errorText(error)}`); }
  return target;
}



function modelSpec(value: string, fallback: ModelSpec): ModelSpec {
  try {
    const parsed = parseModelReference(value);
    return { ...parsed, ...(parsed.thinking || !fallback.thinking ? {} : { thinking: fallback.thinking }) };
  } catch {
    return fallback;
  }
}



