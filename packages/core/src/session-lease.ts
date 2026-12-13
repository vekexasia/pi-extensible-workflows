import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, uptime } from "node:os";
import { join } from "node:path";
import { WorkflowError } from "./types.js";
import { isNodeError } from "./utils.js";
import { decodeSessionOwner, type SessionOwner } from "./decoders.js";
import { json } from "./io.js";
import { runsDirectory } from "./paths.js";

const SESSION_OWNER_FILE = "owner.json";
const SESSION_OWNER_WRITE_GRACE_MS = 30_000;
const RUN_CREATE_TEMP = /^\.([a-zA-Z0-9._-]+)\.(\d+)\.[0-9a-f-]+\.tmp$/;

const START_MARGIN_MS = 60_000;
let clockTicks: number | undefined;

function clockTickRate(): number {
  if (clockTicks !== undefined) return clockTicks;
  try {
    const rate = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
    clockTicks = Number.isInteger(rate) && rate > 0 ? rate : 100;
  } catch { clockTicks = 100; }
  return clockTicks;
}

// Process start in epoch ms from /proc/<pid>/stat field 22; undefined when unreadable or unparsable.
async function linuxProcessStart(pid: number, procRoot: string): Promise<number | undefined> {
  try {
    const text = await readFile(join(procRoot, String(pid), "stat"), "utf8");
    // Field 2 (command name) may contain spaces and parentheses, so count fields after the last ")".
    const close = text.lastIndexOf(")");
    const ticks = close < 0 ? Number.NaN : Number(text.slice(close + 2).split(" ")[19]);
    const btime = /^btime (\d+)$/m.exec(await readFile(join(procRoot, "stat"), "utf8"))?.[1];
    if (btime === undefined || !Number.isInteger(ticks) || ticks < 0) return undefined;
    return Number(btime) * 1000 + (ticks / clockTickRate()) * 1000;
  } catch { return undefined; }
}

// The /proc/<pid> ctime is not a start time: procfs rebuilds the inode after cache reclaim.
// A live owner never starts after its stamp; a reused pid starts later.
export async function processAlive(pid: number, startedAt?: number, procRoot = "/proc"): Promise<boolean> {
  //NOTE: check before signalling: a pid reused by another user may return EPERM. Within one boot it still counts as alive.
  if (process.platform !== "linux" && startedAt !== undefined && startedAt + START_MARGIN_MS < Date.now() - uptime() * 1000) return false;
  try { process.kill(pid, 0); } catch (error) { return !isNodeError(error, "ESRCH"); }
  if (startedAt === undefined || process.platform !== "linux") return true;
  const start = await linuxProcessStart(pid, procRoot);
  if (start !== undefined) return start <= startedAt + START_MARGIN_MS;
  try { process.kill(pid, 0); } catch (error) { return !isNodeError(error, "ESRCH"); }
  return true;
}
export async function hasLiveSessionLease(cwd: string, sessionId: string, home = homedir()): Promise<boolean> {
  const path = join(runsDirectory(cwd, sessionId, home), SESSION_OWNER_FILE);
  let owner: unknown;
  try { owner = await json(path); }
  catch (error) { if (isNodeError(error, "ENOENT")) return false; throw error; }
  const candidate = decodeSessionOwner(owner);
  if (!candidate) throw new WorkflowError("RUN_OWNED", `Pi session ${sessionId} has an invalid ownership lease`);
  return processAlive(candidate.pid, candidate.startedAt);
}

async function cleanupRunTemps(directory: string, entries: readonly { name: string; isDirectory(): boolean }[]): Promise<void> {
  await Promise.all(entries.map(async (entry) => {
    const match = entry.isDirectory() ? RUN_CREATE_TEMP.exec(entry.name) : undefined;
    const pid = match?.[2] ? Number(match[2]) : undefined;
    if (pid && !await processAlive(pid)) await rm(join(directory, entry.name), { recursive: true, force: true });
  }));
}

