// The station's log, sent to still.fail: what is wrong between stations, or between a station and
// still.fail cloud, is found from our side without asking anyone for their log file. On unless the station's config
// turns it off (`telemetry.logs: false`), read for every batch so turning it off stops it at once. Each line goes
// scrubbed: no home directories, emails, things shaped like keys or tokens, or quoted text, and fields that can carry
// what people wrote (a notice's text, a job's or skill's name) not at all. Batched every few seconds as OpenTelemetry
// logs to the control plane (still.fail cloud's `/v1/telemetry/logs`, signed with the station's key; the cloud passes
// them on to Google Cloud). A batch that cannot get there waits for the next round: what goes wrong between a station and
// still.fail cloud is said most while the way there is broken (2026-11-03: a station's 43 minutes without a presence
// socket left no line of why). One the cloud refuses is dropped, and lines past what is kept waiting are counted, not
// kept. What is said from a file kept for this process goes from the disk (log-unsent.ts), after the lines that wait.
import { createHash } from "node:crypto";
import { Effect } from "effect";
import { wall } from "./fibers.ts";
import { type Level, type Line, writeLine, writeStderr } from "./log.ts";
import { forgetUnsent, keepUnsent, resendUnsent } from "./log-unsent.ts";
import { scrubMessage } from "./telemetry.ts";

const EVERY_MS = 5_000;
/// What a detach waits for its flush when the station is handing over: every line is already in `stillfail.log`, and
/// each millisecond here keeps the next process from taking over its clients' event streams.
export const HANDOVER_FLUSH_MS = 500;
/// Lines kept waiting at most (the oldest go first), and sent in one batch at most.
const MAX_WAITING = 5_000;
const MAX_BATCH = 500;
/// A value is cut past this.
const MAX_VALUE = 2_000;
/// How often a batch that could not be sent is said on stderr.
const SAY_FAILED_MS = 10 * 60_000;

/// Fields whose values are what people or agents wrote, never sent.
const WRITTEN = new Set(["text", "name", "title", "command", "args", "prompt", "body", "question", "content"]);
const SEVERITY: Record<Level, number> = { INFO: 9, WARN: 13, ERROR: 17 };
/// A workspace's id (its name is people's).
const WORKSPACE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const EMAIL = /[^\s@"'`<>()=,;:]+@[^\s@"'`<>()=,;:]+\.[A-Za-z]{2,}/g;
/// A profile's id made of an email (alice-example-com).
const EMAIL_SLUG = /\b[\w.+]+-(?:[a-z0-9]+-)*(?:com|net|org|me|io|cn|dev|ai|co|app)\b/gi;
/// JWTs, API keys and tokens by their usual prefixes, AWS access keys.
const SECRET = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*|\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abpr]|glpat)[-_][\w-]{16,}|\bAKIA[0-9A-Z]{16}\b/g;
/// Embedded credentials in URLs (e.g. proxy URLs in fetch error causes: `http://user:pass@host`).
const URL_CREDS = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+@)/gi;

/// A piece of the log as it may leave the machine.
export function scrubText(text: string, home: string): string {
  const cut = text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
  return scrubMessage(cut.replace(URL_CREDS, "$1<secret>@").replace(SECRET, "<secret>").replace(EMAIL, "<email>").replace(EMAIL_SLUG, "<email>"), home);
}

function scrubValue(key: string, value: unknown, home: string): unknown {
  if (WRITTEN.has(key)) return "…";
  if (key === "workspace" && typeof value === "string" && !WORKSPACE_ID.test(value)) return "…";
  if (typeof value === "string") return scrubText(value, home);
  if (Array.isArray(value)) return value.map((v) => scrubValue("", v, home));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(k, v, home)]));
  return value;
}

const attribute = (key: string, value: unknown) => ({
  key,
  value: typeof value === "number" && Number.isSafeInteger(value) ? { intValue: String(value) }
    : typeof value === "number" ? { doubleValue: value }
    : typeof value === "boolean" ? { boolValue: value }
    : { stringValue: typeof value === "string" ? value : JSON.stringify(value) ?? String(value) },
});

