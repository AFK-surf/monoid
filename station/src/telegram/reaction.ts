// A working thread's 👀 (`setMessageReaction`), kept beside "typing". Each thread has one wanted state (`want`: the
// message that should carry the 👀, "" for none) that `working` calls change in the order they come, and one runner at a
// time sends one request, each, to bring Telegram (`shown`) to it. So a turn that ends while the first request is still out
// takes the 👀 off after it lands, and a newer message gets its 👀 only once the old one has lost it. Nothing is timed or
// tried again: a refused request (4xx) leaves the state as Telegram has it, and a limit (429) is not waited for.
// The Pion station does the same (`pion/station-host/host_connects/src/telegram_react.pion`), held by shared vectors.
import { TelegramApiError, WORKING_EMOJI, reactionParams } from "./client.ts";

export { WORKING_EMOJI, reactionParams };
export const MAX_REACTIONS = 500;

/// What a request ended as: it landed, Telegram refused it (4xx), the connect stopped, or no one knows (network, 5xx).
export type ReactOutcome = "landed" | "refused" | "unknown" | "stopped";
/// The next request to make: none, take the 👀 off a message, or put it on one.
export type ReactStep = { kind: "idle" } | { kind: "clear"; message: string } | { kind: "set"; message: string };

const TARGET_RE = /^[1-9][0-9]{0,14}$/;

/// Whether a message's `ts` is a Telegram message id a reaction can go on (not a button's `cb-…`, not a number too long).
export const reactionTarget = (ts: string | null): boolean => ts !== null && TARGET_RE.test(ts);

/// The message that should carry the 👀 after a `working` call: none when the status is empty, the new one when `ts` is a
/// target, else what it was.
export function nextWant(want: string, ts: string | null, status: string): string {
  if (status.trim() === "") return "";
  return reactionTarget(ts) ? (ts as string) : want;
}

/// The next request that brings Telegram (`shown`) to `want`: the old 👀 off first, then the new one on.
export function reactStep(want: string, shown: string): ReactStep {
  if (want === shown) return { kind: "idle" };
  return shown !== "" ? { kind: "clear", message: shown } : { kind: "set", message: want };
}

/// What Telegram carries after a request: a 👀 that may have gone on counts as on, except when Telegram refused it; a
/// 👀 asked off counts as off, except when the connect stopped, which may be before the request went.
export function shownAfter(step: ReactStep, outcome: ReactOutcome): string {
  if (step.kind === "set") return outcome === "refused" ? "" : step.message;
  if (step.kind === "clear") return outcome === "stopped" ? step.message : "";
  return "";
}

/// `refused` is the message Telegram refused a 👀 for: it is not asked for again until the work ends or moves on.
type Entry = { want: string; shown: string; refused: string; running: boolean; chat: number };

export class ThreadReactions {
  private readonly entries = new Map<string, Entry>();

  /// `call` puts the 👀 on a message (`on`) or takes it off, and rejects as the client does; `signal` is the connect's
  /// current outbound signal (it is replaced when the connect starts again).
  private readonly call: (chat: number, message: number, on: boolean, signal: AbortSignal) => Promise<unknown>;
  private readonly signal: () => AbortSignal;

  constructor(call: (chat: number, message: number, on: boolean, signal: AbortSignal) => Promise<unknown>, signal: () => AbortSignal) {
    this.call = call;
    this.signal = signal;
  }

  /// How many threads are kept (for tests).
  get size(): number {
    return this.entries.size;
  }

  /// A thread's `working` call: change what it wants, and start its runner if it has none. Never waits, never throws.
  want(key: string, chat: number, ts: string | null, status: string): void {
    if (this.signal().aborted) return;
    let e = this.entries.get(key);
    if (e === undefined) {
      if (nextWant("", ts, status) === "") return;
      if (this.entries.size >= MAX_REACTIONS && !this.evictOldestIdle()) return;
      e = { want: "", shown: "", refused: "", running: false, chat };
      this.entries.set(key, e);
    }
    if (status.trim() === "") {
      // (the work ended)
      e.refused = "";
      e.want = "";
    } else if (reactionTarget(ts) && ts !== e.refused) {
      // (a new message: an old refusal is over; a button or no id changes nothing, nor does the refused one again)
      e.refused = "";
      e.want = ts as string;
    }
    e.chat = chat;
    if (e.running) return;
    if (reactStep(e.want, e.shown).kind === "idle") {
      this.drop(key, e);
      return;
    }
    e.running = true;
    void this.run(key, e);
  }

  private evictOldestIdle(): boolean {
    // (one with no 👀 on goes first)
    for (const bare of [true, false]) {
      for (const [k, e] of this.entries) {
        if (e.running || (bare && e.shown !== "")) continue;
        this.entries.delete(k);
        return true;
      }
    }
    return false;
  }

  private drop(key: string, e: Entry): void {
    if (e.want === "" && e.shown === "" && e.refused === "" && this.entries.get(key) === e) this.entries.delete(key);
  }

  private async run(key: string, e: Entry): Promise<void> {
    for (;;) {
      const signal = this.signal();
      const step = reactStep(e.want, e.shown);
      if (signal.aborted) {
        e.running = false;
        return;
      }
      if (step.kind === "idle") {
        e.running = false;
        this.drop(key, e);
        return;
      }
      let outcome: ReactOutcome = "landed";
      try {
        await this.call(e.chat, Number(step.message), step.kind === "set", signal);
      } catch (err) {
        outcome = signal.aborted ? "stopped" : err instanceof TelegramApiError && err.status >= 400 && err.status < 500 ? "refused" : "unknown";
      }
      e.shown = shownAfter(step, outcome);
      // (only for the message still wanted: an end or a newer message that came meanwhile leaves nothing to remember)
      if (outcome === "refused" && step.kind === "set" && e.want === step.message) {
        e.refused = step.message;
        e.want = "";
      }
      if (outcome === "stopped" && this.signal().aborted) {
        e.running = false;
        return;
      }
    }
  }
}
