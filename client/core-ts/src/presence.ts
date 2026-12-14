// This desktop or web app's word to still.fail cloud that its person is here (`POST /v1/presence`, cloud
// account.ts `presence`): while a window is in front, pushes to the person's phones wait (cloud push.ts `quieted`;
// those of the chat in front, and all but a safe-mode request elsewhere). Phones say nothing.
//
// Said to every signed-in account but a console's (as `pushRegistered` gives its registration): a window coming to
// the front, or showing another chat, a second after it settles (a burst of focus changes says one); going behind or
// out of view at once; while in front again each minute (the cloud lets a word go after 90 s), nothing while behind.
// Nothing waits on it and a failure is let go; a cloud from before (404) is asked nothing more by that account this run.
// With this device's `suppressWhenActive` off it says nothing: a window said in front before is said behind at once.
import { Effect, Fiber } from "effect";
import type { Attend } from "./attend.ts";
import * as prefs from "./prefs.ts";
import type { Inner } from "./core.ts";

/// How long a focus change settles before it is said.
export const PRESENCE_SETTLE_MS = 1_000;
/// How often a window in front says it again.
export const PRESENCE_AGAIN_MS = 60_000;

type Said = { focused: boolean; workspace: string | null; chat: string | null };

export class Presence {
  readonly #core: Inner;
  readonly #attend: Attend;
  /// The accounts whose cloud took no presence (404): asked nothing more this run.
  readonly #without = new Set<string>();
  #said: Said = { focused: false, workspace: null, chat: null };
  /// Whether the cloud was last told this window is in front (a word sent, not one still settling).
  #sentFocused = false;
  #fiber: Fiber.Fiber<void, never> | null = null;

  constructor(core: Inner, attend: Attend) {
    this.#core = core;
    this.#attend = attend;
  }

  /// Whether this app says where its person is: a desktop app or the web on a computer.
  #speaks(): boolean {
    const app = prefs.deviceApp(this.#core.data);
    return (app === "desktop" || app === "web") && !prefs.devicePhone(this.#core.data);
  }

  /// A window's focus or what it shows changed (attend's `onFocus`).
  moved(): void {
    if (!this.#speaks()) return;
    const front = this.#attend.suppressingActive() ? this.#attend.front() : null;
    const now: Said = front === null ? { focused: false, workspace: null, chat: null } : { focused: true, workspace: front.workspace, chat: front.chat };
    const was = this.#said;
    if (now.focused === was.focused && now.workspace === was.workspace && now.chat === was.chat) return;
    this.#stop();
    if (!now.focused) {
      // (behind: said at once, so the phones hear again without waiting; nothing where no word of in front went)
      this.#said = now;
      if (this.#sentFocused) {
        this.#sentFocused = false;
        this.#core.runner.fork(this.#tell(now));
      }
      return;
    }
    this.#said = now;
    const self = this;
    // timer: debounce a burst of focus changes, then a heartbeat each minute while in front
    this.#fiber = this.#core.runner.fork(
      Effect.gen(function* () {
        yield* Effect.sleep(PRESENCE_SETTLE_MS);
        for (;;) {
          self.#sentFocused = true;
          yield* self.#tell(self.#said);
          yield* Effect.sleep(PRESENCE_AGAIN_MS);
        }
      }),
    );
  }

  #stop(): void {
    if (this.#fiber === null) return;
    this.#core.runner.interrupt(this.#fiber);
    this.#fiber = null;
  }

  /// Says `said` to each account's cloud, each on its own; what fails is let go.
  #tell(said: Said): Effect.Effect<void> {
    const core = this.#core;
    if (!core.provider.supports("push")) return Effect.void;
    const app = prefs.deviceApp(core.data) ?? "web";
    const body = { focused: said.focused, app, workspace: said.workspace, chat: said.chat };
    const accounts = core.accounts.list().filter((a) => !this.#without.has(a.sub) && !core.cloudSync.isConsole(a.sub));
    return Effect.forEach(accounts, (a) =>
      Effect.catch(Effect.asVoid(core.provider.request(a.sub, "POST", "/v1/presence", body)), (e) =>
        Effect.sync(() => {
          if (e.status === 404) this.#without.add(a.sub);
        })), { concurrency: "unbounded", discard: true });
  }
}
