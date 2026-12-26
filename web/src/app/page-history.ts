// The tab's history and address kept the same as the app's own history, both ways (the app's side:
// pion/app/packages/sfbase/src/web_history.pion). Each entry the app has is an entry of the tab's, numbered in its
// state (`sf`), so which way and how far the person went with the browser's back and forward is the numbers' difference.
//
// - The app says where it is (`place`): `push` adds an entry at its address, `replace` puts the address in the entry
//   now, `go` moves the tab `by` entries (the app's own back and forward keys) and puts the address there as it lands.
// - The person goes back or forward (`popped`): the app is told how far (`go`) and the address there (`link`: one of
//   the app's links, "" for its own page), and goes along its own history, or opens the address where it has no such
//   entry (the page loaded again since). An entry with no number (an address typed over this one) is one further on.
//
// Neither drives the other round: the tab moves only as the app says `push` or `go`, which it says of the person's
// acts in the app alone; the app is told only of a move the tab did not ask for (`go`'s own landing is awaited).

export interface HistoryPort {
  /** The entry's state now (history.state). */
  state(): unknown;
  /** The address now: its path, query and fragment. */
  here(): string;
  push(state: unknown, to: string): void;
  replace(state: unknown, to: string): void;
  go(by: number): void;
}

export interface Place {
  readonly kind: "push" | "replace" | "go";
  readonly path: string;
  readonly by: number;
}

/** What the app is told of the person's own move: how many entries, and the app's link there ("" its own page). */
export interface Went {
  readonly go: number;
  readonly link: string;
}

const numberOf = (state: unknown): number | null => {
  const n = (state as { sf?: unknown } | null)?.sf;
  return typeof n === "number" && Number.isSafeInteger(n) ? n : null;
};

const LANDING_TIMEOUT_MS = 1_000;

/** Whether an entry's state (history.state) is one the app numbered: the page loaded again on it, or come back to. */
export const isNumbered = (state: unknown): boolean => numberOf(state) !== null;

/** What the app said of where it is (`stillfail.page.place`'s JSON): null for what is none. */
export function placeOf(said: string): Place | null {
  try {
    const p = JSON.parse(said) as { kind?: unknown; path?: unknown; by?: unknown };
    if ((p.kind !== "push" && p.kind !== "replace" && p.kind !== "go") || typeof p.path !== "string" || !p.path.startsWith("/") || p.path.startsWith("//")) return null;
    return { kind: p.kind, path: p.path, by: typeof p.by === "number" && Number.isSafeInteger(p.by) ? p.by : 0 };
  } catch {
    return null;
  }
}

type QueuedOp =
  | { kind: "push"; path: string; target: number }
  | { kind: "replace"; path: string; target: number }
  | { kind: "go"; path: string; target: number; uncommittedDelta: number };

export class PageHistory {
  readonly #port: HistoryPort;
  readonly #went: (went: Went) => void;
  readonly #linkAt: () => string;
  /** The number of the entry the tab is at. */
  #at: number;
  /** The entry number the app's own history is committed to (updated on `place`, independent of browser drain). */
  #pionAt: number;
  /** The lowest and highest entry numbers backed by the tab on the current branch. */
  #minBacked: number;
  #backedTip: number;
  /** The highest entry number reached by the app on the current branch (including queued or missing entries). */
  #pionTip: number;
  /** App entry numbers with no browser slot on the current branch. */
  readonly #missing = new Set<number>();
  /** Where a `go` the app asked for lands, till it has. */
  #landing: {
    at: number;
    path: string | null;
    push: { at: number; path: string } | undefined;
    swapTo: number | undefined;
    uncommittedDelta: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Changes the app committed while the browser is still moving to another entry. */
  readonly #queued: QueuedOp[] = [];

  /** `linkAt`: the address now as a link the app opens ("" for its own page). */
  constructor(port: HistoryPort, went: (went: Went) => void, linkAt: () => string) {
    this.#port = port;
    this.#went = went;
    this.#linkAt = linkAt;
    this.#at = numberOf(port.state()) ?? 0;
    this.#pionAt = this.#at;
    this.#minBacked = this.#at;
    this.#backedTip = this.#at;
    this.#pionTip = this.#at;
  }

