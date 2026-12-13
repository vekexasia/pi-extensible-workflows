#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { emitKeypressEvents, type Key } from "node:readline";
import type { ReadStream } from "node:tty";
import { fileURLToPath } from "node:url";
import { createEventBus, ProjectTrustStore, SessionManager, SettingsManager, createAgentSessionFromServices, createAgentSessionServices, getAgentDir, hasTrustRequiringProjectResources, type LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { doctor, doctorExitCode, formatDoctorReport, type DoctorOptions } from "./doctor.js";
import { doctorCleanup, doctorCleanupExitCode, formatDoctorCleanupReport, type DoctorCleanupOptions } from "./doctor-cleanup.js";
import workflowExtension, { errorText, extensionIdentity, formatWorkflowProgress, getHeadlessWorkflowHost, isNodeError, jsonValue, loadingRegistry, object, registeredWorkflowFunctionSources, sameFilesystemPath, truncateWorkflowProgress, workflowCatalog, workflowSettingsPath, type JsonSchema, type JsonValue, type WorkflowProgressStyles } from "pi-extensible-workflows";
import { portableEngineVersion, portablePiVersion, writePortableWorkflowBundle } from "./bundles.js";
import { runSessionInspector, transcriptFileLines, type InspectMode } from "./session-inspector.js";
import { isPersistedRun, listPersistedSessionIds, listRunIds, RunStore, type PersistedRun } from "pi-extensible-workflows/persistence";
import { shareTrajectoryRun } from "pi-extensible-workflows/trajectory";
import type { WorkflowCatalogFunction } from "pi-extensible-workflows";

export interface CliOptions extends DoctorOptions { inspect?: (sessionId?: string, mode?: InspectMode, failedOnly?: boolean) => Promise<void>; transcript?: (sessionFile: string) => Promise<void>; stderr?: (text: string) => void; signal?: AbortSignal; trustOverride?: boolean; isTTY?: boolean; stdin?: ReadStream; skillPaths?: readonly string[]; bundleRecoveryUnsupported?: boolean }

type CliScalar = "string" | "integer" | "number" | "boolean";
type CliField = { name: string; option: string; schema: Record<string, unknown>; type: CliScalar | "array"; itemType?: CliScalar; required: boolean };
type CliSchemaPlan = { fields: readonly CliField[]; positional?: CliField };

function has(value: object, key: string): boolean { return Object.prototype.hasOwnProperty.call(value, key); }
function requiredArg(args: readonly string[], index: number): string {
  const value = args[index];
  if (value === undefined) throw new Error("Missing argument");
  return value;
}
function typedOptionKey<T extends object>(options: T, key: string): key is Extract<keyof T, string> { return Object.prototype.hasOwnProperty.call(options, key); }
function clone(value: unknown): JsonValue { const cloned = structuredClone(value); if (!jsonValue(cloned)) throw new Error("Invalid JSON passed to --input"); return cloned; }
function kebabCase(value: string): string { return value.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/[_\s]+/g, "-").toLowerCase(); }

function isCliScalar(value: unknown): value is CliScalar { return value === "string" || value === "integer" || value === "number" || value === "boolean"; }
function scalarType(schema: unknown): CliScalar | undefined {
  if (!object(schema) || typeof schema.type !== "string") return undefined;
  return isCliScalar(schema.type) ? schema.type : undefined;
}

function schemaPlan(schema: JsonSchema): CliSchemaPlan {
  if (!object(schema) || schema.type !== "object") return { fields: [] };
  const properties = object(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((name): name is string => typeof name === "string") : []);
  const fields: CliField[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (!object(property)) continue;
    const directType = scalarType(property);
    const itemType = object(property.items) ? scalarType(property.items) : undefined;
    const type = directType ?? itemType ? directType ?? "array" : undefined;
    if (!type) continue;
    fields.push({ name, option: `--${kebabCase(name)}`, schema: property, type, ...(itemType ? { itemType } : {}), required: required.has(name) });
  }
  const requiredScalars = fields.filter((field) => field.required && field.type !== "array");
  return { fields, ...(requiredScalars.length === 1 ? { positional: requiredScalars[0] } : {}) };
}

function scalarLabel(type: CliScalar): string { return type === "integer" ? "integer" : type; }
function scalarFieldType(field: CliField): CliScalar {
  if (field.type !== "array") return field.type;
  if (!isCliScalar(field.itemType)) throw new Error("Invalid array field");
  return field.itemType;
}
function fieldLabel(field: CliField): string { return field.type === "array" ? `${field.option} <${scalarLabel(scalarFieldType(field))}>` : `${field.option}${field.type === "boolean" ? "" : ` <${scalarLabel(field.type)}>`}`; }
function fieldDescription(field: CliField): string {
  const description = typeof field.schema.description === "string" ? field.schema.description.trim() : "";
  const required = field.required ? "required" : "optional";
  const defaultValue = has(field.schema, "default") ? ` default=${JSON.stringify(field.schema.default)}` : "";
  const enumSchema = field.type === "array" && object(field.schema.items) ? field.schema.items : field.schema;
  const enumValue = Array.isArray(enumSchema.enum) ? ` enum=${enumSchema.enum.map((value) => JSON.stringify(value)).join(",")}` : "";
  return [description, required, defaultValue, enumValue].filter(Boolean).join("; ");
}

export function formatWorkflowCliHelp(fn: WorkflowCatalogFunction, command = "piewf", bundle = false): string {
  const plan = schemaPlan(fn.input);
  const invocation = bundle ? "<bundle-command>" : `${command} run ${fn.name}`;
  const lines = [`Usage: ${invocation}${plan.positional ? ` <${plan.positional.name}>` : ""} [options]`, "", fn.description];
  if (plan.positional) {
    lines.push("", "Arguments:", `  <${plan.positional.name}>  ${scalarLabel(scalarFieldType(plan.positional))}; ${fieldDescription(plan.positional)}`);
  }
  lines.push("", "Options:");
  for (const field of plan.fields) {
    const label = field === plan.positional ? `${field.option} <${scalarLabel(scalarFieldType(field))}>` : fieldLabel(field);
    lines.push(`  ${label.padEnd(24)}${fieldDescription(field)}`);
  }
  lines.push("  --input <json>".padEnd(28) + "JSON input escape hatch for complex schemas", ...launcherHelpLines(), "  -h, --help".padEnd(28) + "Show this help", "", ...(bundle ? bundleForegroundHelp : foregroundHelp));
  return `${lines.join("\n")}\n`;
}

function enumAllows(schema: Record<string, unknown>, value: unknown): boolean {
  return !Array.isArray(schema.enum) || schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value));
}

function coerce(raw: string, type: CliScalar, schema: Record<string, unknown>): JsonValue {
  let value: JsonValue;
  if (type === "string") value = raw;
  else if (type === "integer") { if (!/^-?(?:0|[1-9]\d*)$/.test(raw)) throw new Error(`Invalid integer: ${raw}`); value = Number(raw); if (!Number.isSafeInteger(value)) throw new Error(`Invalid integer: ${raw}`); }
  else if (type === "number") { value = Number(raw); if (!raw.trim() || !Number.isFinite(value)) throw new Error(`Invalid number: ${raw}`); }
  else { if (raw !== "true" && raw !== "false") throw new Error(`Invalid boolean: ${raw}`); value = raw === "true"; }
  if (!enumAllows(schema, value)) throw new Error(`Invalid value for enum: ${raw}`);
  return value;
}

function parseJsonInput(value: string): JsonValue {
  try { return clone(JSON.parse(value)); } catch { throw new Error("Invalid JSON passed to --input"); }
}

