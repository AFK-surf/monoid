// How long a runtime is waited on: a wait that ends, in time as this process lived it. Pion: `host_sessions`
// `codex_patience.pion` (`CodexClock`).
import type { Fibers } from "../ops/fibers.ts";

/// How often what is waited on is looked at, and the most one look counts for.
const STEP_MS = 5_000;
const STEP_MOST_MS = 10_000;
/// After a longer gap no wait ends for `WOKE_MS`, at most once in `WOKE_APART_MS`.
const WOKE_MS = 30_000;
const WOKE_APART_MS = 60_000;

/// One wait: `again` counts it from now, `stop` calls it off.
export type Wait = { again(): void; stop(): void };
type Waiting = { since: number; ms: number; over: () => void; held: (() => boolean) | undefined };

/// The waits of one driver. Its clock goes on (Node's is the wall clock) while the machine sleeps, so a look counts for
/// `STEP_MOST_MS` at most and a longer gap gives what is waited on a moment to come back: a lid opened again is no time
/// out. Since that moment comes only once in a while, a station whose every look is that late ends its waits too, later.
export class Patience {
  readonly #time: Fibers;
  readonly #waits = new Set<Waiting>();
  #at = 0;
  #last = 0;
  #woke = -Infinity;
  #looking = false;

  constructor(time: Fibers) {
    this.#time = time;
  }

  /// Time as lived, going on only while something is waited on.
  now(): number {
    return this.#at;
  }

  /// `over` once `ms` went by with nothing calling it off or starting it again; none of it counts while `held`.
  wait(ms: number, over: () => void, held?: () => boolean): Wait {
    if (!this.#looking) {
      this.#last = this.#time.now();
      this.#look();
    }
    const w: Waiting = { since: this.#at, ms, over, held };
    this.#waits.add(w);
    return { again: () => void (w.since = this.#at), stop: () => void this.#waits.delete(w) };
  }

  /// Whether `ms` of it went by since `since`.
  over(since: number, ms: number): boolean {
    return this.#at - since >= ms && this.#at - this.#woke >= WOKE_MS;
  }

  #look() {
    this.#looking = true;
    // timer: a timeout or deadline (what a runtime is waited on for, looked at in steps so a sleep does not count)
    this.#time.after(STEP_MS, () => {
      this.#looking = false;
      const now = this.#time.now();
      const gone = Math.max(0, now - this.#last);
      this.#last = now;
      this.#at += Math.min(gone, STEP_MOST_MS);
      if (gone > STEP_MOST_MS && this.#at - this.#woke >= WOKE_APART_MS) this.#woke = this.#at;
      if (this.#waits.size > 0) this.#look();
      for (const w of [...this.#waits]) {
        if (w.held?.()) w.since = this.#at;
        else if (this.over(w.since, w.ms) && this.#waits.delete(w)) w.over();
      }
    });
  }
}