/// A trace's id as OpenTelemetry has it: 32 lowercase hex digits, not all zero.
const TRACE_ID = /^(?!0{32}$)[0-9a-f]{32}$/;

/// A line as an OpenTelemetry log record, scrubbed. A line of a trace (`trace`) carries its id as the record's own
/// `traceId` too, so its span's lines are found by it (`log.trace` stays).
export function record(line: Line, home: string) {
  const fields = Object.entries(line.fields).filter(([, v]) => v !== undefined);
  const trace = line.fields.trace;
  return {
    timeUnixNano: (BigInt(Math.round(line.ms)) * 1_000_000n).toString(),
    severityNumber: SEVERITY[line.level],
    severityText: line.level,
    body: { stringValue: scrubText(line.message, home) },
    attributes: [attribute("log.target", line.at), ...fields.map(([k, v]) => attribute(`log.${k}`, scrubValue(k, v, home)))],
    ...(typeof trace === "string" && TRACE_ID.test(trace) ? { traceId: trace } : {}),
  };
}

/// Whether a batch was refused by the control plane (an answer other than too many, or its own trouble): sending it
/// again would be refused again. Anything else (no answer, the network) is worth another try.
function refused(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 429;
}

const MAX_ERROR_TEXT = 300;
const MAX_ERROR_DEPTH = 4;

/// A concise, cycle-safe description of an error and its `.cause` chain (e.g. Node `fetch`'s `TypeError("fetch failed")`
/// carries the real socket/TLS/timeout reason in `.cause`, which may itself be an `AggregateError`). Plain errors with
/// no `.cause` keep their exact `.message`.
export function describeError(error: unknown): string {
  const seen = new Set<unknown>();
  const single = (err: unknown): string => {
    if (err === null || err === undefined) return "";
    if (typeof err === "string") return err;
    if (typeof err !== "object") return String(err);
    const e = err as { code?: unknown; message?: unknown; name?: unknown };
    const code = typeof e.code === "string" && e.code.length > 0 ? e.code : "";
    const msg = typeof e.message === "string" ? e.message : "";
    const base = msg.length > 0 ? (code && !msg.includes(code) ? `${code} ${msg}` : msg) : (code || (typeof e.name === "string" ? e.name : String(err)));
    if (err instanceof AggregateError && err.errors.length > 0) {
      const children: string[] = [];
      for (const child of err.errors) {
        if (children.length >= 3) break;
        const text = single(child);
        if (text && !children.includes(text)) children.push(text);
      }
      if (children.length > 0) {
        return msg.length > 0 ? `${base} (${children.join("; ")})` : children.join("; ");
      }
    }
    return base;
  };
  const parts: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_DEPTH && cur !== null && cur !== undefined; depth++) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break;
      seen.add(cur);
    }
    const text = single(cur);
    if (text && parts[parts.length - 1] !== text) parts.push(text);
    cur = typeof cur === "object" ? (cur as { cause?: unknown }).cause : undefined;
  }
  const joined = parts.join(": ") || String(error);
  return joined.length > MAX_ERROR_TEXT ? `${joined.slice(0, MAX_ERROR_TEXT)}…` : joined;
}

/// How a body names its station, "" where it was written before the station was enrolled: it goes with the id then had.
const stationWords = (station: string) => JSON.stringify(attribute("stillfail.station", station));

export type LogExportOptions = {
  /// Read for every batch.
  enabled: () => boolean;
  /// The station's id from its enrollment; null before it is enrolled (nothing is sent then).
  station: () => string | null;
  version: () => string;
  /// The station's data directory, where batches are kept until the cloud takes them; without it none are.
  data?: string;
  home?: string;
  /// What each batch says the station runs on and is (main.ts gives them, each left out where not given): the system
  /// as Node names it, the CPU's architecture, the engine (nodejs, moonbit) and the station's role (station, or rig:
  /// one that only runs tasks).
  os?: string;
  arch?: string;
  runtime?: string;
  role?: string;
};

