import { DurableObject } from "cloudflare:workers";
import type { RelayEnv as Env } from "./relay-worker";

// A bounded shared service budget, never a Mesh membership authority.
import { LIMITS } from "./limits";
export { LIMITS };
import { hasValidRelayCounters, relayCounters, type Counters } from "./relay-metrics";
/** What a refused connect was held to (admit). */
export type Refusal = { open: number; dialing: number; connects: number; bytes: number; frames: number; running: boolean };
/** Today's traffic as the budget counts it, and the limits it holds it to (standing). */
export type BudgetStanding = { bytes: number; frames: number; limitBytes: number; limitFrames: number; exhausted: boolean };

/** An admitted connection waiting to be reconciled against a confirmed relay accept count. */
export type PendingDial = { at: number; accepts: number };

export type Quota = {
  minute: number;
  connects: number;
  day: number;
  bytes: number;
  at: number;
  /** Unused since traffic is read from the relay process; kept so budgets written before still read. */
  balance?: number;
  frameBalance?: number;
  frames?: number;
  /** Relay process counter baseline (lifecycle bound to the container process, never reset on UTC midnight rollover). */
  seen?: Counters;
  /** How the day's traffic was counted (COUNTING); a count from before it is not believed. */
  counting?: number;
  /** Monotonic process generation incremented on each observed stop, restart, or destroy of the relay process. */
  processGen?: number;
  /** FIFO reservations admitted since the last confirmed sample (`accepts` = relay's accept baseline when reconciled). */
  pending?: PendingDial[];
};

/** 5: only bytes sent are counted (what Containers charge for, 2026-11-20). A running process's new count is below the
 * one last seen (both ways), so kept it would look like a process started again and add all it had sent once more; a
 * day counted both ways also ran out early (16:32 in Beijing, 4.92 GiB sent): that day starts over.
 * 4: a count begun anew added all a relay up for days had counted (2026-10-30, `readOnce`); 3 was that, begun anew.
 * 3: reads answered out of order counted traffic again (2026-10-30, `read`): that day's count starts over too.
 * Before 2 (2026-10-25) a failed read forgot `seen`, and the next read added all the process had counted since it
 * started once more: the day's budget ran out hours early. A day counted that way may hold traffic twice and starts over. */
const COUNTING = 5;

/** Outcome of reading the relay process's metrics: counters from a running process, a stopped container, or a transient failure. */
type ReadResult =
  | { status: "ok"; counters: Counters }
  | { status: "stopped" }
  | { status: "error" };

const ZERO_COUNTERS: Counters = { bytes: 0, frames: 0, accepts: 0, disconnects: 0 };

/** How often traffic is read from the relay process while connections are open; the daily budget may overshoot by what flows in this time. */
const POLL_MS = 60_000;
/** An admitted connection may take this long to reach the relay process (the Worker's dial timeout plus the handshake). */
const DIAL_MS = 20_000;

export const relayClock = { now: () => Date.now() };

/**
 * Admits relay connections; it is not in their path. Frames go straight between the Worker and the relay process,
 * so this object sleeps between connects instead of being held (and billed) by every open socket and every frame.
 * Traffic is counted by the relay process and read here when a connection is admitted and every POLL_MS while any
 * are open; over the daily budget, the process is restarted (every connection drops) and connects are refused.
 */
export class RelayBudget extends DurableObject<Env> {
  protected quota: Quota | undefined;
  /** Connections open at once at most (LIMITS.connections; the tests' fewer, not to open thousands). */
  protected connections = LIMITS.connections;

  /** Loads UTC minute/day quota counters while keeping the relay process baseline (`seen`, `processGen`) and `pending` intact across midnight. */
  protected load(): Quota {
    const now = Math.floor(relayClock.now() / 1000);
    const minute = Math.floor(now / 60),
      day = Math.floor(now / 86400);
    const kept = (this.quota ??= this.ctx.storage.kv.get<Quota>("quota"));
    const q = (this.quota =
      kept?.counting === COUNTING
        ? kept
        : { minute, connects: 0, day, bytes: 0, at: now, frames: 0, counting: COUNTING, processGen: 0, pending: [] });
    if (q.minute !== minute) {
      q.minute = minute;
      q.connects = 0;
    }
    if (q.day !== day) {
      q.day = day;
      q.bytes = 0;
      q.frames = 0;
    }
    q.frames ??= 0;
    q.processGen ??= 0;
    q.pending ??= [];
    q.at = now;
    return q;
  }