export function parseWorkflowCliArgs(schema: JsonSchema, rawArgs: readonly string[]): Record<string, JsonValue> {
  const plan = schemaPlan(schema);
  const fields = new Map(plan.fields.map((field) => [field.option, field]));
  const result: Record<string, JsonValue> = {};
  let input: JsonValue | undefined;
  let positionalUsed = false;
  let endOptions = false;
  const assign = (field: CliField, raw: string) => {
    if (field.type === "array") {
      const current = result[field.name];
      const values: JsonValue[] = Array.isArray(current) ? current : [];
      const itemSchema = field.schema.items;
      if (!object(itemSchema)) throw new Error("Invalid array field");
      values.push(coerce(raw, scalarFieldType(field), itemSchema));
      result[field.name] = values;
    }
    else result[field.name] = coerce(raw, field.type, field.schema);
  };
  for (let index = 0; index < rawArgs.length; index += 1) {
    const token = requiredArg(rawArgs, index);
    if (!endOptions && token === "--") { endOptions = true; continue; }
    if (!endOptions && (token === "--input" || token.startsWith("--input="))) {
      if (input !== undefined) throw new Error("--input may only be provided once");
      const raw = token.startsWith("--input=") ? token.slice("--input=".length) : rawArgs[++index];
      if (raw === undefined) throw new Error("Missing value for --input");
      input = parseJsonInput(raw);
      continue;
    }
    if (!endOptions && token.startsWith("--")) {
      const equals = token.indexOf("=");
      const option = equals >= 0 ? token.slice(0, equals) : token;
      const negated = equals < 0 && option.startsWith("--no-");
      const field = fields.get(negated ? `--${option.slice("--no-".length)}` : option);
      if (!field) throw new Error(`Unknown option: ${option}`);
      if (negated) {
        if (field.type !== "boolean") throw new Error(`Invalid boolean option: ${option}`);
        result[field.name] = false;
      } else if (field.type === "boolean") {
        if (equals >= 0) assign(field, token.slice(equals + 1));
        else if (rawArgs[index + 1] === "true" || rawArgs[index + 1] === "false") assign(field, requiredArg(rawArgs, ++index));
        else result[field.name] = true;
      } else {
        const raw = equals >= 0 ? token.slice(equals + 1) : rawArgs[++index];
        if (raw === undefined || raw.startsWith("--")) throw new Error(`Missing value for ${option}`);
        assign(field, raw);
      }
      continue;
    }
    const positional = plan.positional;
    const numericNegative = positional && (positional.type === "integer" || positional.type === "number") && /^-\d/.test(token);
    if (!endOptions && token.startsWith("-") && !numericNegative) throw new Error(`Unknown option: ${token}`);
    if (!positional || positionalUsed) throw new Error(`Unexpected argument: ${token}`);
    assign(positional, token);
    positionalUsed = true;
  }
  if (input !== undefined) {
    if (Object.keys(result).length || positionalUsed) throw new Error("--input cannot be combined with CLI arguments");
    if (!object(input)) throw new Error("Workflow input must be a JSON object");
    for (const field of plan.fields) if (!has(input, field.name) && has(field.schema, "default")) input[field.name] = clone(field.schema.default);
    return input;
  }
  for (const field of plan.fields) if (!has(result, field.name) && has(field.schema, "default")) result[field.name] = clone(field.schema.default);
  for (const field of plan.fields) if (field.required && !has(result, field.name)) throw new Error(`Missing required argument: ${field.name}`);
  return result;
}

function launcherHelpLines(): string[] {
  return [
    "  --approve".padEnd(28) + "Trust project resources for this launch",
    "  --no-approve".padEnd(28) + "Do not trust project resources for this launch",
    "  --".padEnd(28) + "End launcher option parsing; pass later tokens to workflow input",
  ];
}
const bundleRecoveryMessage = "Bundle run recovery is not supported by the portable launcher.";
const forceExitHelp = "Once interruption is requested, another Ctrl-C or SIGINT forces exit without waiting for the run state to be saved.";
const foregroundHelp = [
  "Foreground keys: ←/→ and Enter, P Pause/Cancel pause, S Stop (asks for confirmation).",
  "Ctrl-C requests a pause, then interrupts on a second press. Without a TTY, the first SIGINT interrupts.",
  forceExitHelp,
  "Exit codes: 0 completed; 1 failed, refused or stopped; 2 paused, interrupted or budget exhausted.",
  "Follow the printed resume or retry command from the original project directory. Stopped runs are final.",
];
const bundleForegroundHelp = [
  "Foreground keys: Enter or S to select Stop (asks for confirmation); use arrow keys to select Confirm Stop.",
  "Ctrl-C or SIGINT interrupts the run.",
  forceExitHelp,
  "Exit codes: 0 completed; 1 failed, refused or stopped; 2 interrupted or budget exhausted.",
  bundleRecoveryMessage,
];
function workflowUsage(): string { return [`Usage: piewf run <workflow-name> [workflow arguments] | run --script <path> [--name <workflow-name>] [--input <json>]`, "", "Options:", "  --script <path>".padEnd(28) + "Run a workflow from a JavaScript file", ...launcherHelpLines(), "  -h, --help".padEnd(28) + "Show this help", "", ...foregroundHelp].join("\n") + "\n"; }
function scriptWorkflowUsage(): string { return [`Usage: piewf run --script <path> [--name <workflow-name>] [--input <json>]`, "", "Options:", "  --script <path>".padEnd(28) + "Workflow JavaScript file to run", "  --name <workflow-name>".padEnd(28) + "Override the workflow name", "  --input <json>".padEnd(28) + "Provide workflow input as JSON", ...launcherHelpLines().slice(0, 2), "  -h, --help".padEnd(28) + "Show this help", "", ...foregroundHelp].join("\n") + "\n"; }
type ScriptWorkflowCliArgs = { help: true } | { help: false; scriptPath: string; name: string; args: JsonValue };
function scriptWorkflowName(scriptPath: string): string {
  const filename = basename(scriptPath);
  const extension = extname(filename);
  return extension ? filename.slice(0, -extension.length) : filename;
}

