// How many of one kind of read go out at once across every station (`/usage`, `/usage/workload`): a device opening the
// usage page of a workspace of a dozen stations asked each at once, 12 reads of up to 200 KB each racing on one link
// and its Hub, the last answered after 43 s. The rest wait their turn in the order they asked, one place a key (a station,
// a window). A place is taken only by the read about to go, and given back however it ends; a key whose turn came is
// only woken (`turns`): its place is kept for it until its task runs (it takes it then) or ends without running (dropped
// with its lane: `settle` gives it on), so nothing that never runs ever holds one. Nothing waits in a lane meanwhile: a
// read that finds no place is only noted, and its task ends. 1:1 with `pion/client-core/packages/sync/src/read_slots.pion`.

/// At most this many `/usage` reads out at once.
export const MAX_CONCURRENT_USAGE = 3;
/// At most this many `/usage/workload` reads out at once.
export const MAX_CONCURRENT_WORKLOAD = 3;
/// At most this many `/profiles/pace` reads out at once.
export const MAX_CONCURRENT_PACE = 3;
/// At most this many stations running background reconnect reads at once.
export const MAX_CONCURRENT_RECONNECT_BG = 3;
/// At most this many archived-chat page reads out at once across stations.
export const MAX_CONCURRENT_ARCHIVE = 3;

export class ReadSlots {
  readonly most: number;
  readonly #out = new Set<string>();
  /// Keys whose turn came, their tasks not run yet: each counts as a place out till it takes it or settles.
  readonly #waking = new Set<string>();
  readonly #waiting: string[] = [];
  /// The most ever out at once (tests and benchmarks).
  peak = 0;

  constructor(most: number) {
    this.most = most;
  }

  /// A place for `key`, by the read about to go: taken (true; already its own, true), else `key` waits its turn (once)
  /// and false.
  take(key: string): boolean {
    this.#waking.delete(key);
    if (this.#out.has(key)) return true;
    if (this.#out.size + this.#waking.size < this.most) {
      this.#out.add(key);
      if (this.#out.size > this.peak) this.peak = this.#out.size;
      return true;
    }
    if (!this.#waiting.includes(key)) this.#waiting.push(key);
    return false;
  }

  holds(key: string): boolean {
    return this.#out.has(key);
  }

  waits(key: string): boolean {
    return this.#waiting.includes(key) || this.#waking.has(key);
  }

  get out(): number {
    return this.#out.size;
  }

  /// `key`'s place given back (none held: nothing).
  release(key: string): void {
    this.#out.delete(key);
  }

  /// A woken key's task ended (ran or was dropped): its place, if it did not take it, is free again.
  settle(key: string): void {
    this.#waking.delete(key);
  }

  /// The keys whose turn came, in the order they asked, as many as places are free: each woken (its place kept for it
  /// till it takes it or settles), for its owner to ask again. `canRun`: whether a key's task would run at once; one
  /// that would not (its lane busy with what a person asked) keeps its place in the order and takes no free one.
  turns(canRun?: (key: string) => boolean): string[] {
    const turn: string[] = [];
    for (let i = 0; i < this.#waiting.length && this.#out.size + this.#waking.size < this.most; ) {
      const k = this.#waiting[i]!;
      if (canRun !== undefined && !canRun(k)) {
        i++;
        continue;
      }
      this.#waiting.splice(i, 1);
      this.#waking.add(k);
      turn.push(k);
    }
    return turn;
  }

  /// Whether a key waits its turn (not woken).
  get waiting(): number {
    return this.#waiting.length;
  }

  /// `key` let go of (its station dropped, its page gone), out, woken or waiting.
  forget(key: string): void {
    const i = this.#waiting.indexOf(key);
    if (i >= 0) this.#waiting.splice(i, 1);
    this.#waking.delete(key);
    this.#out.delete(key);
  }

  /// Every key `match` says let go of (a workspace dropped).
  forgetWhere(match: (key: string) => boolean): void {
    for (let i = this.#waiting.length - 1; i >= 0; i--) if (match(this.#waiting[i]!)) this.#waiting.splice(i, 1);
    for (const k of [...this.#waking]) if (match(k)) this.#waking.delete(k);
    for (const k of [...this.#out]) if (match(k)) this.#out.delete(k);
  }
}
