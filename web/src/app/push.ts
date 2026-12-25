// This browser's push subscription, given to the app as its push token (src/app/core.ts subscribePush): once the
// browser lets the page notify, subscribed to the cloud's key. One that failed on the way (the key not fetched, the
// push service not reached) is kept waiting and tried again with bounded backoff while online, as well as when the
// browser comes back online (`online`) or the page becomes visible again (`onVisible`), so the app still gets its token
// (sfbase notices.pion `notices_frame` registers a token come since through `push_sync`) without reloading.

/** Bounded automatic retry delays (ms) while the browser stays online after a transient failure. */
export const PUSH_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000] as const;

/** What subscribing takes of the browser and the page (src/app/core.ts gives the real ones). */
export interface PushWays {
  /** Whether the page may notify (and the browser has pushes at all). */
  allowed(): boolean;
  /** The subscription to `key` (the cloud's VAPID key) as JSON, made anew when the one there is is to another key. */
  subscribe(key: Uint8Array<ArrayBuffer>): Promise<unknown>;
  /** The cloud's VAPID key (base64url), or null when it gave none. */
  key(): Promise<string | null>;
  /** The app's token, given. */
  give(token: string): void;
  /** Hears the browser come back online. */
  onOnline(listener: () => void): void;
  /** Optional: hears the page become visible again. */
  onVisible?(listener: () => void): void;
  /** Optional: schedules a delayed retry, returning a cancel function. */
  schedule?(fn: () => void, ms: number): () => void;
}

export class PushSubscriber {
  #ways: PushWays;
  /** A subscription failed on the way: tried again on backoff, online, or page visibility. */
  #waiting = false;
  #running: Promise<void> | null = null;
  #again = false;
  #onlineDuringAttempt = false;
  #backoffStep = 0;
  #cancelTimer: (() => void) | null = null;

  constructor(ways: PushWays) {
    this.#ways = ways;
    const nudge = () => {
      this.#backoffStep = 0;
      if (this.#running) this.#onlineDuringAttempt = true;
      else if (this.#waiting) void this.#run();
    };
    ways.onOnline(nudge);
    ways.onVisible?.(nudge);
  }

  /** Whether a subscription that failed waits to be tried again. */
  get waiting(): boolean {
    return this.#waiting;
  }

  /** Subscribes (once at a time: one asked while one runs runs after it). */
  subscribe(): Promise<void> {
    this.#backoffStep = 0;
    return this.#run();
  }

  #isAllowed(): boolean {
    try {
      return this.#ways.allowed();
    } catch {
      return false;
    }
  }

  #disarm(): void {
    this.#waiting = false;
    this.#backoffStep = 0;
    this.#clearTimer();
  }

  #clearTimer(): void {
    if (this.#cancelTimer !== null) {
      const cancel = this.#cancelTimer;
      this.#cancelTimer = null;
      try {
        cancel();
      } catch {
        // Timer already cleared.
      }
    }
  }

  #run(): Promise<void> {
    this.#clearTimer();
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#running = done;
    void (async () => {
      try {
        for (;;) {
          await this.#once();
          // The browser can come back online or become visible before the failed request settles.
          const retry = this.#again || (this.#waiting && this.#onlineDuringAttempt);
          this.#again = false;
          this.#onlineDuringAttempt = false;
          if (!retry) break;
        }
      } finally {
        this.#running = null;
        if (this.#waiting && this.#ways.schedule && this.#backoffStep < PUSH_RETRY_DELAYS_MS.length) {
          const delay = PUSH_RETRY_DELAYS_MS[this.#backoffStep++]!;
          let fired = false;
          try {
            const cancel = this.#ways.schedule(() => {
              fired = true;
              this.#cancelTimer = null;
              if (this.#waiting) void this.#run();
            }, delay);
            if (!fired) this.#cancelTimer = cancel;
          } catch {
            // Scheduler unavailable: retries still run on online or visibility.
          }
        }
        finish();
      }
    })();
    return done;
  }

  async #once(): Promise<void> {
    if (!this.#isAllowed()) {
      this.#disarm();
      return;
    }
    try {
      const vapid = await this.#ways.key();
      if (!this.#isAllowed()) {
        this.#disarm();
        return;
      }
      const key = decodeVapidKey(vapid);
      const subscription = await this.#ways.subscribe(key);
      if (!this.#isAllowed()) {
        this.#disarm();
        return;
      }
      if (subscription === null || subscription === undefined) throw new Error("no push subscription");
      const token = JSON.stringify(subscription);
      if (typeof token !== "string" || token === "" || token === "null") throw new Error("invalid push subscription");
      this.#disarm();
      this.#ways.give(token);
    } catch {
      if (!this.#isAllowed()) {
        this.#disarm();
        return;
      }
      // Not now: the page shows notices alone while it is open, and tries again on backoff, online, or visibility.
      this.#waiting = true;
    }
  }
}

function decodeVapidKey(vapid: unknown): Uint8Array<ArrayBuffer> {
  if (typeof vapid !== "string") throw new Error("no push key");
  const clean = vapid.trim();
  if (clean === "") throw new Error("no push key");
  const b64 = clean.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const key = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  if (key.length === 0) throw new Error("empty push key");
  return key;
}