export function parseScriptWorkflowCliArgs(rawArgs: readonly string[]): ScriptWorkflowCliArgs {
  let scriptPath: string | undefined;
  let name: string | undefined;
  let input: JsonValue | undefined;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const token = requiredArg(rawArgs, index);
    if (token === "--help" || token === "-h") return { help: true };
    const equals = token.indexOf("=");
    const option = equals >= 0 ? token.slice(0, equals) : token;
    if (option === "--script" || option === "--name" || option === "--input") {
      const value = equals >= 0 ? token.slice(equals + 1) : rawArgs[++index];
      if (!value?.trim()) throw new Error(`Missing value for ${option}`);
      if (option === "--script") {
        if (scriptPath !== undefined) throw new Error("--script may only be provided once");
        scriptPath = value;
      } else if (option === "--name") {
        if (name !== undefined) throw new Error("--name may only be provided once");
        name = value;
      } else {
        if (input !== undefined) throw new Error("--input may only be provided once");
        input = parseJsonInput(value);
      }
      continue;
    }
    throw new Error(`Unknown option: ${token}`);
  }
  if (scriptPath === undefined) throw new Error("Missing required option: --script");
  const workflowName = name === undefined ? scriptWorkflowName(scriptPath) : name.trim();
  if (!workflowName) throw new Error("Workflow name must be non-empty");
  return { help: false, scriptPath, name: workflowName, args: input ?? null };
}
function recoveryUsage(action: "resume" | "retry"): string {
  const resume = action === "resume";
  return [
    `Usage: piewf ${action} <run-id> [--approve|--no-approve]${resume ? " [--budget <json> --approve-budget]" : ""}`,
    "", resume ? "Continue the same interrupted or budget-exhausted run, replaying completed operations. Use retry for failed runs." : "Retry a failed run as a child, replaying completed operations. Use resume for interrupted or budget-exhausted runs.",
    "The run is looked up in sessions of the current project; use the original directory.",
    "A live session owner prevents recovery. Completed and stopped runs are final.",
    "Project access cannot exceed the original approval. Older runs without recorded approval recover without project resources.",
    ...(resume ? ["For exhausted budgets, raise every exhausted hard limit or remove it with null.", "Example: --budget '{\"durationMs\":{\"hard\":null}}' --approve-budget", "Budget approval is separate from project trust (--approve)."] : []),
    "", "Options:", ...launcherHelpLines().slice(0, 2), "  -h, --help".padEnd(28) + "Show this help", "", ...foregroundHelp,
  ].join("\n") + "\n";
}
function exportUsage(): string { return [`Usage: piewf export <workflow-name> [--name <command>] [--output <path>] [--force] [--bundle]`, "", "Options:", "  --name <command>".padEnd(28) + "Name the generated launcher", "  --output <path>".padEnd(28) + "Write the launcher to this path", "  --force".padEnd(28) + "Replace an existing launcher", "  --bundle".padEnd(28) + "Create a portable bundle instead", ...launcherHelpLines(), "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function bundleUsage(): string { return [`Usage: piewf bundle <workflow-name> [--name <command>] [--output <directory>] [--force]`, "", "The bundle contains a launcher, manifest, workflow payload, and external-runtime setup instructions.", "", "Options:", "  --name <command>".padEnd(28) + "Name the bundle launcher", "  --output <directory>".padEnd(28) + "Write the bundle to this directory", "  --force".padEnd(28) + "Replace an existing bundle", "  --alias <name>".padEnd(28) + "Declare a model alias requirement", "  --tool <name>".padEnd(28) + "Declare a tool requirement", "  --command <name>".padEnd(28) + "Declare a command requirement", "  --environment <name>".padEnd(28) + "Declare an environment requirement", "  --extension <path>".padEnd(28) + "Copy an extension into the bundle", "  --skill <path>".padEnd(28) + "Copy a skill into the bundle", "  --resource <path>".padEnd(28) + "Copy a static resource into the bundle", "  --dependency <name>".padEnd(28) + "Copy a dependency into the bundle", ...launcherHelpLines().slice(0, 2), "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function doctorUsage(): string { return ["Usage: piewf doctor [--agent-options <json>] [--prompt <text>] [--json]", "", "Options:", "  --agent-options <json>".padEnd(28) + "Inspect Pi with these agent options", "  --prompt <text>".padEnd(28) + "Use this prompt with --agent-options", "  --json".padEnd(28) + "Print the report as JSON", "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function doctorCleanupUsage(): string { return ["Usage: piewf doctor cleanup [--older-than-days <days>] [--yes]", "", "Options:", "  --older-than-days <days>".padEnd(28) + "Remove data older than this many days", "  --yes".padEnd(28) + "Skip the cleanup confirmation", "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function inspectUsage(): string { return ["Usage: piewf inspect [session-id] [--json|--summary] [--failed]", "", "Options:", "  --json".padEnd(28) + "Print machine-readable JSON", "  --summary".padEnd(28) + "Print a concise summary", "  --failed".padEnd(28) + "Show only failed workflow runs", "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function transcriptUsage(): string { return ["Usage: piewf transcript <session-file>", "", "Arguments:", "  <session-file>".padEnd(28) + "Path to a Pi session JSONL file", "", "Options:", "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function shareUsage(): string { return ["Usage: piewf share <run-id>", "", "Export the run as a static Trajectory report and upload it as a secret GitHub gist via the gh CLI.", "Secret gists are unlisted, not private: anyone with the link can read the full report.", "", "Options:", "  -h, --help".padEnd(28) + "Show this help"].join("\n") + "\n"; }
function topLevelUsage(): string { return ["piewf - run, inspect and share Pi extensible workflows from the terminal", "", "Usage:", "  piewf <command> [options]", "", "Commands:", "  run <workflow-name> [args]".padEnd(34) + "Run a registered workflow headlessly", "  run --script <path>".padEnd(34) + "Run a workflow from a JavaScript file", "  retry <run-id>".padEnd(34) + "Retry a failed workflow as a child run", "  resume <run-id>".padEnd(34) + "Continue an interrupted or budget-exhausted run", "  export <workflow-name>".padEnd(34) + "Export a workflow as a standalone launcher", "  bundle <workflow-name>".padEnd(34) + "Package a workflow as a portable bundle", "  inspect [session-id]".padEnd(34) + "Inspect workflow runs (interactive, --json or --summary)", "  transcript <session-file>".padEnd(34) + "Print a readable transcript of a session file", "  share <run-id>".padEnd(34) + "Upload a run report as a secret GitHub gist", "  doctor".padEnd(34) + "Check the workflow setup and report problems", "  doctor cleanup".padEnd(34) + "Remove old persisted run data", "", "Global options:", "  -h, --help".padEnd(34) + "Show this help", "  -v, --version".padEnd(34) + "Show the piewf version", "", "Run 'piewf <command> --help' for the options of a command."].join("\n") + "\n"; }
function cliVersion(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  if (!object(manifest) || typeof manifest.version !== "string") throw new Error("CLI package manifest has no version");
  return manifest.version;
}
function parseInspectArgs(rawArgs: readonly string[]): { sessionId?: string; mode: InspectMode; failedOnly: boolean } {
  let sessionId: string | undefined;
  let mode: InspectMode = "tui";
  let failedOnly = false;
  for (const arg of rawArgs) {
    if (arg === "--json" || arg === "--summary") {
      const next: InspectMode = arg === "--json" ? "json" : "summary";
      if (mode !== "tui" && mode !== next) throw new Error("inspect accepts only one output mode");
      mode = next;
    } else if (arg === "--failed") failedOnly = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown inspect option: ${arg}`);
    else if (sessionId !== undefined) throw new Error(`Unexpected argument: ${arg}`);
    else sessionId = arg;
  }
  return { ...(sessionId ? { sessionId } : {}), mode: failedOnly && mode === "tui" ? "summary" : mode, failedOnly };
}
export function parseDoctorArgs(rawArgs: readonly string[]): { agentOptions?: Readonly<Record<string, JsonValue>>; prompt?: string; json?: boolean } {
  let agentOptions: Readonly<Record<string, JsonValue>> | undefined;
  let prompt: string | undefined;
  let json = false;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const token = requiredArg(rawArgs, index);
    const equals = token.indexOf("=");
    const option = equals >= 0 ? token.slice(0, equals) : token;
    if (option === "--json" && equals < 0) { json = true; continue; }
    if (option === "--agent-options" || option === "--prompt") {
      const value = equals >= 0 ? token.slice(equals + 1) : rawArgs[++index];
      if (!value) throw new Error(`Missing value for ${option}`);
      if (option === "--agent-options") {
        if (agentOptions !== undefined) throw new Error("--agent-options may only be provided once");
        const parsed: unknown = JSON.parse(value);
        if (!object(parsed) || !jsonValue(parsed)) throw new Error("--agent-options must be a JSON object");
        agentOptions = parsed;
      } else { if (prompt !== undefined) throw new Error("--prompt may only be provided once"); prompt = value; }
      continue;
    }
    throw new Error(`Unknown doctor option: ${token}`);
  }
  if (prompt !== undefined && agentOptions === undefined) throw new Error("--prompt requires --agent-options");
  return { ...(agentOptions === undefined ? {} : { agentOptions }), ...(prompt === undefined ? {} : { prompt }), ...(json ? { json: true } : {}) };
}

export function parseDoctorCleanupArgs(rawArgs: readonly string[]): Required<Pick<DoctorCleanupOptions, "olderThanDays" | "yes">> {
  let olderThanDays = 90;
  let yes = false;
  let seenDays = false;
  for (let index = 0; index < rawArgs.length; index += 1) {
    const token = requiredArg(rawArgs, index);
    if (token === "--yes") { yes = true; continue; }
    const inline = token.startsWith("--older-than-days=") ? token.slice("--older-than-days=".length) : undefined;
    if (token === "--older-than-days" || inline !== undefined) {
      if (seenDays) throw new Error("--older-than-days may only be provided once");
      const raw = inline ?? rawArgs[++index];
      if (raw === undefined || !/^[1-9]\d*$/.test(raw)) throw new Error("older-than-days must be a positive integer");
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("older-than-days must be a positive integer");
      olderThanDays = parsed; seenDays = true; continue;
    }
    throw new Error(`Unknown cleanup option: ${token}`);
  }
  return { olderThanDays, yes };
}
function stripTrustOptions(rawArgs: readonly string[]): { args: string[]; trustOverride?: boolean } {
  const args: string[] = [];
  let trustOverride: boolean | undefined;
  let endOptions = false;
  for (const arg of rawArgs) {
    if (arg === "--") { endOptions = true; args.push(arg); continue; }
    if (!endOptions && (arg === "--approve" || arg === "--no-approve")) {
      const next = arg === "--approve";
      if (trustOverride !== undefined && trustOverride !== next) throw new Error("--approve and --no-approve cannot be combined");
      trustOverride = next;
    } else args.push(arg);
  }
  return { args, ...(trustOverride !== undefined ? { trustOverride } : {}) };
}
type WorkflowIo = { write: (text: string) => void; stderr: (text: string) => void; cwd?: string; agentDir?: string; trustOverride?: boolean; isTTY?: boolean; signal?: AbortSignal; skillPaths?: readonly string[]; adoption?: { sessionId: string; projectTrusted: boolean; validate: (projectTrusted: boolean) => Promise<void> }; stdin?: ReadStream; bundleRecoveryUnsupported?: boolean; setInterrupt?: (interrupt: (() => void) | undefined) => void; forceInterrupt?: () => void };

type HeadlessWorkflowResult = { content: Array<{ type: string; text: string }>; details?: unknown };
type HeadlessWorkflowTool = { name: "workflow" | "workflow_retry"; execute: (toolCallId: string, params: Record<string, JsonValue>, signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined, context: unknown) => Promise<HeadlessWorkflowResult> };
function isHeadlessWorkflowResult(value: unknown): value is HeadlessWorkflowResult { return object(value) && Array.isArray(value.content) && value.content.every((entry) => object(entry) && typeof entry.type === "string" && typeof entry.text === "string"); }
function isHeadlessWorkflowTool(value: unknown): value is HeadlessWorkflowTool { return object(value) && (value.name === "workflow" || value.name === "workflow_retry") && typeof value.execute === "function"; }
type ShutdownHandler = (event: unknown, context: unknown) => Promise<void> | void;
type WorkflowRuntime = { host: ReturnType<typeof getHeadlessWorkflowHost>; session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"]; catalog: ReturnType<typeof workflowCatalog>; services: Awaited<ReturnType<typeof createAgentSessionServices>>; workflowTool: HeadlessWorkflowTool; retryTool: HeadlessWorkflowTool | undefined; shutdownHandlers: ShutdownHandler[]; loadErrors: readonly string[]; loadedPaths: readonly string[] };

async function createWorkflowRuntime(options: WorkflowIo, shutdownHandlers: ShutdownHandler[] = []): Promise<WorkflowRuntime> {
  const cwd = options.cwd ?? process.cwd();
  const agentDir = options.agentDir ?? getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const requiredTrust = hasTrustRequiringProjectResources(cwd);
  const trustStore = new ProjectTrustStore(agentDir);
  const defaultProjectTrust = settingsManager.getDefaultProjectTrust();
  const resolveProjectTrust = async ({ extensionsResult }: { extensionsResult: LoadExtensionsResult }): Promise<boolean> => {
    if (options.adoption?.projectTrusted === false) return false;
    if (options.trustOverride !== undefined) return options.trustOverride;
    if (!requiredTrust) return true;
    const projectTrustContext = {
      cwd,
      mode: "print" as const,
      hasUI: false,
      ui: { select: async () => undefined, confirm: async () => false, input: async () => undefined, notify: () => {} },
    };
    for (const extension of extensionsResult.extensions) {
      for (const handler of extension.handlers.get("project_trust") ?? []) {
        try {
          const result: unknown = await handler({ type: "project_trust", cwd }, projectTrustContext);
          if (!object(result)) continue;
          if (result.trusted === "undecided") continue;
          if (result.trusted !== "yes" && result.trusted !== "no") continue;
          const trusted = result.trusted === "yes";
          if (result.remember === true) trustStore.set(cwd, trusted);
          return trusted;
        } catch { /* Project trust extensions are best effort, as in Pi. */ }
      }
    }
    const savedTrust = trustStore.get(cwd);
    if (savedTrust !== null) return savedTrust;
    return defaultProjectTrust === "always";
  };
  const bus = createEventBus();
  shutdownHandlers.push(() => { bus.clear(); });
  // Registrations that completed before Pi loads extensions (portable bundle payloads) are proven to have loaded.
  const registrations = () => { const registry = loadingRegistry(); return typeof registry.registrations === "function" ? registry.registrations() : undefined; };
  const preloaded = (registrations() ?? []).flatMap(({ source }) => source === undefined ? [] : [source]);
  const services = await createAgentSessionServices({
    cwd, agentDir, settingsManager,
    resourceLoaderOptions: {
      eventBus: bus,
      ...(options.skillPaths?.length ? { additionalSkillPaths: [...options.skillPaths] } : {}),
      extensionFactories: [{ name: "workflows-cli", replaceable: true, factory(pi) {
        workflowExtension(pi, homedir(), undefined, undefined, agentDir, options.skillPaths);
      } }],
    },
    resourceLoaderReloadOptions: { resolveProjectTrust },
  });
  const extensions = services.resourceLoader.getExtensions();
  const loadErrors = extensions.errors.map(({ path, error }) => `${path}: ${error}`);
  const candidates: unknown[] = extensions.extensions.flatMap((extension) => [...extension.tools.values()].map(({ definition }) => definition));
  const tools = candidates.filter(isHeadlessWorkflowTool);
  const workflowTool = tools.find((tool) => tool.name === "workflow");
  const retryTool = tools.find((tool) => tool.name === "workflow_retry");
  if (!workflowTool) throw new Error(["The workflow runtime could not be initialized", ...loadErrors].join("\n"));
  const host = getHeadlessWorkflowHost(workflowTool);
  if (options.adoption && !host) throw new Error(incompatibleHost);
  // Unrelated extension failures stay non-fatal, as before 6.0. The workflow host receives them with the proven loaded
  // sources, so agent options that no proven preparation hook declares fail closed instead of being ignored.
  for (const loadError of loadErrors) options.stderr(`Warning: ${loadError}\n`);
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd, options.adoption ? { id: options.adoption.sessionId } : undefined) });
  shutdownHandlers.unshift(async () => { try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); } });
  if (options.adoption) {
    host?.adoptSession();
    await host?.ensureSessionLease(cwd, session.sessionManager.getSessionId());
    await options.adoption.validate(settingsManager.isProjectTrusted());
  }
  await session.bindExtensions({ mode: "print" });
  if (options.adoption) {
    const ready = host?.ready();
    if (!ready) throw new Error("The workflow extension did not initialize the adopted session");
    await ready;
  }
  const loadedPaths = [...preloaded, ...extensions.extensions.map(({ resolvedPath }) => resolvedPath)];
  if (loadErrors.length) {
    // A factory can register functions, hooks or aliases and then fail; Pi discards its lifecycle but not those
    // registrations. Beside a failure, every registration must name a loaded extension as its source, or nothing runs.
    const proven = new Set(loadedPaths.map(extensionIdentity));
    const unproven = (registrations() ?? [{ headline: "workflow registry without provenance" }]).filter(({ source }) => source === undefined || !proven.has(extensionIdentity(source)));
    if (unproven.length) throw new Error([`Extensions failed to load, and these workflow registrations cannot be proven to come from a loaded extension: ${unproven.map(({ headline, source }) => `${headline} (${source ?? "no source"})`).join(", ")}`, ...loadErrors].join("\n"));
  }
  return { host, session, catalog: workflowCatalog({ cwd, projectTrusted: settingsManager.isProjectTrusted(), globalSettingsPath: workflowSettingsPath(agentDir) }), services, workflowTool, retryTool, shutdownHandlers, loadErrors, loadedPaths };
}

function availableModelInfo(services: WorkflowRuntime["services"], available = false): { provider: string; id: string }[] {
  const models = available ? services.modelRuntime.getAvailableSnapshot() : services.modelRuntime.getModels();
  return models.map(({ provider, id }) => ({ provider, id }));
}

function commandName(value: string): string { return value.trim() && !value.includes("/") && !value.includes("\\") ? value.trim() : ""; }

function writeLauncher(destination: string, workflowName: string, force: boolean): void {
  const parent = dirname(destination);
  mkdirSync(parent, { recursive: true });
  const tempDir = mkdtempSync(join(parent, ".pi-extensible-workflows-"));
  const tempPath = join(tempDir, "launcher");
  try {
    const source = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
let cli;
try { cli = await import(pathToFileURL(join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "npm", "node_modules", "@piewf/cli", "dist", "src", "cli.js")).href); } catch {}
if (!cli) try { cli = await import(import.meta.resolve("@piewf/cli")); } catch {}
if (cli) process.exitCode = await cli.runCli(["run", ${JSON.stringify(workflowName)}, ...process.argv.slice(2)]);
else { const result = spawnSync("piewf", ["run", ${JSON.stringify(workflowName)}, ...process.argv.slice(2)], { stdio: "inherit" }); if (result.error) { console.error("Could not resolve @piewf/cli; install it or put piewf on PATH."); process.exitCode = 1; } else process.exitCode = result.status ?? 1; }
`;
    writeFileSync(tempPath, source, { mode: 0o755 });
    chmodSync(tempPath, 0o755);
    if (force) renameSync(tempPath, destination);
    else {
      try { linkSync(tempPath, destination); }
      catch (error) {
        if (isNodeError(error, "EEXIST")) throw new Error(`Destination already exists: ${destination}; use --force to replace it`, { cause: error });
        throw error;
      }
    }
  } finally { rmSync(tempDir, { recursive: true, force: true }); }
}

function terminalProgressStyles(enabled: boolean): WorkflowProgressStyles {
  const style = (code: number) => enabled ? (text: string) => `\x1b[${String(code)}m${text}\x1b[0m` : (text: string) => text;
  return { accent: style(36), success: style(32), error: style(31), warning: style(33), muted: style(90), dim: style(2), bold: style(1) };
}
export class CliProgress {
  #lastStable = "";
  #lines = 0;
  #frame = 0;
  #run: PersistedRun | undefined;
  #runId: string | undefined;
  #runtimeStartedAt = 0;
  #runtimeBaseMs = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  #interactive: boolean;
  #styles: WorkflowProgressStyles;
  constructor(private readonly stderr: (text: string) => void, tty: boolean, private readonly onRunId: (runId: string) => void, private readonly controls?: (run: PersistedRun) => string) {
    const color = tty && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
    this.#interactive = color || controls !== undefined;
    this.#styles = terminalProgressStyles(color);
  }
  update(run: PersistedRun): void {
    if (this.#runId !== run.id) {
      this.#runId = run.id;
      this.onRunId(run.id);
      this.#runtimeStartedAt = Date.now();
      this.#runtimeBaseMs = run.usage?.durationMs ?? 0;
    } else if (this.#run && this.#run.state !== "running" && run.state === "running") {
      this.#runtimeStartedAt = Date.now();
      this.#runtimeBaseMs = run.usage?.durationMs ?? 0;
    }
    this.#run = run;
    if (!this.#interactive) {
      this.#timer ??= setInterval(() => { this.render(); }, 1000);
      this.#timer.unref();
      this.render();
      return;
    }
    this.#timer ??= setInterval(() => { this.render(); }, 80);
    this.#timer.unref();
    this.render();
  }
  render(): void {
    if (!this.#run) return;
    const run = this.#run.state !== "running" ? this.#run : { ...this.#run, usage: { ...(this.#run.usage ?? { tokens: 0, costUsd: 0, durationMs: 0, agentLaunches: 0 }), durationMs: Math.max(this.#run.usage?.durationMs ?? 0, this.#runtimeBaseMs + Date.now() - this.#runtimeStartedAt) } };
    if (!this.#interactive) {
      const stable = formatWorkflowProgress(run, "◇", this.#styles);
      if (stable !== this.#lastStable) { this.#lastStable = stable; this.stderr(`${stable}\n`); }
      return;
    }
    const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"][this.#frame++ % 10] ?? "◇";
    const width = process.stderr.columns || 80;
    // Keep the block within the viewport: a terminal cannot repaint rows that scrolled into its history.
    const controls = this.controls?.(run);
    const maxLines = Math.max(0, (process.stderr.rows || 24) - (controls ? 2 : 1));
    let lines = truncateWorkflowProgress(formatWorkflowProgress(run, spinner, this.#styles, Date.now(), false, undefined, false, maxLines), width);
    if (maxLines < 2) lines = lines.slice(0, maxLines);
    else if (lines.length > maxLines) {
      const tail = maxLines - 2;
      lines = tail > 0 ? [lines[0] ?? "", this.#styles.muted(`  … ${String(lines.length - 1 - tail)} more lines`), ...lines.slice(-tail)] : lines.slice(-maxLines);
    }
    if (controls) lines.push(...truncateWorkflowProgress(controls, width));
    this.stderr(`${this.#lines ? `\x1b[${String(this.#lines)}A` : ""}${this.#lines ? "" : "\x1b[?25l"}\x1b[0J${lines.join("\n")}\n`);
    this.#lines = lines.length;
  }
  finish(): void {
    if (this.#timer) { clearInterval(this.#timer); this.#timer = undefined; }
    if (this.#interactive && this.#lines) { this.stderr(`\x1b[${String(this.#lines)}A\x1b[0J\x1b[?25h`); this.#lines = 0; }
    this.#run = undefined;
  }
}

type CliWorkflowLaunch = { name: string; args: JsonValue; fn?: WorkflowCatalogFunction; scriptPath?: string };
type ForegroundUpdate = (update: unknown) => void;
type ForegroundAction = Parameters<NonNullable<WorkflowRuntime["host"]>["controlForeground"]>[1];
const incompatibleHost = "The loaded workflow extension does not support CLI lifecycle controls. Update pi-extensible-workflows alongside piewf.";

async function foreground(runtime: WorkflowRuntime, options: WorkflowIo, execute: (signal: AbortSignal, update: ForegroundUpdate) => Promise<unknown>): Promise<number> {
  const host = runtime.host;
  const tty = options.isTTY ?? process.stderr.isTTY;
  const stdin = options.stdin ?? process.stdin;
  const keyboard = host && tty && stdin.isTTY && process.env.TERM !== "dumb";
  const canPause = !options.bundleRecoveryUnsupported;
  const preflight = new AbortController();
  let run: PersistedRun | undefined;
  let id: string | undefined;
  let focus = 0;
  let confirmStop = false;
  let ctrlC = false;
  let interruptRequested = false;
  let pending = Promise.resolve();
  const forceExitPrompt = keyboard ? "Ctrl-C again to force exit" : "Send SIGINT again to force exit";
  const approvalFlag = runtime.services.settingsManager.isProjectTrusted() && hasTrustRequiringProjectResources(options.cwd ?? process.cwd()) ? " --approve" : "";
  const announce = (next: string) => { if (id !== next) { id = next; options.stderr(`Run ID: ${next}\n`); } };
  const width = () => process.stderr.columns || 80;
  const confirmationFits = () => width() > "[Cancel]  Confirm Stop".length;
  const actions = (current: PersistedRun) => {
    if (interruptRequested) return forceExitPrompt;
    if (!["running", "pausing", "paused", "awaiting_input"].includes(current.state)) return "";
    const pausing = current.state === "pausing";
    const labels = confirmStop ? ["Cancel", "Confirm Stop"] : [pausing ? "Cancel pause (P)" : "Pause (P)", "Stop (S)"];
    const choices = labels.map((label, index) => index === focus ? `[${label}]` : label).join("  ");
    if (confirmStop) {
      if (!confirmationFits()) return "Widen terminal to confirm Stop";
      return width() > `Stop permanently? ${choices}`.length ? `Stop permanently? ${choices}` : choices;
    }
    if (!canPause) return "[Stop (S)]";
    if (!pausing) return choices;
    const agents = current.agents.filter((agent) => agent.state === "running").map((agent) => agent.label ?? agent.name);
    const shells = current.activeShells ? [`${String(current.activeShells)} shell`] : [];
    const finishing = [...agents, ...shells, ...(current.activeTools ?? []).map(({ name }) => name)].map((name) => name.replace(/[\p{Cc}\p{Cf}]/gu, " "));
    const controls = width() > `Pausing… ${choices}`.length ? `Pausing… ${choices}` : choices;
    return `${controls}${finishing.length ? ` · Finishing: ${finishing.join(", ")}` : ""}`;
  };
  const progress = new CliProgress(options.stderr, tty, announce, keyboard ? actions : undefined);
  const update = (value: unknown) => {
    if (object(value) && object(value.details) && isPersistedRun(value.details.run)) {
      run = value.details.run;
      progress.update(run);
    }
  };
  const control = (action: ForegroundAction) => {
    if (!host || !run || !["running", "pausing", "paused", "awaiting_input"].includes(run.state)) return;
    const runId = run.id;
    pending = pending.then(() => host.controlForeground(runId, action)).catch((error: unknown) => {
      progress.finish();
      options.stderr(`Error: ${errorText(error)}\n`);
      if (action === "interrupt") options.stderr(`${forceExitPrompt}.\n`);
    });
  };
  const onSignal = () => {
    // Force exit even when the host never saves or publishes the interrupted state.
    if (interruptRequested && run) forceExit(run.id);
    else if (preflight.signal.aborted) { restoreTerminal(); options.forceInterrupt?.(); }
    else if (keyboard && canPause && !ctrlC && run?.state === "running") {
      ctrlC = true;
      confirmStop = false;
      focus = 0;
      control("pause");
    } else onAbort();
  };
  const onAbort = () => {
    if (host && run && ["running", "pausing", "paused", "awaiting_input"].includes(run.state)) {
      if (interruptRequested) return;
      interruptRequested = true;
      control("interrupt");
    } else preflight.abort();
  };
  const onKey = (_text: string, key: Key) => {
    if (key.ctrl && key.name === "c") { onSignal(); return; }
    if (!run || interruptRequested) return;
    if ((canPause || confirmStop) && (key.name === "left" || key.name === "right" || key.name === "up" || key.name === "down" || key.name === "tab")) focus = 1 - focus;
    if (!confirmStop && (key.name === "s" || (key.name === "return" && (!canPause || focus === 1)))) { confirmStop = true; focus = 0; }
    else if (confirmStop && (key.name === "escape" || key.name === "return")) {
      if (key.name === "return" && focus === 1 && confirmationFits()) control("stop");
      confirmStop = false;
      focus = 0;
    } else if (canPause && !confirmStop && (key.name === "return" || key.name === "p")) {
      if (run.state === "pausing") { ctrlC = false; control("cancel-pause"); }
      else control("pause");
      focus = 0;
    }
    progress.render();
  };
  const wasRaw = stdin.isRaw;
  const wasFlowing = stdin.readableFlowing === true;
  const restoreTerminal = () => {
    if (keyboard) { stdin.off("keypress", onKey); stdin.setRawMode(wasRaw); if (!wasFlowing) stdin.pause(); }
    progress.finish();
  };
  function forceExit(runId: string): void {
    try {
      restoreTerminal();
      options.stderr(options.bundleRecoveryUnsupported ? `${bundleRecoveryMessage}\n` : `Resume: piewf resume ${runId}${approvalFlag}\n`);
    } finally { options.forceInterrupt?.(); }
  }
  options.setInterrupt?.(onSignal);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  let output: string | undefined;
  let failure: unknown;
  try {
    if (keyboard) { emitKeypressEvents(stdin); stdin.setRawMode(true); stdin.on("keypress", onKey); stdin.resume(); }
    const result = await execute(preflight.signal, update);
    if (object(result) && typeof result.runId === "string") announce(result.runId);
    if (!object(result) || !jsonValue(result.value)) throw new Error("Workflow returned no result");
    output = `${JSON.stringify(result.value)}\n`;
  } catch (error) { failure = error; }
  finally {
    await pending;
    options.setInterrupt?.(undefined);
    options.signal?.removeEventListener("abort", onAbort);
    restoreTerminal();
  }
  // Progress cleanup can erase stdout when both streams share a terminal.
  if (output !== undefined) { options.write(output); return 0; }
  // Progress may be coalesced or fail before it shows the last state. Read the persisted outcome while we still own the lease.
  const sessionId = runtime.session.sessionManager.getSessionId();
  const final = id ? await new RunStore(options.cwd ?? process.cwd(), sessionId, id).loadStatus().catch(() => run) : undefined;
  if (options.bundleRecoveryUnsupported && final && ["interrupted", "budget_exhausted", "failed"].includes(final.state)) {
    options.stderr(`${bundleRecoveryMessage}\n`);
    if (final.state !== "failed") return 2;
    throw failure;
  }
  if (final?.state === "interrupted") {
    if (final.error?.code === "CHECKPOINT_REQUIRES_UI") throw failure;
    options.stderr(`Run ${final.id} ${final.interruptionReason === "pause" ? "paused" : "interrupted"}.\nResume: piewf resume ${final.id}${approvalFlag}\n`);
    return 2;
  }
  if (final?.state === "budget_exhausted") {
    options.stderr(`Run ${final.id} exhausted its budget. Raise or remove the exhausted limits:\npiewf resume ${final.id}${approvalFlag} --budget '<json>' --approve-budget\n`);
    return 2;
  }
  if (final?.state === "stopped") {
    options.stderr(`Run ${final.id} stopped and cannot be resumed or retried.\n`);
    return 1;
  }
  if (final?.state === "failed") options.stderr(`Retry: piewf retry ${final.id}${approvalFlag}\n`);
  throw failure;
}

async function invokeWorkflow(launch: CliWorkflowLaunch, runtime: WorkflowRuntime, options: WorkflowIo, context: unknown): Promise<number> {
  if (launch.fn && (!object(launch.args) || !Value.Check(launch.fn.input, launch.args))) throw new Error(`Invalid input for ${launch.fn.name}`);
  if (!launch.fn && launch.scriptPath === undefined) throw new Error("Workflow launch has no source");
  return foreground(runtime, options, async (signal, update) => {
    const params = launch.scriptPath === undefined
      ? { name: launch.name, script: `return await ${launch.fn?.name ?? launch.name}(args);`, args: launch.args, foreground: true }
      : { name: launch.name, scriptPath: launch.scriptPath, args: launch.args, foreground: true };
    const result: unknown = await runtime.workflowTool.execute(randomUUID(), params, signal, update, context);
    if (!isHeadlessWorkflowResult(result)) throw new Error("Workflow returned an invalid result");
    if (object(result.details) && has(result.details, "value")) return result.details;
    const first = result.content[0];
    if (!first || first.type !== "text") throw new Error("Workflow returned no result");
    try { return { value: parseJsonInput(first.text) }; } catch { throw new Error("Workflow returned invalid JSON"); }
  });
}

async function createWorkflowContext(runtime: WorkflowRuntime, options: WorkflowIo): Promise<unknown> {
  const native = runtime.session.extensionRunner.createContext();
  const model = runtime.session.model;
  const sessionManager = runtime.session.sessionManager;
  const modelRegistry = { getAll: () => availableModelInfo(runtime.services), getAvailable: () => availableModelInfo(runtime.services, true) };
  return { ...native, cwd: options.cwd ?? process.cwd(), mode: "print" as const, hasUI: false, ...(model ? { model } : {}), modelRegistry, sessionManager, isProjectTrusted: () => runtime.services.settingsManager.isProjectTrusted(), ui: { select: async () => undefined, confirm: async () => false, input: async () => undefined, notify: () => {}, onTerminalInput: () => () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {}, setWorkingIndicator: () => {}, setHiddenThinkingLabel: () => {}, setWidget: () => {}, setFooter: () => {}, setHeader: () => {}, setTitle: () => {}, custom: async () => undefined, pasteToEditor: () => {}, setEditorText: () => {}, getEditorText: () => "", editor: async () => undefined, addAutocompleteProvider: () => {} }, headless: true, extensionLoadErrors: [...runtime.loadErrors], loadedExtensionPaths: [...runtime.loadedPaths] };
}

async function shutdownWorkflowRuntime(handlers: readonly ShutdownHandler[], context: unknown): Promise<void> {
  for (const handler of handlers) {
    try { await handler({ type: "session_shutdown", reason: "quit" }, context); } catch { /* Shutdown is best effort. */ }
  }
}

async function withWorkflowRuntime<T>(options: WorkflowIo, action: (runtime: WorkflowRuntime, context: unknown) => Promise<T>): Promise<T> {
  const shutdownHandlers: ShutdownHandler[] = [];
  let context: unknown = { cwd: options.cwd ?? process.cwd(), mode: "print", hasUI: false, headless: true };
  try {
    const runtime = await createWorkflowRuntime(options, shutdownHandlers);
    context = await createWorkflowContext(runtime, options);
    return await action(runtime, context);
  } finally {
    await shutdownWorkflowRuntime(shutdownHandlers, context);
  }
}

async function runWorkflowCli(rawArgs: readonly string[], options: WorkflowIo): Promise<number> {
  const parsed = stripTrustOptions(rawArgs);
  const args = parsed.args;
  if (!args.length || args[0] === "--help" || args[0] === "-h") { options.write(workflowUsage()); return args.length ? 0 : 1; }
  const runtimeOptions = { ...options, ...(parsed.trustOverride !== undefined ? { trustOverride: parsed.trustOverride } : {}) };
  const scriptMode = args[0] === "--script" || args[0]?.startsWith("--script=") || args[0]?.startsWith("--") && args.some((arg) => arg === "--script" || arg.startsWith("--script="));
  if (scriptMode) {
    const script = parseScriptWorkflowCliArgs(args);
    if (script.help) { options.write(scriptWorkflowUsage()); return 0; }
    return withWorkflowRuntime(runtimeOptions, async (runtime, context) => {
      return invokeWorkflow({ name: script.name, scriptPath: script.scriptPath, args: script.args }, runtime, options, context);
    });
  }
  const name = requiredArg(args, 0);
  return withWorkflowRuntime(runtimeOptions, async (runtime, context) => {
    const delimiter = args.indexOf("--");
    const help = args.slice(1, delimiter < 0 ? undefined : delimiter).some((arg) => arg === "--help" || arg === "-h");
    const fn = runtime.catalog.functions.find((candidate) => candidate.name === name);
    if (!fn) throw new Error(`Unknown workflow function: ${name}`);
    if (help) { options.write(formatWorkflowCliHelp(fn, "piewf", options.bundleRecoveryUnsupported)); return 0; }
    const input = parseWorkflowCliArgs(fn.input, args.slice(1));
    return invokeWorkflow({ name: fn.name, fn, args: input }, runtime, options, context);
  });
}

async function recoverWorkflowCli(action: "retry" | "resume", rawArgs: readonly string[], options: WorkflowIo): Promise<number> {
  const { args, trustOverride } = stripTrustOptions(rawArgs);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { options.write(recoveryUsage(action)); return 0; }
  let runId: string | undefined;
  let budget: JsonValue | undefined;
  let approveBudget = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = requiredArg(args, index);
    if (action === "resume" && arg === "--approve-budget") approveBudget = true;
    else if (action === "resume" && (arg === "--budget" || arg.startsWith("--budget=")) && budget === undefined) {
      const raw = arg === "--budget" ? args[++index] : arg.slice("--budget=".length);
      if (!raw) throw new Error("Missing JSON budget patch after --budget");
      budget = parseJsonInput(raw);
    } else if (!runId && arg && !arg.startsWith("-")) runId = arg;
    else throw new Error(`Unexpected argument: ${arg}; see piewf ${action} --help`);
  }
  if (!runId) throw new Error(`Missing run ID; see piewf ${action} --help`);
  const id = runId;
  const cwd = options.cwd ?? process.cwd();
  const sessions: string[] = [];
  for (const candidate of await listPersistedSessionIds(cwd)) {
    if ((await listRunIds(cwd, candidate, homedir(), false)).includes(id)) sessions.push(candidate);
  }
  if (sessions.length !== 1) throw new Error(sessions.length ? `Workflow run ${id} is ambiguous in ${cwd}` : `Workflow run ${id} was not found under ${cwd}; use the original project directory`);
  const sessionId = requiredArg(sessions, 0);
  const source = new RunStore(cwd, sessionId, id);
  const { snapshot } = await source.load();
  const requiresTrust = hasTrustRequiringProjectResources(cwd);
  const validate = async (trusted: boolean) => {
    const { state } = await source.loadStatus();
    const approval = snapshot.projectTrusted && requiresTrust ? " --approve" : "";
    if (state === "completed" || state === "stopped") throw new Error(`Run ${id} is ${state} and cannot be resumed or retried; launch a new run`);
    if (action === "resume" && state === "failed") throw new Error(`Run ${id} failed. Use piewf retry ${id}${approval}`);
    if (action === "retry" && state !== "failed") throw new Error(`Run ${id} is ${state}; only failed runs can be retried. Use piewf resume ${id}${approval}`);
    if (snapshot.projectTrusted === false && trustOverride === true) throw new Error("The original run did not allow project resources. Recover without --approve.");
    if (snapshot.projectTrusted === undefined && requiresTrust) {
      const message = "The original run's project approval was not recorded. Recover without --approve, or launch a new run if it needs project resources.";
      if (trustOverride === true) throw new Error(message);
      options.stderr(`${message}\n`);
    }
    if (approval && !trusted) throw new Error(`This run needs fresh project approval. Use piewf ${action} ${id} --approve if you trust this project.`);
  };
  // Older saves have no recorded approval. Do not let current settings or flags grant it during adoption.
  return withWorkflowRuntime({ ...options, adoption: { sessionId, validate, projectTrusted: snapshot.projectTrusted === true }, ...(trustOverride !== undefined ? { trustOverride } : {}) }, async (runtime, context) => {
    const summary = await source.loadSummary();
    const completed = new Set(summary.replayablePaths);
    const remaining = summary.incompletePaths.filter((path) => !completed.has(path));
    options.stderr(`${action === "retry" ? "Retrying" : "Resuming"} run ${id} (adopted original session ${sessionId}): ${String(completed.size)} completed, ${String(remaining.length)} known remaining operations.\n`);
    const host = runtime.host;
    const retryTool = runtime.retryTool;
    if (!host) throw new Error(incompatibleHost);
    return foreground(runtime, options, async (signal, update) => {
      if (signal.aborted) throw new Error("Workflow recovery cancelled");
      if (action === "resume") return host.resumeHeadless(id, context, signal, budget, approveBudget, update);
      if (!retryTool) throw new Error(incompatibleHost);
      const result = await retryTool.execute(randomUUID(), { runId: id, foreground: true }, signal, update, context);
      return result.details;
    });
  });
}

async function exportWorkflowCli(rawArgs: readonly string[], options: WorkflowIo): Promise<number> {
  const parsed = stripTrustOptions(rawArgs);
  const args = parsed.args;
  if (args.includes("--bundle")) return bundleWorkflowCli(args.filter((arg) => arg !== "--bundle"), { ...options, ...(parsed.trustOverride !== undefined ? { trustOverride: parsed.trustOverride } : {}) });
  if (!args.length || args[0] === "--help" || args[0] === "-h") { options.write(exportUsage()); return args.length ? 0 : 1; }
  const workflowName = requiredArg(args, 0);
  return withWorkflowRuntime({ ...options, ...(parsed.trustOverride !== undefined ? { trustOverride: parsed.trustOverride } : {}) }, async (runtime) => {
    let name: string | undefined;
    let output: string | undefined;
    let force = false;
    for (let index = 1; index < args.length; index += 1) {
      const arg = requiredArg(args, index);
      if (arg === "--force") { force = true; continue; }
      const equals = arg.indexOf("=");
      const option = equals >= 0 ? arg.slice(0, equals) : arg;
      if (option === "--name" || option === "--output") {
        const value = equals >= 0 ? arg.slice(equals + 1) : args[++index];
        if (!value) throw new Error(`Missing value for ${option}`);
        if (option === "--name") name = value; else output = value;
        continue;
      }
      if (arg === "--help" || arg === "-h") { options.write(exportUsage()); return 0; }
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!runtime.catalog.functions.some((candidate) => candidate.name === workflowName)) throw new Error(`Unknown workflow function: ${workflowName}`);
    const command = commandName(name ?? kebabCase(workflowName));
    if (!command) throw new Error("Command name must be a non-empty name without path separators");
    const destination = output ? output : join(homedir(), ".local", "bin", command);
    writeLauncher(destination, workflowName, force);
    if (!output) {
      const binDir = join(homedir(), ".local", "bin");
      const pathEntries = (process.env.PATH ?? "").split(":").filter(Boolean);
      if (!pathEntries.some((entry) => sameFilesystemPath(entry, binDir))) options.stderr(`Warning: ${binDir} is not in PATH\n`);
    }
    options.write(`Exported ${destination}\n`);
    return 0;
  });
}

async function bundleWorkflowCli(rawArgs: readonly string[], options: WorkflowIo): Promise<number> {
  const parsed = stripTrustOptions(rawArgs);
  const args = parsed.args;
  if (!args.length || args[0] === "--help" || args[0] === "-h") { options.write(bundleUsage()); return args.length ? 0 : 1; }
  const workflowName = requiredArg(args, 0);
  return withWorkflowRuntime({ ...options, ...(parsed.trustOverride !== undefined ? { trustOverride: parsed.trustOverride } : {}) }, async (runtime) => {
    let name: string | undefined;
    let output: string | undefined;
    let force = false;
    const requirements = { aliases: [] as string[], tools: [] as string[], commands: [] as string[], environment: [] as string[] };
    const resources = { extensions: [] as string[], skills: [] as string[], static: [] as string[], dependencies: [] as string[] };
    for (let index = 1; index < args.length; index += 1) {
      const arg = requiredArg(args, index);
      if (arg === "--force") { force = true; continue; }
      const equals = arg.indexOf("=");
      const option = equals >= 0 ? arg.slice(0, equals) : arg;
      const requirementOptions = { "--alias": "aliases", "--tool": "tools", "--command": "commands", "--environment": "environment" } as const;
      const resourceOptions = { "--extension": "extensions", "--skill": "skills", "--resource": "static", "--dependency": "dependencies" } as const;
      if (option === "--name" || option === "--output" || typedOptionKey(requirementOptions, option) || typedOptionKey(resourceOptions, option)) {
        const value = equals >= 0 ? arg.slice(equals + 1) : args[++index];
        if (!value) throw new Error(`Missing value for ${option}`);
        if (option === "--name") name = value;
        else if (option === "--output") output = value;
        else if (typedOptionKey(requirementOptions, option)) requirements[requirementOptions[option]].push(value);
        else if (typedOptionKey(resourceOptions, option)) resources[resourceOptions[option]].push(value);
        continue;
      }
      if (arg === "--help" || arg === "-h") { options.write(bundleUsage()); return 0; }
      throw new Error(`Unknown option: ${arg}`);
    }
    const fn = runtime.catalog.functions.find((candidate) => candidate.name === workflowName);
    if (!fn) throw new Error(`Unknown workflow function: ${workflowName}`);
    const source = registeredWorkflowFunctionSources()[workflowName];
    if (!source) throw new Error(`Workflow ${workflowName} is not exportable; add \`source: import.meta.url\` to extension ${fn.headline}`);
    const command = commandName(name ?? kebabCase(workflowName));
    if (!command) throw new Error("Command name must be a non-empty name without path separators");
    const destination = output ?? join(homedir(), ".local", "share", "pi-extensible-workflows", "bundles", command);
    const aliasTargets = Object.fromEntries(requirements.aliases.flatMap((name) => {
      const target = runtime.catalog.modelAliases?.[name];
      return typeof target === "string" ? [[name, target]] : [];
    }));
    const selectedResources = Object.values(resources).some((entries) => entries.length) ? resources : undefined;
    await writePortableWorkflowBundle({ destination, command, workflow: fn, source: { module: source.module, export: source.export }, dependencies: source.dependencies, requirements, aliasTargets, ...(selectedResources ? { resources: selectedResources } : {}), piVersion: portablePiVersion(), engineVersion: portableEngineVersion(), force });
    options.write(`Bundled ${workflowName} at ${destination}\n`);
    options.write(`Run ${join(destination, command)} setup before launching the workflow.\n`);
    return 0;
  });
}

export async function runCli(args: readonly string[], options: CliOptions = {}, write: (text: string) => void = (text) => { process.stdout.write(text); }): Promise<number> {
  const stderr = options.stderr ?? ((text: string) => { process.stderr.write(text); });
  if (args[0] === "--version" || args[0] === "-v") { write(`${cliVersion()}\n`); return 0; }
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") { write(topLevelUsage()); return 0; }
  if (args[0] === "doctor" && args[1] !== "cleanup") {
    if (args.slice(1).some((arg) => arg === "--help" || arg === "-h")) { write(doctorUsage()); return 0; }
    try {
      const { json, ...parsed } = parseDoctorArgs(args.slice(1));
      const report = await doctor({ ...options, ...parsed });
      write(json ? `${JSON.stringify(report)}\n` : formatDoctorReport(report));
      return doctorExitCode(report);
    } catch (error) { stderr(`Error: ${errorText(error)}\n`); return 1; }
  }
  if (args[0] === "doctor" && args[1] === "cleanup") {
    if (args.slice(2).some((arg) => arg === "--help" || arg === "-h")) { write(doctorCleanupUsage()); return 0; }
    try {
      const parsed = parseDoctorCleanupArgs(args.slice(2));
      const cleanupOptions: DoctorCleanupOptions = { ...parsed, ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) };
      const report = await doctorCleanup(cleanupOptions);
      write(formatDoctorCleanupReport(report));
      return doctorCleanupExitCode(report);
    } catch (error) { stderr(`Error: ${errorText(error)}\n`); return 1; }
  }
  if (args[0] === "inspect") {
    if (args.slice(1).some((arg) => arg === "--help" || arg === "-h")) { write(inspectUsage()); return 0; }
    try {
      const parsed = parseInspectArgs(args.slice(1));
      if (options.inspect) await options.inspect(parsed.sessionId, parsed.mode, parsed.failedOnly);
      else await runSessionInspector(parsed.sessionId, parsed.mode, options.cwd ?? process.cwd(), undefined, write, parsed.failedOnly);
      return 0;
    }
    catch (error) { write(`Error: ${errorText(error)}\n`); return 1; }
  }
  if (args[0] === "transcript") {
    if (args.slice(1).some((arg) => arg === "--help" || arg === "-h")) { write(transcriptUsage()); return 0; }
    if (args.length !== 2) { stderr(transcriptUsage()); return 1; }
    try {
      const transcript = requiredArg(args, 1);
      if (options.transcript) await options.transcript(transcript);
      else write(`${transcriptFileLines(transcript).join("\n")}\n`);
      return 0;
    } catch (error) { write(`Error: ${errorText(error)}\n`); return 1; }
  }
  if (args[0] === "share") {
    if (args.length !== 2 || args[1] === "--help" || args[1] === "-h") {
      write(shareUsage());
      return args.some((arg) => arg === "--help" || arg === "-h") ? 0 : 1;
    }
    try {
      const runId = requiredArg(args, 1);
      const cwd = options.cwd ?? process.cwd();
      let sessionId: string | undefined;
      for (const candidate of await listPersistedSessionIds(cwd)) {
        if ((await listRunIds(cwd, candidate, homedir(), false)).includes(runId)) { sessionId = candidate; break; }
      }
      if (!sessionId) { stderr(`Error: workflow run ${runId} was not found under ${cwd}\n`); return 1; }
      const result = await shareTrajectoryRun({ cwd, sessionId, runId });
      write(`Share URL: ${result.shareUrl}\nGist: ${result.gistUrl}\nSecret gist: anyone with the link can read the full report.\n`);
      return 0;
    } catch (error) { stderr(`Error: ${errorText(error)}\n`); return 1; }
  }
  if (args[0] === "bundle" || args[0] === "run" || args[0] === "export" || args[0] === "retry" || args[0] === "resume") {
    let interrupt: (() => void) | undefined;
    const earlySignal = new AbortController();
    let signalled = false;
    const forceInterrupt = () => { process.off("SIGINT", onSignal); process.kill(process.pid, "SIGINT"); };
    const onSignal = () => {
      if (interrupt) { interrupt(); return; }
      if (signalled) { forceInterrupt(); return; }
      signalled = true;
      earlySignal.abort();
    };
    const foregroundCommand = args[0] === "run" || args[0] === "resume" || args[0] === "retry";
    if (foregroundCommand) process.on("SIGINT", onSignal);
    try {
      const workflowOptions: WorkflowIo = { write, stderr, ...(options.bundleRecoveryUnsupported ? { bundleRecoveryUnsupported: true } : {}), ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), ...(options.agentDir !== undefined ? { agentDir: options.agentDir } : {}), signal: options.signal ? AbortSignal.any([options.signal, earlySignal.signal]) : earlySignal.signal, setInterrupt: (handler) => { interrupt = handler; }, forceInterrupt, ...(options.stdin ? { stdin: options.stdin } : {}), ...(options.trustOverride !== undefined ? { trustOverride: options.trustOverride } : {}), ...(options.isTTY !== undefined ? { isTTY: options.isTTY } : {}), ...(options.skillPaths?.length ? { skillPaths: [...options.skillPaths] } : {}) };
      if (args[0] === "retry" || args[0] === "resume") return await recoverWorkflowCli(args[0], args.slice(1), workflowOptions);
      if (args[0] === "bundle") return await bundleWorkflowCli(args.slice(1), workflowOptions);
      return args[0] === "run" ? await runWorkflowCli(args.slice(1), workflowOptions) : await exportWorkflowCli(args.slice(1), workflowOptions);
    } catch (error) { stderr(`Error: ${errorText(error)}\n`); return 1; }
    finally { if (foregroundCommand) process.off("SIGINT", onSignal); }
  }
  if (args[0] !== undefined) stderr(`Unknown command: ${args[0]}\n`);
  stderr(topLevelUsage());
  return 1;
}

if (process.argv[1] && sameFilesystemPath(fileURLToPath(import.meta.url), process.argv[1])) {
  const args = process.argv.slice(2);
  process.exitCode = await runCli(args);
  if (["run", "resume", "retry"].includes(args[0] ?? "")) {
    // The host has shut down and released its lease. Do not stay alive for timers or sockets
    // left behind by a registered function that ignored cancellation.
    await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => { stream.write("", () => { resolve(); }); })));
    process.exit(process.exitCode);
  }
}