export class LogExport {
  private options: LogExportOptions | null = null;
  private home = process.env.HOME ?? "";
  private waiting: Line[] = [];
  private dropped = 0;
  private send: ((body: string, signal: AbortSignal) => Promise<unknown>) | null = null;
  private owner: object | null = null;
  private sending: Promise<void> | null = null;
  /// Aborts the batch of `sending` in flight (its sender let go).
  private sendingAbort: AbortController | null = null;
  private stop: (() => void) | null = null;
  private saidFailed = 0;
  private closed = false;
  /// A stop's own flush: what is on the disk waits for the next process.
  private stopping = false;
  private readonly resent = new Set<string>();

  configure(options: LogExportOptions) {
    this.options = options;
    this.home = options.home ?? this.home;
    this.stop ??= wall.every(EVERY_MS, () => void this.flush());
  }

  /// How a batch goes (the control plane's, once the station has one). `owner`, when given, lets the plane flush and
  /// detach this sender right before its transport closes so shutdown logs are not lost to `"cloud transport closed"`.
  sendWith(send: (body: string, signal: AbortSignal) => Promise<unknown>, owner?: object) {
    this.send = send;
    this.owner = owner ?? null;
    this.stopping = false;
  }

  /// Flushes waiting lines while `owner`'s transport is still open, then detaches that sender without closing the
  /// exporter globally (so a later `shutdown()` is a clean no-op and tests reusing the singleton stay unaffected).
  /// Bounded to 2 s (`HANDOVER_FLUSH_MS` while handing over) so teardown stays well within launcher budgets when the cloud
  /// is slow or unreachable; a batch still in flight then is aborted and let go, never waited for again.
  async flushAndDetach(owner: object, timeoutMs = 2_000) {
    if (this.owner !== owner) return;
    this.stopping = true;
    if (timeoutMs > 0) {
      const sent = this.flush();
      await Effect.runPromise(Effect.timeoutOption(Effect.promise(() => sent), `${timeoutMs} millis`));
    }
    if (this.owner === owner) {
      this.send = null;
      this.owner = null;
      this.letGo(new Error("log export detached"));
    }
  }

  /// Aborts the batch in flight and forgets its flush: a later `flush` or `shutdown` never waits on it.
  private letGo(reason: Error) {
    this.sendingAbort?.abort(reason);
    this.sending = null;
    this.sendingAbort = null;
  }

  add(line: Line) {
    if (this.closed || this.options === null || !this.options.enabled()) return;
    this.waiting.push(line);
    this.trim();
  }

  /// Says `lines`, read from a file kept for this process (`raw`, its text; `at`, when it was made): on stderr now, and
  /// to the cloud from a file of log-unsent.ts. True once `raw`'s file may go. Where none can be written the lines go
  /// with this process's own and `raw`'s file stays: twice is fine, lost is not.
  async sayKept(lines: Line[], raw: string, at: number): Promise<boolean> {
    for (const line of lines) writeLine(line);
    const options = this.options;
    if (options === null) return false;
    if (lines.length === 0 || !options.enabled()) return true;
    try {
      if (options.data === undefined) throw new Error("no data directory");
      const own = createHash("sha256").update(raw).digest("hex").slice(0, 8);
      await keepUnsent(options.data, { body: this.body(lines, options.station() ?? ""), lines: lines.length, at, own }, MAX_WAITING);
      return true;
    } catch {
      for (const line of lines) this.add(line);
      return false;
    }
  }

  /// Past what is kept waiting, the oldest INFO lines go first (a warning or an error says what went wrong), the oldest
  /// of the rest only once none is left.
  private trim() {
    let over = this.waiting.length - MAX_WAITING;
    if (over <= 0) return;
    this.dropped += over;
    const kept: Line[] = [];
    for (const line of this.waiting) {
      if (over > 0 && line.level === "INFO") over--;
      else kept.push(line);
    }
    this.waiting = over > 0 ? kept.slice(over) : kept;
  }

