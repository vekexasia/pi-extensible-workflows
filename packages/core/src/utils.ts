import { createHash } from "node:crypto";
import { ERROR_CODES, LAUNCH_SNAPSHOT_IDENTITY_VERSION, WorkflowError, type JsonSchema, type JsonValue, type ModelSpec, type WorkflowErrorCode, type WorkflowExtensionSettings } from "./types.js";
import { Minimatch } from "minimatch";
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import { THINKING_LEVELS, type ThinkingLevel } from "./types.js";
export class SerialLane {
  #tail: Promise<void> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task);
    this.#tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

export function object(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
const ESCAPE_CHARACTER = String.fromCharCode(27);
const BELL_CHARACTER = String.fromCharCode(7);
const ANSI_ESCAPE_SEQUENCE = new RegExp(`${ESCAPE_CHARACTER}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BELL_CHARACTER}]*(?:${BELL_CHARACTER}|${ESCAPE_CHARACTER}\\\\))`, "g");
const TERMINAL_CONTROL_CHARACTER = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}-${String.fromCharCode(159)}]`, "g");
export function sanitizeDisplayText(value: string): string { return value.replace(ANSI_ESCAPE_SEQUENCE, "").replace(TERMINAL_CONTROL_CHARACTER, " "); }
export { object as isObject };
function isStringKey(key: PropertyKey): key is string { return typeof key === "string"; }
function stringKeyValue(value: object, key: string): unknown { return object(value) ? value[key] : undefined; }
function sortedJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key] as JsonValue)]));
}
/** A short digest of a JSON value that ignores object key order. */
export function jsonDigest(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(sortedJson(value))).digest("hex").slice(0, 16);
}
export function jsonValue(value: unknown, seen = new Set<object>()): value is JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const ownKeys = Reflect.ownKeys(value);
  const keys = ownKeys.filter(isStringKey);
  if (keys.length !== ownKeys.length) return false;
  seen.add(value);
  const valid = (Array.isArray(value) ? Array.from(value) : keys.map((key) => stringKeyValue(value, key))).every((item) => jsonValue(item, seen));
  seen.delete(value);
  return valid;
}
export function jsonObject(value: unknown): value is Record<string, JsonValue> { return jsonValue(value) && object(value); }
export function mergeWorkflowExtensionSettings(...layers: readonly (Readonly<WorkflowExtensionSettings> | undefined)[]): Readonly<WorkflowExtensionSettings> | undefined {
  const merged: Record<string, JsonValue> = {};
  let present = false;
  for (const layer of layers) {
    if (layer === undefined) continue;
    present = true;
    for (const [namespace, value] of Object.entries(layer)) Object.defineProperty(merged, namespace, { value: structuredClone(value), enumerable: true, configurable: true, writable: true });
  }
  return present ? deepFreeze(merged as WorkflowExtensionSettings) : undefined;
}
export function positiveInteger(value: unknown): value is number { return typeof value === "number" && Number.isInteger(value) && value > 0; }
export function finiteNumber(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
export function isNodeError(error: unknown, code: string): error is { code: string } { return object(error) && error.code === code; }
export function isWorkflowErrorCode(value: unknown): value is WorkflowErrorCode { return ERROR_CODES.some((candidate) => candidate === value); }
export function errorText(error: unknown): string { return object(error) && typeof error.message === "string" ? error.message : error instanceof Error ? error.message : String(error); }
export function coerceWorkflowError(code: WorkflowErrorCode, error: unknown): WorkflowError {
  return error instanceof WorkflowError && error.code === code ? error : new WorkflowError(code, errorText(error));
}
export function errorCode(error: unknown): WorkflowErrorCode | undefined {
  if (error instanceof WorkflowError) return isWorkflowErrorCode(error.code) ? error.code : undefined;
  if (!object(error)) return undefined;
  return isWorkflowErrorCode(error.code) ? error.code : undefined;
}
const WORKFLOW_AUTHORED_ERROR = Symbol("workflowAuthoredError");
export function markWorkflowAuthored(error: WorkflowError, authored = false): WorkflowError {
  if (authored) Object.defineProperty(error, WORKFLOW_AUTHORED_ERROR, { value: true });
  return error;
}
export function isWorkflowAuthored(error: unknown): boolean { return Boolean(error && typeof error === "object" && WORKFLOW_AUTHORED_ERROR in error); }
export function asWorkflowError(error: unknown): WorkflowError {
  const code = errorCode(error);
  return markWorkflowAuthored(error instanceof WorkflowError && code ? error : new WorkflowError(code ?? "INTERNAL_ERROR", errorText(error)), isWorkflowAuthored(error) || !code);
}
export function fail(code: WorkflowErrorCode, message: string): never { throw new WorkflowError(code, message); }
/** Sort order for agent setup hooks: lower priority first, ties broken by name so registration order never matters. */
export function byPriorityThenName(left: { priority: number; name: string }, right: { priority: number; name: string }): number { return left.priority - right.priority || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0); }

export function isThinkingLevel(value: unknown): value is ThinkingLevel { return THINKING_LEVELS.some((level) => level === value); }
export const MODEL_ALIAS_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
export const WORKFLOW_EXTENSION_NAMESPACE = /^[A-Za-z][A-Za-z0-9_-]*$/;
export function validWorkflowExtensionNamespace(value: string): boolean { return WORKFLOW_EXTENSION_NAMESPACE.test(value) && value !== "__proto__" && value !== "constructor" && value !== "prototype"; }
export function parseThinking(value: unknown): ModelSpec["thinking"] | undefined { return isThinkingLevel(value) ? value : undefined; }
export function parseModelReference(value: string): ModelSpec {
  const match = /^([^/:\s]+)\/([^\s]+)$/.exec(value);
  if (!match?.[1] || !match[2]) fail("UNKNOWN_MODEL", `Invalid model spec: ${value}`);
  // The model id is everything after the first slash, so namespaced ids such as
  // `deepseek/deepseek-v4.1-flash:nitro` survive intact. Only a trailing segment
  // that names a thinking level is one.
  const reference = match[2];
  const separator = reference.lastIndexOf(":");
  const suffix = separator === -1 ? undefined : reference.slice(separator + 1);
  if (suffix === "") fail("UNKNOWN_MODEL", `Invalid model spec: ${value}`);
  const thinking = suffix !== undefined && isThinkingLevel(suffix) ? suffix : undefined;
  const model = thinking === undefined ? reference : reference.slice(0, separator);
  if (model === "") fail("UNKNOWN_MODEL", `Invalid model spec: ${value}`);
  return { provider: match[1], model, ...(thinking === undefined ? {} : { thinking }) };
}
export function assertModelThinking(value: string, path = "model"): void {
  if (value.includes("/") && parseModelReference(value).thinking === undefined) fail("INVALID_METADATA", `${path} must be provider/model:thinking`);
}
const MODEL_ALIAS_ERROR_NAME = Symbol("modelAliasErrorName");
type ModelAliasError = WorkflowError & { [MODEL_ALIAS_ERROR_NAME]?: string };
function aliasError(message: string, settingsPath: string, name?: string): never {
  const error = new WorkflowError("CONFIG_ERROR", `${message} (settings: ${settingsPath})`);
  if (name) Object.defineProperty(error, MODEL_ALIAS_ERROR_NAME, { value: name, configurable: true });
  throw error;
}
export function annotateModelAliasError(error: unknown, name: string): unknown {
  if (error instanceof WorkflowError) Object.defineProperty(error, MODEL_ALIAS_ERROR_NAME, { value: name, configurable: true });
  return error;
}
export function modelAliasErrorName(error: unknown): string | undefined {
  return error instanceof WorkflowError ? (error as ModelAliasError)[MODEL_ALIAS_ERROR_NAME] : undefined;
}
export function modelAliasName(value: string, aliases: Readonly<Record<string, string>>): string | undefined {
  const name = /^([^/:\s]+)(?::[^:\s]+)?$/.exec(value)?.[1];
  return name && Object.prototype.hasOwnProperty.call(aliases, name) ? name : undefined;
}
export function validateModelAliases(value: unknown, settingsPath = "workflow settings"): Readonly<Record<string, string>> {
  if (!object(value)) aliasError("modelAliases must be an object", settingsPath);
  const aliases: Record<string, string> = {};
  for (const [name, target] of Object.entries(value)) {
    if (!MODEL_ALIAS_NAME.test(name)) aliasError(`Invalid model alias name: ${name}`, settingsPath, name);
    if (typeof target !== "string" || !target.trim()) aliasError(`Invalid model alias target for ${name}`, settingsPath, name);
    aliases[name] = target;
  }
  for (const name of Object.keys(aliases)) {
    try { resolveModelReference(name, aliases); } catch (error) { aliasError(`Invalid model alias target for ${name}: ${errorText(error)}`, settingsPath, name); }
  }
  return Object.freeze(aliases);
}
export function unknownModel(value: string, target: string | undefined, settingsPath?: string): never {
  const resolved = target ? ` resolved to ${target}` : "";
  const path = settingsPath ? ` (settings: ${settingsPath})` : "";
  fail("UNKNOWN_MODEL", `Unknown model${target ? " alias" : ""} ${value}${resolved}${path}`);
}
export function resolveModelReference(value: string, aliases: Readonly<Record<string, string>> = {}, knownModels?: ReadonlySet<string>, settingsPath?: string): ModelSpec {
  const resolveReference = (reference: string, chain: readonly string[]): ModelSpec => {
    if (reference.includes("/")) return parseModelReference(reference);
    const match = /^([^:\s]+)(?::([^:\s]+))?$/.exec(reference);
    const thinking = match?.[2];
    if (!match?.[1] || thinking !== undefined && !isThinkingLevel(thinking)) unknownModel(reference, undefined, settingsPath);
    const alias = modelAliasName(reference, aliases);
    if (alias) {
      if (chain.includes(alias)) fail("UNKNOWN_MODEL", `Circular model alias: ${[...chain, alias].join(" -> ")}${settingsPath ? ` (settings: ${settingsPath})` : ""}`);
      const { [alias]: target } = aliases;
      if (typeof target !== "string") unknownModel(reference, undefined, settingsPath);
      const parsed = resolveReference(target, [...chain, alias]);
      return thinking !== undefined ? { ...parsed, thinking } : parsed;
    }
    const candidates = [...(knownModels ?? [])].filter((model) => model.slice(model.indexOf("/") + 1) === match[1]);
    if (candidates.length === 1) {
      const [candidate] = candidates;
      if (candidate !== undefined) {
        const parsed = parseModelReference(candidate);
        return thinking !== undefined ? { ...parsed, thinking } : parsed;
      }
    }
    unknownModel(reference, undefined, settingsPath);
  };
  return resolveReference(value, []);
}
export function modelCapability(value: string | ModelSpec, aliases?: Readonly<Record<string, string>>, knownModels?: ReadonlySet<string>, settingsPath?: string): string {
  const parsed = typeof value === "string" ? resolveModelReference(value, aliases, knownModels, settingsPath) : value;
  return `${parsed.provider}/${parsed.model}`;
}
type ToolSource = { getActiveTools(): string[]; getAllTools?(): readonly { name: string; exposure?: string }[] };
/**
 * Tools a session can reach, and so the ceiling for its agents: the declared tools plus the ones
 * only codemode scripts call or tool_search loads, such as MCP tools with the default exposure.
 * Agent sessions allow tools by name, so leaving these out would make them unreachable there.
 */
export function reachableTools(pi: ToolSource): string[] {
  const undeclared = pi.getAllTools?.().filter(({ exposure }) => exposure === "codemode" || exposure === "deferred").map(({ name }) => name) ?? [];
  return [...new Set([...pi.getActiveTools(), ...undeclared])];
}
/** Provider of the virtual models that expose workflow model aliases in `/model`. */
export const VIRTUAL_MODEL_PROVIDER = "workflow";
/** Child sessions do not load the workflow extension, so they receive the alias target instead of its virtual model. */
export function physicalModel(spec: ModelSpec, aliases: Readonly<Record<string, string>> = {}, knownModels?: ReadonlySet<string>, settingsPath?: string): ModelSpec {
  if (spec.provider !== VIRTUAL_MODEL_PROVIDER || !modelAliasName(spec.model, aliases)) return spec;
  const target = resolveModelReference(spec.model, aliases, knownModels, settingsPath);
  return spec.thinking === undefined ? target : { ...target, thinking: spec.thinking };
}
export function aliasDrift(previous: Readonly<Record<string, string>>, current: Readonly<Record<string, string>>): string[] {
  return [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort().flatMap((name) => previous[name] === current[name] ? [] : [`${name}: ${previous[name] ?? "(missing)"} -> ${current[name] ?? "(missing)"}`]);
}
const RESOURCE_PATTERN_OPTIONS = { dot: true, nonegate: true, nocomment: true } as const;
function resourcePatternBody(pattern: string): string { return pattern.startsWith("!") ? pattern.slice(1) : pattern; }
function resourcePatternPath(value: string): string { return value.replaceAll("\\", "/"); }
export function validateResourcePattern(pattern: string): void {
  const body = resourcePatternBody(pattern);
  if (!body) throw new Error(`Empty minimatch pattern ${JSON.stringify(pattern)}`);
  const matcher = new Minimatch(resourcePatternPath(body), RESOURCE_PATTERN_OPTIONS);
  if (matcher.set.length === 0) throw new Error(`Invalid minimatch pattern ${JSON.stringify(pattern)}`);
}
export function resourcePatternMatches(resource: string, pattern: string): boolean {
  const body = resourcePatternBody(pattern);
  if (body === "*") return true;
  return new Minimatch(resourcePatternPath(body), RESOURCE_PATTERN_OPTIONS).match(resourcePatternPath(resource));
}
export function selectResourcesByLayers(layers: readonly (readonly string[] | undefined)[], resources: readonly string[]): string[] {
  const enabled = new Set(resources);
  for (const layer of layers) {
    if (layer === undefined) continue;
    for (const resource of resources) {
      for (const pattern of layer) if (resourcePatternMatches(resource, pattern)) {
        if (pattern.startsWith("!")) enabled.delete(resource); else enabled.add(resource);
      }
    }
  }
  return resources.filter((resource) => enabled.has(resource));
}
export function resourcePatternHasMagic(pattern: string): boolean { return /[*?\x5b\x5d{}()]/.test(resourcePatternBody(pattern)); }
export function unmatchedResourcePatterns(patterns: readonly string[], resources: readonly string[]): string[] { return patterns.filter((pattern) => !resources.some((resource) => resourcePatternMatches(resource, pattern))); }
export function createLaunchSnapshot(input: Omit<import("./types.js").LaunchSnapshot, "identityVersion"> & { identityVersion?: number }): Readonly<import("./types.js").LaunchSnapshot> { return deepFreeze(structuredClone({ ...input, identityVersion: input.identityVersion ?? LAUNCH_SNAPSHOT_IDENTITY_VERSION })); }
export function loadLaunchSnapshot(input: import("./types.js").LaunchSnapshot): Readonly<import("./types.js").LaunchSnapshot> { return deepFreeze(structuredClone(input)); }

export function validateSchema(schema: unknown, at = "schema"): asserts schema is JsonSchema {
  if (!object(schema) || Object.getPrototypeOf(schema) !== Object.prototype || !jsonValue(schema)) fail("INVALID_SCHEMA", `${at} must be a plain JSON-compatible Schema object`);
  if (typeof schema.type !== "string" && !Array.isArray(schema.type) && schema.$ref === undefined && schema.anyOf === undefined && schema.oneOf === undefined && schema.allOf === undefined && schema.const === undefined && schema.enum === undefined) fail("INVALID_SCHEMA", `${at} has no JSON Schema shape`);
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== "string"))) fail("INVALID_SCHEMA", `${at}.required must be an array of strings`);
  if (schema.properties !== undefined && !object(schema.properties)) fail("INVALID_SCHEMA", `${at}.properties must be an object`);
}
function receivedTypeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
function valueAtInstancePath(input: unknown, instancePath: string): unknown {
  let current: unknown = input;
  for (const segment of instancePath.split("/").slice(1)) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
function expectedForValidationError(error: { keyword: string; message: string; params: object }): string {
  const params = object(error.params) ? error.params : {};
  const type = params.type;
  if (typeof type === "string") return type;
  if (Array.isArray(type) && type.every((candidate) => typeof candidate === "string")) return type.join(" | ");
  if (error.keyword === "required" && Array.isArray(params.requiredProperties)) return `required properties ${params.requiredProperties.filter((key) => typeof key === "string").join(", ")}`;
  if (typeof params.comparison === "string" && (typeof params.limit === "number" || typeof params.limit === "bigint")) return `${params.comparison} ${String(params.limit)}`;
  if (typeof params.limit === "number" && error.keyword === "minLength") return `length >= ${String(params.limit)}`;
  if (typeof params.limit === "number" && error.keyword === "maxLength") return `length <= ${String(params.limit)}`;
  if (typeof params.limit === "number" && error.keyword === "minItems") return `at least ${String(params.limit)} items`;
  if (typeof params.limit === "number" && error.keyword === "maxItems") return `at most ${String(params.limit)} items`;
  if (error.keyword === "const") return "the constant value";
  if (error.keyword === "enum") return "one of the allowed values";
  if (error.keyword === "additionalProperties") return "no additional properties";
  if (error.keyword === "pattern" && typeof params.pattern === "string") return `pattern ${params.pattern}`.slice(0, 80);
  const message = sanitizeDisplayText(error.message).trim().replace(/^must\s+/, "").slice(0, 80);
  return message || error.keyword;
}
/** One-line input-validation message naming the failing paths and expected/received types; never includes candidate values. */
export function invalidInputMessage(schema: JsonSchema | TSchema, input: unknown, name: string): string {
  let detail: string;
  if (!object(input)) detail = `$: expected object, received ${receivedTypeName(input)}`;
  else if (!jsonValue(input)) detail = `$: expected a JSON value, received ${receivedTypeName(input)}`;
  else {
    let errors: ReturnType<typeof Value.Errors>;
    try { errors = [...Value.Errors(schema, input)]; } catch { errors = []; }
    if (errors.length === 0) detail = `$: expected object matching the input schema, received ${receivedTypeName(input)}`;
    else {
      const shown = errors.slice(0, 3).map((error) => `${error.instancePath || "$"}: expected ${expectedForValidationError(error)}, received ${receivedTypeName(valueAtInstancePath(input, error.instancePath))}`);
      detail = `${shown.join("; ")}${errors.length > 3 ? `; +${String(errors.length - 3)} more` : ""}`;
    }
  }
  return sanitizeDisplayText(`Invalid input for ${name}: ${detail}`);
}