  /** Whether the entry now is one the app numbered: the page loaded again on it, or come back to. */
  get known(): boolean {
    return isNumbered(this.#port.state());
  }

  #put(path: string): void {
    const state = this.#port.state();
    if (this.#port.here() === path && numberOf(state) === this.#at) return;
    try {
      this.#port.replace({ ...(typeof state === "object" && state !== null ? state : {}), sf: this.#at }, path);
    } catch {
      // Browser refused replaceState (for example rate-limited): keep draining and let the next update put it right.
    }
  }

  #clearMissingFrom(at: number): void {
    for (const k of this.#missing) {
      if (k >= at) this.#missing.delete(k);
    }
  }

  #browserSteps(from: number, to: number): number {
    if (from === to) return 0;
    const raw = to - from;
    if (this.#missing.size === 0) return raw;
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    let skipped = 0;
    for (const k of this.#missing) {
      if (k > low && k < high) skipped += 1;
    }
    return raw > 0 ? raw - skipped : raw + skipped;
  }

  #prevBackedBefore(at: number): number | null {
    for (let k = at - 1; k >= this.#minBacked; k -= 1) {
      if (!this.#missing.has(k)) return k;
    }
    return null;
  }

  #nextBackedAfter(at: number): number | null {
    for (let k = at + 1; k <= this.#backedTip; k += 1) {
      if (!this.#missing.has(k)) return k;
    }
    return null;
  }

