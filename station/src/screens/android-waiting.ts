// Phones plugged into this machine that adb lists but nothing can open yet: one whose person has not allowed debugging, or
// one that does not answer. They are no screens (nothing opens one, and none has an id): members are told their state and
// model beside the screens, so a list without the phone says why. Pion's `android_waiting.pion` keeps the same rules.

/// adb's words for what a person can settle at the phone or its cable.
export type WaitingState = "unauthorized" | "offline";
/// A phone of adb's list that waits; `model`: "" where adb does not say it (it knows none before debugging is allowed).
export type WaitingPhone = { serial: string; state: WaitingState; model: string };
/// What members are told of one: never its serial.
export type WaitingTold = { state: WaitingState; model?: string };

/// How long a phone is in one state, in a row, before it is told. Plugged in, one is offline for a moment, and an older adb
/// calls one it is let into `unauthorized` until its key is checked.
export const WAITING_TOLD: Record<WaitingState, number> = { unauthorized: 1_000, offline: 5_000 };
const MODEL_MOST = 64;

/// The phones plugged in that wait, of one list of `adb track-devices -l`. Not an emulator (still starting), nor what is
/// reached over the network: nobody plugged those in, and no cable helps them.
export function waitingOf(lines: string): WaitingPhone[] {
  const out = new Map<string, WaitingPhone>();
  for (const line of lines.split("\n")) {
    const [serial, state, ...rest] = line.trim().split(/\s+/);
    if (!serial || (state !== "unauthorized" && state !== "offline")) continue;
    if (serial.length > 256 || serial.startsWith("emulator-") || serial.includes(":") || serial.includes("._adb") || out.has(serial)) continue;
    const model = rest.find((word) => word.startsWith("model:"))?.slice("model:".length).replaceAll("_", " ").trim() ?? "";
    out.set(serial, { serial, state, model: model.slice(0, MODEL_MOST) });
  }
  return [...out.values()];
}

/// The phones that wait now, each told once its state has lasted (`WAITING_TOLD`).
export class WaitingPhones {
  readonly #timer: { now(): number; after(ms: number, f: () => void): () => void };
  /// One of them has lasted.
  readonly #due: () => void;
  #phones: (WaitingPhone & { since: number })[] = [];
  #cancel: (() => void) | null = null;

  constructor(timer: { now(): number; after(ms: number, f: () => void): () => void }, due: () => void) {
    this.#timer = timer;
    this.#due = due;
  }

  get any(): boolean {
    return this.#phones.length > 0;
  }

  /// adb's list has these (none: it ended, too): one still in its state keeps how long it has been.
  heard(phones: WaitingPhone[]) {
    const now = this.#timer.now();
    this.#phones = phones.map((p) => ({ ...p, since: this.#phones.find((was) => was.serial === p.serial && was.state === p.state)?.since ?? now }));
    this.#wait();
  }

  /// Those to tell, but for the ones on `held`: a phone that is a screen (away for the moment) is in the list as that.
  told(held: ReadonlySet<string>): WaitingTold[] {
    const now = this.#timer.now();
    return this.#phones
      .filter((p) => now - p.since >= WAITING_TOLD[p.state] && !held.has(p.serial))
      .map((p) => ({ state: p.state, ...(p.model === "" ? {} : { model: p.model }) }));
  }

  #wait() {
    this.#cancel?.();
    this.#cancel = null;
    const now = this.#timer.now();
    const left = this.#phones.map((p) => p.since + WAITING_TOLD[p.state] - now).filter((ms) => ms > 0);
    if (left.length === 0) return;
    this.#cancel = this.#timer.after(Math.min(...left), () => { // timer: a debounce (a phone's state that lasts is told)
      this.#cancel = null;
      this.#due();
      this.#wait();
    });
  }
}
