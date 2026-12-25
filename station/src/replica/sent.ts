// What a station's backup sent to each keeper station and heard back, said once a minute per place
// (`replica sent minute`), so the bytes copies cost over the mesh (a paid relay where no direct path opens) can be read
// in the logs. Each request is counted by its RPC kind (`put:batch`, `put:file`, `put:head`, `put:head-patch`,
// `put:head-on`, `held`, `list`, `drop`, `get`), its purpose (`sync`: a level, or a listing of the copies a station keeps;
// `handover`: copies handed to another keeper) and the path of the connection it went on (`direct`, `relay`,
// `unknown`), with the bytes its stream took (its head and the bytes after it, compressed where they were; a failed
// one's so far) and those that came back (its answer's head and bytes, one cut short's so far), as the transport
// counted them (mesh/bus.ts `METER`). This is a lower bound of what a relay carries: a write cut off part-way counts as
// not sent (Node by 64 KiB slice, Pion by whole write); a request still under way as the station stops is not counted
// (its stop and hand-over never wait for a log line); QUIC and framing are not counted. A restore's reads of
// a copy are not counted. A place's minute begins with the first thing counted in it and is said once it is over: as
// its next request is counted, or at a deadline set only while some minute has something (none otherwise), and
// whatever is left as the station stops. Mirrored by Pion `host_upkeep` `copies_sent.pion`, field for field.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Bytes, METER, type Meter, bytesOf, withBytes } from "../mesh/bus.ts";

export type SentKind = "put:batch" | "put:file" | "put:head" | "put:head-patch" | "put:head-on" | "held" | "list" | "drop" | "get";
export type SentPurpose = "sync" | "handover";

/// How long a minute of a place's requests is.
export const SENT_MINUTE_MS = 60_000;

type Cell = { n: number; sent: number; recv: number };

/// A minute's line: `place`, `secs`, the minute's `n`, `sent` and `recv` in all, then of each kind, purpose and path
/// that had any, `<kind>.<purpose>.<path>.n`, `.sent` and `.recv` (flat, each a label of its own in the log export).
export type SentLine = { place: string; secs: number; n: number; sent: number; recv: number } & Record<string, number | string>;

/// One place's minute.
class SentMinute {
  cells = new Map<string, Cell>();
  from = 0;

  /// Its line at `now` (null with nothing counted), a new minute begun.
  take(place: string, now: number): SentLine | null {
    if (this.cells.size === 0) return null;
    const line: SentLine = { place, secs: Math.round((now - this.from) / 1000), n: 0, sent: 0, recv: 0 };
    for (const key of [...this.cells.keys()].sort()) {
      const c = this.cells.get(key)!;
      line.n += c.n;
      line.sent += c.sent;
      line.recv += c.recv;
      line[`${key}.n`] = c.n;
      line[`${key}.sent`] = c.sent;
      line[`${key}.recv`] = c.recv;
    }
    this.cells = new Map();
    return line;
  }
}

/// Every place's minute.
export class SentMinutes {
  readonly #minutes = new Map<string, SentMinute>();
  readonly #now: () => number;
  readonly #say: (line: SentLine) => void;
  readonly #after: (ms: number, f: () => void) => () => void;
  #armed: (() => void) | null = null;

  /// `after`: runs `f` once in `ms`, the returned function cancelling it.
  constructor(now: () => number, say: (line: SentLine) => void, after: (ms: number, f: () => void) => () => void) {
    this.#now = now;
    this.#say = say;
    this.#after = after;
  }

  /// `n` requests to `place` (or more of one's bytes) and the bytes they sent and got under `key`.
  add(place: string, key: string, n: number, sent: number, recv: number): void {
    const now = this.#now();
    let m = this.#minutes.get(place);
    if (m === undefined) {
      m = new SentMinute();
      this.#minutes.set(place, m);
    } else if (n > 0 && m.cells.size > 0 && now - m.from >= SENT_MINUTE_MS) {
      const line = m.take(place, now);
      if (line !== null) this.#say(line);
    }
    if (m.cells.size === 0) m.from = now;
    let c = m.cells.get(key);
    if (c === undefined) {
      c = { n: 0, sent: 0, recv: 0 };
      m.cells.set(key, c);
    }
    c.n += n;
    c.sent += sent;
    c.recv += recv;
    this.#arm();
  }

  /// Every minute over said (`all`: every one with something, the station stopping).
  flush(all = false): void {
    const now = this.#now();
    for (const [place, m] of this.#minutes) {
      if (m.cells.size === 0 || (!all && now - m.from < SENT_MINUTE_MS)) continue;
      const line = m.take(place, now);
      if (line !== null) this.#say(line);
    }
    if (all) {
      this.#armed?.();
      this.#armed = null;
    } else this.#arm();
  }