  #pushAt(next: number, path: string): void {
    const oldAt = this.#at;
    try {
      this.#port.push({ sf: next }, path);
      // Only update the slot map once pushState succeeds: old-branch entries >= next are truncated,
      // and any skipped entries between oldAt and next now have no browser slot.
      this.#clearMissingFrom(next);
      for (let k = oldAt + 1; k < next; k += 1) this.#missing.add(k);
      this.#at = next;
      this.#backedTip = next;
    } catch {
      this.#missing.add(next);
    }
  }

  #tryPushMissingTip(target: number, path: string): void {
    if (target <= this.#backedTip) return;
    const pred = this.#prevBackedBefore(target);
    if (pred === null) return;
    if (this.#at === pred) {
      this.#pushAt(target, path);
      return;
    }
    const browserBy = this.#browserSteps(this.#at, pred);
    if (browserBy === 0) {
      this.#pushAt(target, path);
      return;
    }
    this.#startGo(pred, browserBy, null, { push: { at: target, path } });
  }

  #swapSlot(target: number, path: string): void {
    const oldAt = this.#at;
    const state = this.#port.state();
    try {
      this.#port.replace({ ...(typeof state === "object" && state !== null ? state : {}), sf: target }, path);
      this.#missing.delete(target);
      this.#missing.add(oldAt);
      if (this.#backedTip === oldAt) this.#backedTip = target;
      this.#at = target;
    } catch {
      // Browser refused replaceState: keep the slot as-is without losing track of `#at`.
    }
  }

  #startGo(
    target: number,
    browserBy: number,
    path: string | null,
    extra?: { push?: { at: number; path: string }; swapTo?: number; uncommittedDelta?: number },
  ): void {
    // The browser may resolve another history.go against the same entry until this one lands.
    // Arm the expected landing before calling history.go so a synchronous popstate matches it cleanly.
    const timer = setTimeout(() => {
      // A traversal the browser ignores, for example past the end, never sends popstate.
      this.#landing = null;
      if (extra?.push !== undefined) this.#missing.add(extra.push.at);
      this.#drain();
    }, LANDING_TIMEOUT_MS);
    const landing = {
      at: target,
      path,
      push: extra?.push,
      swapTo: extra?.swapTo,
      uncommittedDelta: extra?.uncommittedDelta ?? 0,
      timer,
    };
    this.#landing = landing;
    try {
      this.#port.go(browserBy);
    } catch {
      if (this.#landing === landing) {
        clearTimeout(timer);
        this.#landing = null;
        if (extra?.push !== undefined) this.#missing.add(extra.push.at);
      }
    }
  }

  /** The app says where it is. */
  place(place: Place): void {
    if (place.kind === "push") {
      const target = this.#pionAt + 1;
      this.#pionAt = target;
      this.#pionTip = target;
      this.#queued.push({ kind: "push", path: place.path, target });
    } else if (place.kind === "go" && place.by !== 0) {
      const target = this.#pionAt + place.by;
      const committed = this.#missing.has(target) || (target >= this.#minBacked && target <= this.#pionTip);
      if (committed) this.#pionAt = target;
      this.#queued.push({ kind: "go", path: place.path, target, uncommittedDelta: committed ? 0 : place.by });
    } else {
      this.#queued.push({ kind: "replace", path: place.path, target: this.#pionAt });
    }
    this.#drain();
  }

  #drain(): void {
    while (this.#landing === null && this.#queued.length > 0) this.#placeNow(this.#queued.shift()!);
  }

  #placeNow(op: QueuedOp): void {
    if (op.kind === "go") {
      const target = op.target;
      if (this.#missing.has(target)) {
        if (target > this.#backedTip) {
          this.#tryPushMissingTip(target, op.path);
          return;
        }
        const nextBacked = this.#nextBackedAfter(target);
        if (nextBacked === null) return;
        const browserBy = this.#browserSteps(this.#at, nextBacked);
        if (browserBy === 0) {
          this.#swapSlot(target, op.path);
          return;
        }
        this.#startGo(nextBacked, browserBy, op.path, { swapTo: target });
        return;
      }
      const browserBy = this.#browserSteps(this.#at, target);
      if (browserBy === 0) {
        this.#put(op.path);
        return;
      }
      this.#startGo(target, browserBy, op.path, { uncommittedDelta: op.uncommittedDelta });
      return;
    }
    if (op.kind === "push") {
      const next = op.target;
      if (this.#at < next && !this.#missing.has(this.#at)) {
        this.#pushAt(next, op.path);
        return;
      }
      // Browser is parked at or ahead of `next` (or on a missing slot): compute step delta against the
      // pre-branch slot map before pruning old `#missing` entries, and only prune once `pushState` settles.
      const pred = this.#prevBackedBefore(next);
      if (pred === null) {
        this.#missing.add(next);
        return;
      }
      this.#startGo(pred, this.#browserSteps(this.#at, pred), null, { push: { at: next, path: op.path } });
      return;
    }
    if (op.target !== this.#at || this.#missing.has(this.#at)) {
      this.#tryPushMissingTip(op.target, op.path);
      return;
    }
    this.#put(op.path);
  }

  /** The tab came to another entry (popstate). */
  popped(): void {
    const landing = this.#landing;
    if (landing !== null) clearTimeout(landing.timer);
    this.#landing = null;
    const at = numberOf(this.#port.state());
    if (landing !== null && at === landing.at) {
      this.#at = at;
      if (landing.push !== undefined) {
        this.#pushAt(landing.push.at, landing.push.path);
      } else if (landing.swapTo !== undefined) {
        this.#swapSlot(landing.swapTo, landing.path!);
      } else {
        if (landing.uncommittedDelta !== 0) {
          this.#pionAt += landing.uncommittedDelta;
          if (this.#pionAt > this.#pionTip) this.#pionTip = this.#pionAt;
          for (const q of this.#queued) q.target += landing.uncommittedDelta;
        }
        if (at < this.#minBacked) this.#minBacked = at;
        if (at > this.#backedTip) this.#backedTip = at;
        if (landing.path !== null) this.#put(landing.path);
      }
      this.#drain();
      return;
    }
    // A browser move to a different entry invalidates queued changes based on the expected landing.
    const hadQueued = this.#queued.length > 0;
    this.#queued.length = 0;
    if (at === null) {
      // (an entry the app never numbered: an address typed over this one, one further on; numbered as the app says
      // where it is then)
      this.#at += 1;
      this.#pionAt = this.#at;
      this.#backedTip = this.#at;
      this.#pionTip = this.#at;
      this.#clearMissingFrom(this.#at);
      this.#went({ go: 0, link: this.#linkAt() });
      return;
    }
    if (landing !== null || hadQueued || this.#missing.has(at)) {
      // An unexpected popstate while an in-app navigation is in flight or queued, or on a missing/colliding slot,
      // cannot prove a reliable relative delta against Pion's history: relocate by link.
      this.#at = at;
      this.#pionAt = at;
      this.#minBacked = at;
      this.#backedTip = at;
      this.#pionTip = at;
      this.#missing.clear();
      this.#went({ go: 0, link: this.#linkAt() });
      return;
    }
    const by = at - this.#pionAt;
    this.#at = at;
    if (at < this.#minBacked) this.#minBacked = at;
    if (at > this.#backedTip) this.#backedTip = at;
    // (the entry it is at already: nothing went anywhere)
    if (by === 0) return;
    this.#pionAt = at;
    if (at > this.#pionTip) this.#pionTip = at;
    this.#went({ go: by, link: this.#linkAt() });
  }
}