  /// The batch of `lines` as it is sent.
  body(lines: Line[], station: string, dropped = 0): string {
    const records = lines.map((l) => record(l, this.home));
    if (dropped > 0) records.push(record({ ms: wall.now(), level: "WARN", at: "telemetry", message: "log lines dropped before they could be sent", fields: { dropped } }, this.home));
    const o = this.options;
    const described = [["os.type", o?.os], ["host.arch", o?.arch], ["process.runtime.name", o?.runtime], ["stillfail.role", o?.role]] as const;
    const resource = [
      attribute("service.name", "stillfail-station"), attribute("service.version", o?.version() ?? ""), attribute("stillfail.station", station),
      ...described.flatMap(([k, v]) => (v === undefined ? [] : [attribute(k, v)])),
    ];
    return JSON.stringify({ resourceLogs: [{ resource: { attributes: resource }, scopeLogs: [{ scope: { name: "stillfail-station" }, logRecords: records }] }] });
  }

  /// Sends what waits, a batch at a time.
  flush(): Promise<void> {
    if (this.sending !== null) return this.sending;
    const send = this.send;
    if (send === null) return Promise.resolve();
    const abort = new AbortController();
    const run: Promise<void> = this.sendAll(send, this.owner, abort.signal).finally(() => {
      if (this.sending === run) {
        this.sending = null;
        this.sendingAbort = null;
      }
    });
    this.sending = run;
    this.sendingAbort = abort;
    return run;
  }

  /// Batches through `send` while it is still the sender (of `owner`) and the run is not aborted.
  private async sendAll(send: (body: string, signal: AbortSignal) => Promise<unknown>, owner: object | null, signal: AbortSignal) {
    while (this.waiting.length > 0) {
      if (signal.aborted || this.send !== send || this.owner !== owner) return;
      const options = this.options;
      const station = options?.station() ?? null;
      if (options === null || !options.enabled()) {
        this.waiting = [];
        this.dropped = 0;
        break;
      }
      if (station === null) return;
      const lines = this.waiting.splice(0, MAX_BATCH);
      const dropped = this.dropped;
      this.dropped = 0;
      try {
        await send(this.body(lines, station, dropped), signal);
      } catch (error) {
        // Not there: sent again next round, first, as far as what is kept waiting goes (the oldest go).
        if (!refused(error)) {
          this.waiting.unshift(...lines);
          this.dropped += dropped;
          this.trim();
        }
        this.sayFailed(error, signal);
        return;
      }
    }
    await this.sendKept(send, owner, signal);
  }

  /// What the disk holds, once no line waits; never in a stop's own time.
  private async sendKept(send: (body: string, signal: AbortSignal) => Promise<unknown>, owner: object | null, signal: AbortSignal) {
    const options = this.options;
    const station = options?.station() ?? null;
    if (options?.data === undefined || station === null) return;
    if (!options.enabled()) return forgetUnsent(options.data);
    const on = () => !signal.aborted && !this.stopping && this.send === send && this.owner === owner && options.enabled();
    try {
      await resendUnsent(options.data, on, (body) => send(body.replace(stationWords(""), () => stationWords(station)), signal).catch((error) => {
        if (!refused(error)) throw error;
        this.sayFailed(error, signal);
      }), this.resent);
    } catch (error) {
      this.sayFailed(error, signal);
    }
  }

  private sayFailed(error: unknown, signal: AbortSignal) {
    // Let go on purpose (a detach past its budget, shutdown): not a failure worth saying.
    if (signal.aborted) return;
    // Not through the log: that would send itself.
    if (wall.now() - this.saidFailed > SAY_FAILED_MS) {
      this.saidFailed = wall.now();
      writeStderr(`${new Date(wall.now()).toISOString()}  WARN telemetry: the station's log not sent error=${scrubText(describeError(error), this.home)}\n`);
    }
  }

  /// Sends what waits (at most 5 s), then nothing more.
  async shutdown() {
    this.stop?.();
    this.closed = true;
    this.stopping = true;
    if (this.send === null) return;
    const sent = this.flush();
    await Effect.runPromise(Effect.timeoutOption(Effect.promise(() => sent), "5 seconds"));
    if (this.sendingAbort !== null) this.letGo(new Error("log export shut down"));
  }
}

/// The station's: configured as it starts (main.ts), sent through its control plane once the mesh is up (mesh.ts).
export const stationLog = new LogExport();