export class SessionLease {
  #released = false;
  constructor(readonly path: string, readonly token: string) {}
  get active(): boolean { return !this.#released; }
  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    try {
      const owner = decodeSessionOwner(await json(this.path));
      if (owner?.token === this.token) await rm(this.path, { force: true });
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) throw error;
    }
  }
}

function decodeOwnerText(text: string): SessionOwner | undefined {
  try { return decodeSessionOwner(JSON.parse(text)); } catch { return undefined; }
}
function ownerKey(text: string): string { return createHash("sha256").update(text).digest("hex"); }

export async function acquireSessionLease(cwd: string, sessionId: string, home = homedir()): Promise<SessionLease> {
  const directory = runsDirectory(cwd, sessionId, home);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, SESSION_OWNER_FILE);
  const token = randomUUID();
  const candidate = join(directory, `.owner-${String(process.pid)}-${token}.tmp`);
  const owner: SessionOwner = { pid: process.pid, token, startedAt: Date.now() };
  const owned = (pid: number) => new WorkflowError("RUN_OWNED", `Pi session ${sessionId} is already owned by process ${String(pid)}`);
  const readOwner = (file: string) => readFile(file, "utf8").catch((error: unknown) => { if (!isNodeError(error, "ENOENT")) throw error; return undefined; });
  await writeFile(candidate, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: 0o600 });
  try {
    for (;;) {
      try { await link(candidate, path); break; }
      catch (error) { if (!isNodeError(error, "EEXIST")) throw error; }
      const existing = await readOwner(path);
      if (existing === undefined) continue;
      const current = decodeOwnerText(existing);
      if (current && await processAlive(current.pid, current.startedAt)) throw owned(current.pid);
      if (!current) {
        const age = await stat(path).then((value) => Date.now() - value.mtimeMs, (error: unknown) => { if (!isNodeError(error, "ENOENT")) throw error; return undefined; });
        if (age === undefined) continue;
        if (age < SESSION_OWNER_WRITE_GRACE_MS) throw new WorkflowError("RUN_OWNED", `Pi session ${sessionId} has an active ownership lease`);
      }
      // Elect one reclaimer per observed owner. A dead reclaimer has its own exclusive successor
      // claim, so even a crash during takeover is recoverable. The owner file is never moved aside:
      // contenders see either the old, dead owner or the new owner, with no unlocked window.
      const prefix = join(directory, `.reclaim-${ownerKey(existing)}`);
      let claim = prefix;
      for (;;) {
        try { await link(candidate, claim); break; }
        catch (error) { if (!isNodeError(error, "EEXIST")) throw error; }
        const previous = await readOwner(claim);
        if (previous === undefined) continue;
        const reclaimer = decodeOwnerText(previous);
        if (!reclaimer) throw new WorkflowError("RUN_OWNED", `Pi session ${sessionId} has an invalid reclamation lease`);
        if (await processAlive(reclaimer.pid, reclaimer.startedAt)) throw owned(reclaimer.pid);
        claim = `${prefix}-${ownerKey(previous)}`;
      }
      try {
        if (await readOwner(path) !== existing) continue;
        await rename(candidate, path);
        break;
      } finally { await rm(claim, { force: true }).catch(() => undefined); }
    }
    // Old claim files can survive a crash between replacing the owner and releasing the claim.
    // They are harmless once the owner's generation changes and can be removed by its new owner.
    await readdir(directory).then((entries) => Promise.all(entries.filter((name) => /^\.reclaim-[0-9a-f]{64}(?:-[0-9a-f]{64})?$/.test(name)).map((name) => rm(join(directory, name), { force: true })))).catch(() => undefined);
    return new SessionLease(path, token);
  } finally { await rm(candidate, { force: true }).catch(() => undefined); }
}

export async function listRunIds(cwd: string, sessionId: string, home = homedir(), cleanTemps = true): Promise<string[]> {
  const directory = runsDirectory(cwd, sessionId, home);
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    if (cleanTemps) await cleanupRunTemps(directory, entries);
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map(({ name }) => name);
  }
  catch (error) { if (isNodeError(error, "ENOENT")) return []; throw error; }
}
