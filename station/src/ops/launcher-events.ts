// What the launcher did to recover while no station could say it (a Node or the front killed as hung, a crash, a
// handover given up): pion/launcher/launcher/src/lifecycle.pion keeps each as a JSON line in
// <data>/run/launcher-events.jsonl, and the station that comes up next says each in its log (so the log upload carries
// it, src/ops/log-export.ts). It takes the file by a rename (`launcher-events.<pid>.jsonl`), as the launcher may write
// the next meanwhile, and the file goes only once what it says is kept for the cloud (`LogExport.sayKept`): one taken by
// a process that ended before that is said by the next. Each line carries `event`, a hash of its own text, the same
// however often it is said. The Pion station does the same (pion/station-host/host_main/src/launcher_events.pion).
//
// So is what ended a Node station by a fatal error (an exception nobody caught, a rejection nobody handled, the
// station's fiber ending by itself): the launcher sees only that it exited with 1, and the log's upload (every 5 s) has
// no time to send the error's line before the process ends. `recordNodeCrash` keeps the first in
// <data>/run/node-crash.json as the process ends, and the next station says it once (`reportNodeCrash`).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { link, readdir, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Cause, Exit } from "effect";
import { wall } from "./fibers.ts";
import { type LogExport, stationLog } from "./log-export.ts";
import type { Level, Line } from "./log.ts";

export type LauncherEventLevel = "error" | "warn";
export type LauncherEvent = { level: LauncherEventLevel; kind: string; fields: Record<string, unknown> };

/// The fields said of an event: the launcher's numbers and words of its own (no path, nothing a person wrote).
const FIELDS = ["kind", "at", "pid", "version", "how", "uptimeMs", "startMs", "taken", "failures", "heartbeatTimeoutMs", "misses", "probeMs", "retries", "reason", "exitTimeoutMs", "healthAgeMs", "rssBytes", "openFds", "heldMaxMs", "front", "presenceOnline", "relayConflict", "procState", "wchan", "pcpu", "threads", "kernelStack", "mainStack", "engine", "delayMs", "pionVersion", "fallbackEngine", "fallbackPionVersion", "stalls", "step"];
const ERRORS = new Set(["node_hung_killed", "node_crashed", "front_hung_killed", "mesh_unready_recover"]);

/// One line of the file: its level, kind and fields; null for one that is not an event.
export function launcherEventOf(line: string): LauncherEvent | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (event === null || typeof event !== "object" || Array.isArray(event)) return null;
  const e = event as Record<string, unknown>;
  if (typeof e.kind !== "string" || e.kind === "") return null;
  const fields: Record<string, unknown> = {};
  for (const name of FIELDS) if (e[name] !== undefined) fields[name] = e[name];
  const level = e.level === "error" || e.level === "warn" ? e.level : ERRORS.has(e.kind) ? "error" : "warn";
  return { level, kind: e.kind, fields };
}

/// What says two lines are of the same event.
const eventId = (text: string) => createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);

