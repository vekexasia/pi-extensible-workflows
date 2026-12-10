import { dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "typebox/value";
import type { AgentAttemptAction, JsonSchema, JsonValue, RegisteredAgentSetupHook, RegisteredAgentPreparationHook, WorkflowCatalog, WorkflowCatalogContext, WorkflowCatalogError, WorkflowCatalogFunction, WorkflowCatalogIndex, WorkflowCatalogModelAlias, WorkflowExtension, WorkflowExtensionSettings, WorkflowExtensionSettingsValidatorContext, WorkflowFunction, WorkflowFunctionContext, WorkflowFunctionSource, WorkflowJournal, WorkflowModelAlias, WorkflowModelAliasResolverContext } from "./types.js";
import type { SubagentRunRequest, SubagentStatus } from "../subagents/src/contracts.js";
import { byPriorityThenName, deepFreeze, errorCode, errorText, fail, jsonValue, MODEL_ALIAS_NAME, object, validWorkflowExtensionNamespace } from "./utils.js";
import { loadSettings, resolveWorkflowSettings } from "./settings.js";
import { validateSchema } from "./utils.js";

const RESERVED_GLOBALS = new Set(["agent", "shell", "tools", "prompt", "checkpoint", "parallel", "pipeline", "phase", "withWorktree", "log", "args", "Promise", "JSON", "Math", "Date", "eval", "Function", "WebAssembly", "process", "require", "module", "exports", "console", "fetch", "XMLHttpRequest", "WebSocket", "performance", "crypto", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "Intl", "SharedArrayBuffer", "Atomics", "globalThis", "global", "undefined", "NaN", "Infinity", "extensions", "workflow_catalog", "evidence"]);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export type SubagentStatusObserver = (status: Readonly<SubagentStatus>, request: Readonly<SubagentRunRequest>) => void;

/**
 * Provenance is established by the registry from the code that is actually registering, never from the
 * caller-supplied `source` string (which any factory can set to another extension's path). An explicit
 * attributed-load context (see the well-known global hook below, for loaders that bracket each factory)
 * wins; otherwise attribution is read from the call stack: the frame Pi's loader invoked to run the
 * factory, or failing that (async or import-time registration) the first non-registry caller frame.
 */
const REGISTRY_MODULE_FILE = fileURLToPath(import.meta.url);
const REGISTRY_MODULE_DIR = dirname(REGISTRY_MODULE_FILE);
function stackFrameFile(location: string): string | undefined {
  const bare = location.replace(/:\d+:\d+$/, "");
  if (!bare || bare.startsWith("<") || bare.startsWith("node:")) return undefined;
  try { return bare.startsWith("file:") ? fileURLToPath(bare) : bare; } catch { return undefined; }
}
function isRegistryInternalFile(file: string): boolean {
  return file === REGISTRY_MODULE_FILE || file.startsWith(`${REGISTRY_MODULE_DIR}${sep}`) || file.includes("/node_modules/jiti/") || file.includes("/@earendil-works/pi-coding-agent/");
}
function attributedRegistrationSource(): string | undefined {
  const stack = new Error().stack;
  if (stack === undefined) return undefined;
  const frames: { name: string; file?: string | undefined }[] = [];
  for (const line of stack.split("\n").slice(1)) {
    const trimmed = line.trim().replace(/^at\s+/, "");
    const match = trimmed.match(/^(?:async\s+)?(.*?)(?:\s+\((.*)\))?$/);
    const location = match?.[2];
    frames.push({ name: match?.[1] ?? "", file: location === undefined || trimmed.includes("eval at") ? undefined : stackFrameFile(location) });
  }
  const loaderIndex = frames.findIndex((frame) => frame.name === "initializeExtension" || frame.file?.includes("/extensions/loader.") === true);
  if (loaderIndex > 0 && frames[loaderIndex - 1]?.file !== undefined) return frames[loaderIndex - 1]?.file;
  return frames.find((frame) => frame.file !== undefined && !isRegistryInternalFile(frame.file))?.file;
}

function catalogSchema(schema: unknown, at: string): JsonSchema {
  validateSchema(schema, at);
  return structuredClone(schema);
}
export class WorkflowRegistry {
  readonly #extensions = new Set<Readonly<WorkflowExtension>>();
  readonly #functionSources = new Map<string, WorkflowFunctionSource>();
  readonly #globals = new Map<string, string>();
  readonly #preparationHooks = new Map<string, RegisteredAgentPreparationHook>();
  readonly #hooks = new Map<string, RegisteredAgentSetupHook>();
  readonly #agentAttemptActions = new Map<string, AgentAttemptAction>();
  readonly #modelAliases = new Map<string, { name: string; version: string; headline: string; resolve: WorkflowModelAlias["resolve"] }>();
  readonly #settingsValidators = new Set<{ headline: string; validate: NonNullable<WorkflowExtension["validateSettings"]> }>();
  readonly #provenance = new Map<Readonly<WorkflowExtension>, string>();
  readonly #loadingStack: string[] = [];
  #frozen = false;
  #subagentStatusObserver: SubagentStatusObserver | undefined;

  get frozen(): boolean { return this.#frozen; }
  freeze(): void { this.#frozen = true; }
  setSubagentStatusObserver(observer: SubagentStatusObserver | undefined): void { this.#subagentStatusObserver = observer; }
  /** Bracket one extension factory run with the loader-established identity its registrations are proven from. */
  beginAttributedLoad(identity: string): void { this.#loadingStack.push(identity); }
  endAttributedLoad(): void { this.#loadingStack.pop(); }
  observeSubagentStatus(status: Readonly<SubagentStatus>, request: Readonly<SubagentRunRequest>): void { this.#subagentStatusObserver?.(status, request); }

  register(extension: WorkflowExtension): void {
    if (this.#frozen) fail("REGISTRY_FROZEN", "Workflow extension registration is closed after session_start");
    if (object(extension) && Object.prototype.hasOwnProperty.call(extension, "workflows")) fail("INVALID_METADATA", "Separate registered workflow definitions were removed; register a function with input and output schemas instead");
    if (!object(extension) || Object.keys(extension).some((key) => !["version", "headline", "description", "source", "dependencies", "validateSettings", "functions", "modelAliases", "agentPreparationHooks", "agentSetupHooks", "agentAttemptActions"].includes(key)) || typeof extension.version !== "string" || !SEMVER.test(extension.version) || typeof extension.headline !== "string" || !extension.headline.trim()) fail("INVALID_METADATA", "Workflow extensions require a semantic version and non-empty headline");
    const functions = extension.functions ?? {};
    const modelAliases = extension.modelAliases ?? {};
    const agentPreparationHooks = extension.agentPreparationHooks ?? {};
    const agentSetupHooks = extension.agentSetupHooks ?? {};
    const agentAttemptActions = extension.agentAttemptActions ?? {};
    const source = extension.source;
    const dependencyValues = extension.dependencies;
    const dependencies: readonly string[] = dependencyValues ?? [];
    const validateSettings = extension.validateSettings;
    if (validateSettings !== undefined && typeof validateSettings !== "function") fail("INVALID_METADATA", "Workflow extension validateSettings must be a function");
    if (source !== undefined && (typeof source !== "string" || !source.trim())) fail("INVALID_METADATA", "Workflow extension source must be a non-empty module URL");
    if (dependencyValues !== undefined && (!Array.isArray(dependencyValues) || dependencyValues.some((dependency) => typeof dependency !== "string" || dependency.trim() !== dependency || !PACKAGE_NAME.test(dependency)) || new Set(dependencyValues).size !== dependencyValues.length)) fail("INVALID_METADATA", "Workflow extension dependencies must be unique, non-empty package names");
    if (!object(functions) || !object(modelAliases) || !object(agentPreparationHooks) || !object(agentSetupHooks) || !object(agentAttemptActions) || (Object.keys(functions).length === 0 && Object.keys(modelAliases).length === 0 && Object.keys(agentPreparationHooks).length === 0 && Object.keys(agentSetupHooks).length === 0 && Object.keys(agentAttemptActions).length === 0 && validateSettings === undefined)) fail("INVALID_METADATA", "Workflow extensions require functions, model aliases, agent preparation hooks, agent setup hooks, agent attempt actions, or a settings validator");
    const names = Object.keys(functions);
    if (new Set(names).size !== names.length) fail("GLOBAL_COLLISION", "Global name collision inside extension");
    for (const name of names) {
      if (!IDENTIFIER.test(name) || name.startsWith("__pi_extensible_workflows_")) fail("INVALID_METADATA", `Invalid global name: ${name}`);
      if (RESERVED_GLOBALS.has(name)) fail("GLOBAL_COLLISION", `Global name is reserved: ${name}`);
      if (this.#globals.has(name)) fail("GLOBAL_COLLISION", `Global name is already registered: ${name}`);
    }
    for (const [name, fn] of Object.entries(functions)) {
      if (!object(fn) || Object.keys(fn).some((key) => !["description", "input", "output", "run"].includes(key)) || typeof fn.description !== "string" || !fn.description.trim() || typeof fn.run !== "function") fail("INVALID_METADATA", `Invalid workflow function: ${name}`);
      validateSchema(fn.input, `${name} input`);
      validateSchema(fn.output, `${name} output`);
      if (fn.input.type !== "object") fail("INVALID_SCHEMA", `${name} input must describe one object`);
    }
    for (const [name, alias] of Object.entries(modelAliases)) {
      if (!MODEL_ALIAS_NAME.test(name)) fail("INVALID_METADATA", `Invalid model alias name: ${name}`);
      if (!object(alias) || Object.keys(alias).some((key) => key !== "resolve") || typeof alias.resolve !== "function") fail("INVALID_METADATA", `Invalid model alias resolver: ${name}`);
      if (this.#modelAliases.has(name)) fail("DUPLICATE_NAME", `Model alias already registered: ${name}`);
    }
    for (const [name, hook] of Object.entries(agentPreparationHooks)) {
      if (!IDENTIFIER.test(name) || !object(hook) || Object.keys(hook).some((key) => !["priority", "optionsSchema", "prepare"].includes(key)) || typeof hook.prepare !== "function" || hook.priority !== undefined && (typeof hook.priority !== "number" || !Number.isFinite(hook.priority))) fail("INVALID_METADATA", `Invalid agent preparation hook: ${name}`);
      if (this.#preparationHooks.has(name)) fail("DUPLICATE_NAME", `Agent preparation hook already registered: ${name}`);
      if (hook.optionsSchema !== undefined) validateSchema(hook.optionsSchema, `${name} options schema`);
    }
    for (const [name, hook] of Object.entries(agentSetupHooks)) {
      if (!IDENTIFIER.test(name) || !object(hook) || Object.keys(hook).some((key) => !["priority", "setup"].includes(key)) || typeof hook.setup !== "function" || hook.priority !== undefined && (typeof hook.priority !== "number" || !Number.isFinite(hook.priority))) fail("INVALID_METADATA", `Invalid agent setup hook: ${name}`);
      if (this.#hooks.has(name)) fail("DUPLICATE_NAME", `Agent setup hook already registered: ${name}`);
    }
    for (const [name, action] of Object.entries(agentAttemptActions)) {
      if (!IDENTIFIER.test(name) || !object(action) || Object.keys(action).some((key) => !["label", "visible", "run", "visibleStandalone", "runStandalone"].includes(key)) || typeof action.label !== "string" || !action.label.trim() || typeof action.visible !== "function" || typeof action.run !== "function" || action.visibleStandalone !== undefined && typeof action.visibleStandalone !== "function" || action.runStandalone !== undefined && typeof action.runStandalone !== "function") fail("INVALID_METADATA", `Invalid agent attempt action: ${name}`);
      if ((action.visibleStandalone !== undefined) !== (action.runStandalone !== undefined)) fail("INVALID_METADATA", `Standalone agent attempt actions require visibleStandalone and runStandalone: ${name}`);
      if (this.#agentAttemptActions.has(name)) fail("DUPLICATE_NAME", `Agent attempt action already registered: ${name}`);
    }
    const stored = deepFreeze({ ...extension, functions, modelAliases, agentPreparationHooks, agentSetupHooks, agentAttemptActions });
    // Loader/registry-established provenance for trust decisions; the declared `source` above stays only as
    // catalog/export metadata (functionSources), never as proof of which extension registered this.
    const provenSource = this.#loadingStack.length ? this.#loadingStack[this.#loadingStack.length - 1] : attributedRegistrationSource();
    if (provenSource !== undefined) this.#provenance.set(stored, provenSource);
    if (source !== undefined) for (const name of names) this.#functionSources.set(name, Object.freeze({ module: source, export: "default", dependencies: Object.freeze([...dependencies]) }));
    this.#extensions.add(stored);
    for (const name of names) this.#globals.set(name, name);
    for (const [name, alias] of Object.entries(modelAliases)) this.#modelAliases.set(name, { name, version: extension.version, headline: extension.headline, resolve: alias.resolve });
    for (const [name, hook] of Object.entries(agentPreparationHooks)) this.#preparationHooks.set(name, { name, priority: hook.priority ?? 10, prepare: hook.prepare, ...(hook.optionsSchema === undefined ? {} : { optionsSchema: structuredClone(hook.optionsSchema) }), ...(provenSource === undefined ? {} : { source: provenSource }) });
    for (const [name, hook] of Object.entries(agentSetupHooks)) this.#hooks.set(name, { name, priority: hook.priority ?? 10, setup: hook.setup });
    for (const [name, action] of Object.entries(agentAttemptActions)) this.#agentAttemptActions.set(name, action);
    if (validateSettings !== undefined) this.#settingsValidators.add({ headline: extension.headline, validate: validateSettings });
  }

  /** Every registration's headline, declared `source` (untrusted metadata) and loader-established `provenSource`, for hosts that must prove which extension made it. */
  registrations(): ReadonlyArray<Readonly<{ headline: string; source?: string; provenSource?: string }>> {
    return [...this.#extensions].map((extension) => { const provenSource = this.#provenance.get(extension); return Object.freeze({ headline: extension.headline, ...(extension.source === undefined ? {} : { source: extension.source }), ...(provenSource === undefined ? {} : { provenSource }) }); });
  }

  function(name: string): WorkflowFunction {
    if (!IDENTIFIER.test(name)) fail("MISSING_WORKFLOW", `Registered functions require an unqualified name: ${name}`);
    const fn = [...this.#extensions].find((extension) => extension.functions?.[name])?.functions?.[name];
    if (!fn) fail("MISSING_WORKFLOW", `Registered function is unavailable: ${name}; the separate registered-workflow format was removed`);
    return fn;
  }

  functions(): Readonly<Record<string, WorkflowFunction>> {
    return Object.freeze(Object.fromEntries([...this.#extensions].flatMap((extension) => Object.entries(extension.functions ?? {}))));
  }
  functionSources(): Readonly<Record<string, WorkflowFunctionSource>> {
    return Object.freeze(Object.fromEntries(this.#functionSources));
  }

  catalog(context?: WorkflowCatalogContext): WorkflowCatalog {
    const functions: WorkflowCatalogFunction[] = [];
    for (const extension of this.#extensions) {
      for (const [name, fn] of Object.entries(extension.functions ?? {})) functions.push({ name, version: extension.version, headline: extension.headline, description: fn.description, input: catalogSchema(fn.input, `${name} input`), output: catalogSchema(fn.output, `${name} output`) });
    }
    let aliases: Readonly<Record<string, string>> | undefined;
    let settings: WorkflowCatalog["settings"];
    let source = "global settings";
    try {
      const resolved = context ? resolveWorkflowSettings(context.cwd, context.projectTrusted, context.globalSettingsPath) : undefined;
      aliases = resolved?.effective.modelAliases ?? (context ? loadSettings().modelAliases : resolveWorkflowSettings(process.cwd(), false).effective.modelAliases);
      if (resolved) { source = resolved.projectTrusted && [resolved.sources.modelAliases, resolved.sources.skills, resolved.sources.extensions, resolved.sources.tools].some((path) => path === resolved.projectSettingsPath) ? "trusted project settings" : "global settings"; settings = { concurrency: resolved.effective.concurrency, backgroundWidget: resolved.effective.backgroundWidget ?? true, modelAliases: resolved.effective.modelAliases ?? {}, skills: resolved.effective.skills ?? [], extensions: Array.isArray(resolved.effective.extensions) ? resolved.effective.extensions : [], tools: resolved.effective.tools ?? [], ...(resolved.effective.extensionSettings === undefined ? {} : { extensionSettings: resolved.effective.extensionSettings }), globalSettingsPath: resolved.globalSettingsPath, projectSettingsPath: resolved.projectSettingsPath, projectTrusted: resolved.projectTrusted, sources: resolved.sources }; }
    } catch { aliases = undefined; }
    const staticEntries: WorkflowCatalogModelAlias[] = Object.keys(aliases ?? {}).map((name) => ({ name, kind: "static", provenance: source }));
    const dynamicEntries: WorkflowCatalogModelAlias[] = [...this.#modelAliases.values()].map(({ name, version, headline }) => ({ name, kind: "dynamic", provenance: `extension: ${headline}`, version, headline }));
    const modelAliasEntries = [...staticEntries, ...dynamicEntries].sort((left, right) => left.name.localeCompare(right.name) || left.kind.localeCompare(right.kind) || left.provenance.localeCompare(right.provenance));
    const sort = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name);
    const catalog: WorkflowCatalog = { functions: functions.sort(sort), ...(modelAliasEntries.length ? { modelAliasEntries } : {}) };
    if (aliases && Object.keys(aliases).length) Object.defineProperty(catalog, "modelAliases", { value: Object.freeze(structuredClone(aliases)), enumerable: false });
    if (settings) { const publicSettings = { ...settings, modelAliases: Object.keys(aliases ?? {}).length ? {} : settings.modelAliases }; Object.defineProperty(catalog, "settings", { value: deepFreeze(publicSettings), enumerable: true }); }
    return deepFreeze(catalog);
  }
  catalogIndex(context?: WorkflowCatalogContext): WorkflowCatalogIndex {
    const catalog = this.catalog(context);
    let modelAliasEntries: WorkflowCatalogModelAlias[] | undefined;
    if (catalog.modelAliasEntries !== undefined) {
      const winningEntries = new Map<string, WorkflowCatalogModelAlias>();
      for (const entry of catalog.modelAliasEntries) {
        if (!winningEntries.has(entry.name) || entry.kind === "static") winningEntries.set(entry.name, entry);
      }
      modelAliasEntries = [...winningEntries.values()];
    }
    const index: WorkflowCatalogIndex = {
      functions: catalog.functions.map(({ name, description, input }) => ({ name, description, input: structuredClone(input) })),
      ...(modelAliasEntries ? { modelAliasEntries: structuredClone(modelAliasEntries) } : {}),
    };
    if (catalog.modelAliases) Object.defineProperty(index, "modelAliases", { value: Object.freeze(structuredClone(catalog.modelAliases)), enumerable: false });
    if (catalog.settings) Object.defineProperty(index, "settings", { value: deepFreeze(structuredClone(catalog.settings)), enumerable: true });
    return deepFreeze(index);
  }
  catalogDetail(name: string, context?: WorkflowCatalogContext): WorkflowCatalogFunction | WorkflowCatalogModelAlias | WorkflowCatalogError {
    const catalog = this.catalog(context);
    const entry = catalog.functions.find((candidate) => candidate.name === name);
    if (entry) return entry;
    const alias = catalog.modelAliasEntries?.find((candidate) => candidate.name === name && candidate.kind === "static")
      ?? catalog.modelAliasEntries?.find((candidate) => candidate.name === name);
    if (alias) return alias;
    return deepFreeze({ error: { code: "NOT_FOUND", name, message: `No registered workflow function is available: ${name}` } });
  }

  globals(): Readonly<Record<string, { name: string }>> {
    return Object.freeze(Object.fromEntries([...this.#extensions].flatMap((extension) => Object.keys(extension.functions ?? {}).map((name) => [name, { name }]))));
  }
  validateExtensionSettings(settings: Readonly<WorkflowExtensionSettings> | undefined, context: WorkflowExtensionSettingsValidatorContext): void {
    const effectiveSettings = settings ?? Object.freeze({});
    if (!jsonValue(effectiveSettings) || !object(effectiveSettings)) fail("INVALID_SETTINGS", "Workflow extension settings must be a JSON object");
    const unsafeNamespace = Object.keys(effectiveSettings).find((namespace) => !validWorkflowExtensionNamespace(namespace));
    if (unsafeNamespace !== undefined) fail("INVALID_SETTINGS", `Workflow extension settings contains an invalid namespace: ${unsafeNamespace}`);
    const frozenSettings = deepFreeze(structuredClone(effectiveSettings));
    for (const { headline, validate } of this.#settingsValidators) {
      try { validate(frozenSettings, Object.freeze({ ...context })); }
      catch (error) {
        const location = context.source;
        fail("INVALID_SETTINGS", `Invalid extension settings (${headline}; ${location}): ${errorText(error)}`);
      }
    }
  }
  async invokeFunction(name: string, input: unknown, context: Readonly<WorkflowFunctionContext>, path: string, journal: WorkflowJournal): Promise<JsonValue> {
    const fn = this.function(name);
    if (!object(input) || !jsonValue(input) || !Value.Check(fn.input, input)) fail("RESULT_INVALID", `Invalid input for ${name}`);
    const replayed = journal.get(path);
    if (replayed !== undefined) {
      if (!jsonValue(replayed) || !Value.Check(fn.output, replayed)) fail("RESULT_INVALID", `Invalid replay for ${name}`);
      return structuredClone(replayed);
    }
    const result: unknown = await fn.run(deepFreeze(structuredClone(input)), Object.freeze({ run: context.run, settings: deepFreeze(structuredClone(context.settings)), invoke: context.invoke, agent: context.agent, shell: context.shell, tools: context.tools, prompt: context.prompt, parallel: context.parallel, pipeline: context.pipeline, withWorktree: context.withWorktree, checkpoint: context.checkpoint, phase: context.phase, log: context.log, ...(context.evidence ? { evidence: context.evidence } : {}) }));
    if (!jsonValue(result) || !Value.Check(fn.output, result)) fail("RESULT_INVALID", `Invalid output from ${name}`);
    const stored = structuredClone(result);
    journal.put(path, stored);
    return structuredClone(stored);
  }

  agentPreparationHooks(): readonly RegisteredAgentPreparationHook[] { return [...this.#preparationHooks.values()].sort(byPriorityThenName); }
  agentSetupHooks(): readonly RegisteredAgentSetupHook[] {
    return [...this.#hooks.values()].sort(byPriorityThenName);
  }
  agentAttemptActions(): Readonly<Record<string, AgentAttemptAction>> { return Object.freeze(Object.fromEntries(this.#agentAttemptActions.entries())); }
  modelAliases(): readonly { name: string; version: string; headline: string; resolve: WorkflowModelAlias["resolve"] }[] { return [...this.#modelAliases.values()].sort((left, right) => left.name.localeCompare(right.name)); }
  async resolveModelAliases(context: Readonly<WorkflowModelAliasResolverContext>, shadowed: ReadonlySet<string> = new Set()): Promise<Readonly<Record<string, string>>> {
    const resolved: Record<string, string> = {};
    const isAborted = (): boolean => context.signal.aborted;
    for (const alias of this.modelAliases()) {
      if (shadowed.has(alias.name)) continue;
      if (isAborted()) fail("CANCELLED", `Model alias resolver cancelled: ${alias.name} (${alias.headline})`);
      let target: unknown;
      try { target = await alias.resolve(Object.freeze({ cwd: context.cwd, projectTrusted: context.projectTrusted, rootModel: Object.freeze({ ...context.rootModel }), knownModels: new Set(context.knownModels), availableModels: new Set(context.availableModels), signal: context.signal })); }
      catch (error) {
        if (isAborted() || error instanceof Error && error.name === "AbortError" || errorCode(error) === "CANCELLED") fail("CANCELLED", `Model alias resolver cancelled: ${alias.name} (${alias.headline})`);
        fail("CONFIG_ERROR", `Model alias resolver failed for ${alias.name} (${alias.headline}): ${errorText(error)}`);
      }
      if (isAborted()) fail("CANCELLED", `Model alias resolver cancelled: ${alias.name} (${alias.headline})`);
      if (typeof target !== "string" || !target.trim()) fail("CONFIG_ERROR", `Model alias resolver returned an invalid target for ${alias.name} (${alias.headline})`);
      resolved[alias.name] = target.trim();
    }
    return Object.freeze(resolved);
  }
}
export type WorkflowRegistryApi = Pick<WorkflowRegistry, "frozen" | "freeze" | "register" | "function" | "functions" | "functionSources" | "catalog" | "catalogIndex" | "catalogDetail" | "globals" | "invokeFunction" | "validateExtensionSettings" | "modelAliases" | "resolveModelAliases" | "agentPreparationHooks" | "agentSetupHooks" | "agentAttemptActions" | "setSubagentStatusObserver" | "observeSubagentStatus" | "registrations" | "beginAttributedLoad" | "endAttributedLoad">;
interface WorkflowRegistryHost { api: WorkflowRegistryApi; activeHosts: number }
const WORKFLOW_REGISTRY_KEY = Symbol.for("pi-extensible-workflows.workflow-registry");
const globalRegistry = globalThis as typeof globalThis & Record<symbol, WorkflowRegistryHost | undefined>;
function createWorkflowRegistryApi(registry: WorkflowRegistry): WorkflowRegistryApi {
  return {
    get frozen() { return registry.frozen; },
    freeze: () => { registry.freeze(); },
    setSubagentStatusObserver: (observer) => { registry.setSubagentStatusObserver(observer); },
    observeSubagentStatus: (status, request) => { registry.observeSubagentStatus(status, request); },
    register: (extension) => { registry.register(extension); },
    function: (name) => registry.function(name),
    functions: () => registry.functions(),
    functionSources: () => registry.functionSources(),
    catalog: (context) => registry.catalog(context),
    catalogIndex: (context) => registry.catalogIndex(context),
    catalogDetail: (name, context) => registry.catalogDetail(name, context),
    globals: () => registry.globals(),
    invokeFunction: (...args) => registry.invokeFunction(...args),
    validateExtensionSettings: (...args) => { registry.validateExtensionSettings(...args); },
    modelAliases: () => registry.modelAliases(),
    resolveModelAliases: (...args) => registry.resolveModelAliases(...args),
    agentPreparationHooks: () => registry.agentPreparationHooks(),
    agentSetupHooks: () => registry.agentSetupHooks(),
    agentAttemptActions: () => registry.agentAttemptActions(),
    registrations: () => registry.registrations(),
    beginAttributedLoad: (identity) => { registry.beginAttributedLoad(identity); },
    endAttributedLoad: () => { registry.endAttributedLoad(); },
  };
}
function workflowRegistryHost(): WorkflowRegistryHost {
  return globalRegistry[WORKFLOW_REGISTRY_KEY] ??= { api: createWorkflowRegistryApi(new WorkflowRegistry()), activeHosts: 0 };
}
export function resetWorkflowRegistry(): void {
  workflowRegistryHost().api = createWorkflowRegistryApi(new WorkflowRegistry());
}
export function resetWorkflowRegistryIfIdle(): void {
  if (workflowRegistryHost().activeHosts === 0) resetWorkflowRegistry();
}
export function beginWorkflowExtensionLoading(): void {
  const host = workflowRegistryHost();
  if (host.api.frozen && host.activeHosts === 0) resetWorkflowRegistry();
}
export function retainWorkflowRegistry(): () => void {
  const host = workflowRegistryHost();
  host.activeHosts += 1;
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    host.activeHosts -= 1;
    if (host.activeHosts === 0) resetWorkflowRegistry();
  };
}
export function loadingRegistry(): WorkflowRegistryApi { return workflowRegistryHost().api; }
/** Well-known hook a Pi-style loader can call around each factory (`begin(resolvedPath)` / `end()`); registrations made inside carry that loader-established identity as provenSource. */
export interface ExtensionAttributionHook { begin(identity: string): void; end(): void }
const ATTRIBUTION_HOOK_KEY = Symbol.for("pi-extensible-workflows.attribution");
const attributionGlobal = globalThis as typeof globalThis & Record<symbol, ExtensionAttributionHook | undefined>;
attributionGlobal[ATTRIBUTION_HOOK_KEY] ??= {
  begin(identity: string): void { const api = loadingRegistry() as Partial<Pick<WorkflowRegistryApi, "beginAttributedLoad">>; if (typeof api.beginAttributedLoad === "function") api.beginAttributedLoad(identity); },
  end(): void { const api = loadingRegistry() as Partial<Pick<WorkflowRegistryApi, "endAttributedLoad">>; if (typeof api.endAttributedLoad === "function") api.endAttributedLoad(); },
};
beginWorkflowExtensionLoading();
export function registerWorkflowExtension(extension: WorkflowExtension): void {
  loadingRegistry().register(extension);
}
export function workflowCatalog(context?: WorkflowCatalogContext): WorkflowCatalog { return loadingRegistry().catalog(context); }
export function workflowCatalogIndex(context?: WorkflowCatalogContext): WorkflowCatalogIndex { return loadingRegistry().catalogIndex(context); }
export function workflowCatalogDetail(name: string, context?: WorkflowCatalogContext): WorkflowCatalogFunction | WorkflowCatalogModelAlias | WorkflowCatalogError { return loadingRegistry().catalogDetail(name, context); }
export function registeredWorkflowFunctions(): Readonly<Record<string, WorkflowFunction>> { return loadingRegistry().functions(); }
export function registeredWorkflowFunctionSources(): Readonly<Record<string, WorkflowFunctionSource>> {
  const sources = loadingRegistry().functionSources;
  return typeof sources === "function" ? sources() : {};
}
export type { WorkflowCatalog, WorkflowCatalogContext, WorkflowCatalogError, WorkflowCatalogFunction, WorkflowCatalogIndex, WorkflowCatalogIndexFunction, WorkflowCatalogModelAlias, WorkflowCatalogSettings } from "./types.js";