  protected exhausted(q: Quota): boolean {
    return q.bytes >= LIMITS.bytesPerDay || (q.frames ?? 0) >= LIMITS.framesPerDay;
  }

  /** Today's traffic and limits as counted by the budget (relay-load.ts `sampleOwnRelay`), without polling or starting the
   * container: once the budget ran out and stopped the process, its counters are read no more, and only this says why. */
  standing(): BudgetStanding {
    const q = this.load();
    return { bytes: q.bytes, frames: q.frames ?? 0, limitBytes: LIMITS.bytesPerDay, limitFrames: LIMITS.framesPerDay, exhausted: this.exhausted(q) };
  }

  /**
   * Reconciles confirmed `accepts` against the full FIFO reservation queue before pruning expired entries,
   * then rebases surviving reservations to `accepts`. On scrape error, retains all unconfirmed reservations
   * past `DIAL_MS` until a confirmed sample or explicit stop clears them.
   */
  private reconcilePending(q: Quota, read: ReadResult, now: number): number {
    const pending = (q.pending ??= []);
    if (read.status === "ok") {
      if (pending.length === 0) return 0;
      const delta = Math.max(0, read.counters.accepts - pending[0]!.accepts);
      const remaining = pending.slice(delta).filter((p) => now - p.at < DIAL_MS);
      q.pending = remaining.map((p) => ({ at: p.at, accepts: read.counters.accepts }));
      return q.pending.length;
    }
    if (read.status === "stopped") {
      q.pending = pending.filter((p) => now - p.at < DIAL_MS).map((p) => ({ at: p.at, accepts: 0 }));
      return q.pending.length;
    }
    const accepts = (q.seen ?? ZERO_COUNTERS).accepts;
    return pending.length ? Math.min(pending.length, Math.max(0, pending.length - (accepts - pending[0]!.accepts))) : 0;
  }

  /** Updates the relay process baseline and credits today's quota delta; process lifecycle is independent of UTC day rollovers. */
  private applyProcessSample(q: Quota, result: ReadResult): void {
    // A read that fails keeps `seen`, `processGen`, and `pending`: the process may still be running.
    if (result.status === "ok") {
      const { counters } = result;
      // A restarted process counts from zero again (check all four monotonic counters). Nothing seen yet (the first
      // observation of an already-running process): do not count pre-observation traffic against today.
      const restarted =
        q.seen !== undefined &&
        (counters.bytes < q.seen.bytes ||
          counters.frames < q.seen.frames ||
          counters.accepts < q.seen.accepts ||
          counters.disconnects < q.seen.disconnects);
      if (restarted) {
        q.processGen = (q.processGen ?? 0) + 1;
        // Re-anchor the full queue to zero without pruning first so reconcilePending() matches post-restart accepts
        // against older reservations before expiring them.
        q.pending = (q.pending ?? []).map((p) => ({ at: p.at, accepts: 0 }));
      }
      const baseline = !q.seen ? counters : restarted ? ZERO_COUNTERS : q.seen;
      q.bytes += counters.bytes - baseline.bytes;
      q.frames = (q.frames ?? 0) + counters.frames - baseline.frames;
      q.seen = counters;
    } else if (result.status === "stopped") {
      // A stopped container has no live process; advance process generation and zero the baseline.
      q.processGen = (q.processGen ?? 0) + 1;
      q.seen = { ...ZERO_COUNTERS };
      this.reconcilePending(q, result, relayClock.now());
    }
  }

  /** Resets the process baseline for `destroyGen` after `destroy()` resolves, without clobbering a newer process or wiping in-flight dials. */
  private resetDestroyedProcess(destroyGen: number, now: number): Quota {
    const after = this.load();
    if ((after.processGen ?? 0) === destroyGen) {
      after.seen = { ...ZERO_COUNTERS };
      after.processGen = destroyGen + 1;
      after.pending = (after.pending ?? []).filter((p) => now - p.at < DIAL_MS).map((p) => ({ at: p.at, accepts: 0 }));
      this.reading = null;
      this.ctx.storage.kv.put("quota", after);
    }
    return after;
  }