  #arm(): void {
    if (this.#armed !== null) return;
    let due = Infinity;
    for (const m of this.#minutes.values()) if (m.cells.size > 0) due = Math.min(due, m.from + SENT_MINUTE_MS);
    if (due === Infinity) return;
    this.#armed = this.#after(Math.max(0, due - this.#now()), () => {
      this.#armed = null;
      this.flush();
    });
  }
}

/// The RPC kind of a `replica.*` request; null for one not counted (`hello`, `chat`).
export function sentKind(request: { method?: unknown; kind?: unknown } | null | undefined): SentKind | null {
  switch (request?.method) {
    case "replica.put":
      return request.kind === "batch" || request.kind === "file" || request.kind === "head" || request.kind === "head-patch" || request.kind === "head-on"
        ? `put:${request.kind}`
        : null;
    case "replica.drop":
      return "drop";
    case "replica.held":
      return "held";
    case "replica.list":
      return "list";
    case "replica.get":
      return "get";
  }
  return null;
}

/// A cell's key: `<kind>.<purpose>.<path>`.
export const sentKey = (kind: SentKind, purpose: SentPurpose, path: string): string => `${kind}.${purpose}.${path}`;

/// `request` (of `kind`, a copy of the asker's own) asked by `ask` with a meter the transport fills in, counted to
/// `place`: the request once it ends, failed or not, with what its stream took and what came back by then; the bytes
/// of its answer as they are read. Its path is the one known when it is first counted.
export async function countedAsk(
  minutes: SentMinutes,
  place: string,
  kind: SentKind,
  purpose: SentPurpose,
  request: object,
  ask: (request: object) => Promise<any>,
): Promise<any> {
  const meter: Meter = { sent: 0, recv: 0, path: "unknown" };
  let key: string | null = null;
  let sent = 0;
  let recv = 0;
  const count = (n: number) => {
    key ??= sentKey(kind, purpose, meter.path);
    minutes.add(place, key, n, meter.sent - sent, meter.recv - recv);
    sent = meter.sent;
    recv = meter.recv;
  };
  let got: any;
  try {
    got = await ask(Object.assign(request, { [METER]: meter }));
  } catch (e) {
    count(1);
    throw e;
  }
  count(1);
  const back = bytesOf(got);
  if (back === null) return got;
  const counted: Bytes = {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const piece of back) {
          count(0);
          yield piece;
        }
      } finally {
        count(0);
      }
    },
  };
  return withBytes(got, counted);
}

export const RELAY_DAILY_BYTES = 32 * 1024 * 1024;
const DAY = 86_400_000;
export class RelayQuota extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) { super("relay backup quota reached"); this.retryAt = retryAt; }
}

/// Serialize admission and settlement across workspaces. Charge both directions
/// even on failure. The last stream can cross the limit. QUIC may migrate later.
export class RelayBudget {
  #tail = Promise.resolve();
  #pending?: string;
  readonly #file: string;
  readonly #now: () => number;
  readonly #limit: number;
  constructor(data: string, now: () => number, limit = RELAY_DAILY_BYTES) {
    this.#file = join(data, "replica", "relay-budget.json");
    this.#now = now;
    this.#limit = limit;
  }

  async #flush(): Promise<void> {
    if (this.#pending === undefined) return;
    await mkdir(join(this.#file, ".."), { recursive: true });
    await writeFile(this.#file + ".tmp", this.#pending, { mode: 0o600 });
    await rename(this.#file + ".tmp", this.#file);
    this.#pending = undefined;
  }

  run<T>(meter: Meter, send: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(async () => {
      await this.#flush();
      const now = this.#now();
      const raw = await readFile(this.#file, "utf8").catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return "[]";
        throw e;
      });
      const rows: [number,number][] = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.some(r => !Array.isArray(r) || r.length !== 2 ||
        r.some(v => !Number.isSafeInteger(v) || v < 0))) throw new Error("cannot verify relay budget");
      const live = rows.filter(([at]) => at > now - DAY);
      if (live.reduce((sum, [,n]) => sum + n, 0) >= this.#limit) throw new RelayQuota((live[0]?.[0] ?? now) + DAY);
      try {
        return await send();
      } finally {
        const bytes = meter.sent + meter.recv;
        if (bytes > 0 && meter.tier !== "lan" && meter.tier !== "direct") {
          const last = live.at(-1);
          const at = this.#now();
          if (last && last[0] === at) last[1] += bytes;
          else live.push([at, bytes]);
          this.#pending = JSON.stringify(live);
          await this.#flush();
        }
      }
    });
    this.#tail = next.then(() => {}, () => {});
    return next;
  }
}