/// Gives `say` the text of each `<stem><ext>` in run/, one taken before first. What it answers true to is removed.
async function eachLeft(data: string, stem: string, ext: string, say: (text: string) => Promise<boolean>): Promise<void> {
  const run = join(data, "run");
  const tell = async (name: string) => {
    const text = await readFile(join(run, name), "utf8").catch(() => null);
    if (text === null || !(await say(text))) return false;
    await unlink(join(run, name)).catch(() => {});
    return true;
  };
  const isTaken = (name: string) => name.startsWith(`${stem}.`) && name.endsWith(ext) && /^\d+$/.test(name.slice(stem.length + 1, -ext.length));
  const taken = `${stem}.${process.pid}${ext}`;
  let held = false;
  for (const name of await readdir(run).catch(() => [])) {
    // (whether its process still runs is not asked: said twice at worst, and written to the same file)
    if (isTaken(name) && !(await tell(name)) && name === taken) held = true;
  }
  // (never over one this process's number holds already)
  if (held) return;
  try {
    await rename(join(run, stem + ext), join(run, taken));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  // (kept nowhere: put back where nothing new is, so no start leaves one more)
  if (!(await tell(taken))) await link(join(run, taken), join(run, stem + ext)).then(() => unlink(join(run, taken))).catch(() => {});
}

/// Gives `say` the events of each file the launcher left, with the file's text: true once they are kept. How many.
export async function reportLauncherEvents(data: string, say: (events: LauncherEvent[], raw: string) => Promise<boolean>): Promise<number> {
  let n = 0;
  await eachLeft(data, "launcher-events", ".jsonl", async (raw) => {
    const events: LauncherEvent[] = [];
    for (const line of raw.split("\n")) {
      const event = launcherEventOf(line);
      if (event !== null) events.push({ ...event, fields: { ...event.fields, event: eventId(line) } });
    }
    n += events.length;
    return events.length === 0 || say(events, raw);
  });
  return n;
}

const CRASH = "node-crash";
/// The fields said of a crash: when, which process and version, how it ended (`uncaughtException`,
/// `unhandledRejection`, `fiberExit`) and the error's own words (its stack).
const CRASH_FIELDS = ["at", "pid", "version", "origin", "error"] as const;
/// The most of an error kept, in characters.
const CRASH_ERROR_MAX = 4_000;

/// How the station's fiber ended, as said of it: a defect's or a failure's own words with their stack, which
/// `String(exit)` leaves out (`Die(Error: database is locked)`, never where it was thrown), at most CRASH_ERROR_MAX.
export function exitWords(exit: Exit.Exit<unknown, unknown>): string {
  let words: string;
  try {
    words = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : String(exit);
  } catch {
    words = String(exit);
  }
  return words.slice(0, CRASH_ERROR_MAX);
}

export type NodeCrash = { origin: string; error: string; version: string; pid?: number; at?: number };

/// Keeps what ends this process for the next station to say. On the way out, so synchronous, and never throws.
export function recordNodeCrash(data: string, crash: NodeCrash): void {
  try {
    const payload = { at: crash.at ?? wall.now(), pid: crash.pid ?? process.pid, version: crash.version, origin: crash.origin, error: crash.error.slice(0, CRASH_ERROR_MAX) };
    mkdirSync(join(data, "run"), { recursive: true }); // sync: process is exiting on fatal error
    writeFileSync(join(data, "run", `${CRASH}.json`), `${JSON.stringify(payload)}\n`, { mode: 0o600 }); // sync: process is exiting on fatal error
  } catch {
    // nothing more can be done on the way out
  }
}

/// The file's crash: its own fields; null for one that is not a crash.
export function nodeCrashOf(text: string): Record<string, unknown> | null {
  let crash: unknown;
  try {
    crash = JSON.parse(text);
  } catch {
    return null;
  }
  if (crash === null || typeof crash !== "object" || Array.isArray(crash)) return null;
  const e = crash as Record<string, unknown>;
  if (typeof e.origin !== "string" || e.origin === "" || typeof e.error !== "string" || e.error === "") return null;
  const fields: Record<string, unknown> = {};
  for (const name of CRASH_FIELDS) if (e[name] !== undefined) fields[name] = e[name];
  return fields;
}

/// Gives `say` each crash left, with the file's text: true once it is kept. Whether there was one.
export async function reportNodeCrash(data: string, say: (fields: Record<string, unknown>, raw: string) => Promise<boolean>): Promise<boolean> {
  let any = false;
  await eachLeft(data, CRASH, ".json", async (raw) => {
    const fields = nodeCrashOf(raw);
    if (fields === null) return true;
    any = true;
    return say({ ...fields, event: eventId(raw) }, raw);
  });
  return any;
}

/// As a station starts: what the launcher did while none was up, and what ended the process before.
export async function sayWhatWasLeft(data: string, to: LogExport = stationLog): Promise<void> {
  const line = (level: Level, at: string, message: string, fields: Line["fields"]): Line => ({ ms: wall.now(), level, at, message, fields });
  const madeAt = (fields: Line["fields"]) => (typeof fields.at === "number" && Number.isFinite(fields.at) ? fields.at : 0);
  await reportLauncherEvents(data, (events, raw) => to.sayKept(events.map((e) => line(e.level === "error" ? "ERROR" : "WARN", "launcher", e.kind, e.fields)), raw, madeAt(events[0]!.fields)));
  await reportNodeCrash(data, (fields, raw) => to.sayKept([line("ERROR", "station", "previous process ended with fatal error", fields)], raw, madeAt(fields)));
}