  /** The read of the relay's counters under way, which those asked meanwhile take the answer of. */
  private reading: Promise<ReadResult> | null = null;

  /** Reads the relay process's counters and adds what grew since the last read to today's traffic; distinguishes a
   * stopped container from a transient read error. One at a time: answered in any order, a read older than one counted
   * looked like a process started again (its counters below those last seen), and all it had counted was added once more
   * (2026-10-30: 14.8 GB and 78.5M frames counted by 12:20 in Beijing, some 650 MB carried; every connect refused after). */
  private read(): Promise<ReadResult> {
    if (this.reading) return this.reading;
    const inFlight = this.readOnce().finally(() => {
      if (this.reading === inFlight) this.reading = null;
    });
    this.reading = inFlight;
    return inFlight;
  }

  private async readOnce(): Promise<ReadResult> {
    const startGen = this.load().processGen ?? 0;
    let result: ReadResult;
    try {
      const text = await this.env.RELAY.getByName("primary").metrics();
      result = text === null ? { status: "stopped" } : hasValidRelayCounters(text) ? { status: "ok", counters: relayCounters(text) } : { status: "error" };
    } catch {
      result = { status: "error" };
    }
    const q = this.load();
    if ((q.processGen ?? 0) !== startGen) {
      // Discard stale scrapes captured before a destroy() or process generation rollover completed.
      return { status: "error" };
    }
    this.applyProcessSample(q, result);
    return result;
  }

  /** Whether one more relay connection may be opened now: null if so, else what it was held to (the Worker logs it: a
   * Durable Object's own log is not in `wrangler tail`, and 2026-10-30 it refused every connect from 12:20 in Beijing,
   * the relay's own counters far from every limit, with nothing saying which it was held to). */
  async admit(): Promise<Refusal | null> {
    const read = await this.read();
    const q = this.load();
    const now = relayClock.now();
    const known = read.status === "ok" ? read.counters : read.status === "error" ? (q.seen ?? ZERO_COUNTERS) : ZERO_COUNTERS;
    const accepts = known.accepts;
    const open = Math.max(0, known.accepts - known.disconnects);
    const dialing = this.reconcilePending(q, read, now);
    const admitted = open + dialing < this.connections && q.connects < LIMITS.connectsPerMinute && !this.exhausted(q);
    if (admitted) {
      q.connects++;
      (q.pending ??= []).push({ at: now, accepts });
    }
    this.ctx.storage.kv.put("quota", q);
    if (admitted && (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + POLL_MS);
    return admitted ? null : { open, dialing, connects: q.connects, bytes: q.bytes, frames: q.frames ?? 0, running: read.status === "ok" };
  }

  override async alarm(): Promise<void> {
    const read = await this.read();
    const q = this.load();
    const dialing = this.reconcilePending(q, read, relayClock.now());
    if (this.exhausted(q)) {
      // Dropping every connection keeps reconnects from spending past the budget; admit() refuses them until tomorrow.
      const destroyGen = q.processGen ?? 0;
      this.ctx.storage.kv.put("quota", q);
      await this.env.RELAY.getByName("primary").destroy();
      const after = this.resetDestroyedProcess(destroyGen, relayClock.now());
      if ((after.pending?.length ?? 0) > 0 && (await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + POLL_MS); // timer: sample relay container counters while post-destroy dials remain pending
      }
      return;
    }
    this.ctx.storage.kv.put("quota", q);
    const hasOpen =
      read.status === "ok"
        ? read.counters.accepts > read.counters.disconnects
        : read.status === "error"
          ? Boolean(q.seen && q.seen.accepts > q.seen.disconnects)
          : false;
    if (hasOpen || dialing > 0) {
      await this.ctx.storage.setAlarm(Date.now() + POLL_MS); // timer: sample relay container counters while connections are open or dials are pending
    }
  }

  /** For operators: where this object runs, and the round trip from here to the relay process. */
  async where(): Promise<{ colo: string | null; containerMs: number[] }> {
    const trace = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    const colo = /^colo=(.+)$/m.exec(trace)?.[1] ?? null;
    const relay = this.env.RELAY.getByName("primary");
    const containerMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = Date.now();
      await (await relay.fetch(new Request("http://relay/ping"))).arrayBuffer();
      containerMs.push(Date.now() - start);
    }
    return { colo, containerMs };
  }
}
