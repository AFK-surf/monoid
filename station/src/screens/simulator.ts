// The iOS Simulators booted on this Mac as screen sources (`simulator:<udid>`):
// people see and drive one from their app as they do the desktop, agents with the `computer` tool, while they build and
// debug an app on it. still.fail Helper's `simulator.view` (native/helper's SimulatorView.swift, serve-sim's capture and
// HID in vendor/serve-sim) reads the device's framebuffer and posts touches, keys and buttons to it; nothing of macOS's is
// granted for it, and Simulator.app need not run.
//
// Which are booted is CoreSimulator's own simctl's (`simctl list`), looked at again when CoreSimulator rewrites a device's device.plist (it
// does as the device boots and shuts down) or the list of devices changes, and as the screens are asked for.
import { execFile } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { access, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HelperApp } from "../helper/app.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { HelperView } from "./desktop.ts";
import { type FindOptions, ScreenRefused } from "./hub.ts";
import { SimDebug } from "./sim-debug.ts";
import { SimInput } from "./sim-input.ts";
import { type ChromeSource, chromeOf, displaysOf } from "./sim-chrome.ts";
import { type Panel, panelOf } from "./sim-mask.ts";
import { type ScreenSource, type ScreenView, type Screens, type ViewOptions, codecFor } from "./source.ts";
import { CaptureStrikes } from "./strikes.ts";

/// A booted device as simctl lists it: `bootedAt` its `lastUsedAt` (ms), which CoreSimulator sets as it boots.
export type Booted = { udid: string; name: string; runtime: string; type: string; bootedAt?: number };

/// The booted devices of `simctl list -j devices`: each with its runtime's name ("iOS 26.2", from its identifier).
export function bootedOf(listed: unknown): Booted[] {
  const devices = (listed as { devices?: Record<string, unknown> } | null)?.devices;
  if (devices === null || typeof devices !== "object") return [];
  const out: Booted[] = [];
  for (const [runtime, list] of Object.entries(devices)) {
    if (!Array.isArray(list)) continue;
    for (const d of list) {
      if (d?.state !== "Booted" || typeof d.udid !== "string" || !/^[0-9A-F-]{36}$/i.test(d.udid)) continue;
      const at = typeof d.lastUsedAt === "string" ? Date.parse(d.lastUsedAt) : Number.NaN;
      out.push({ udid: d.udid, name: typeof d.name === "string" ? d.name : d.udid, runtime: runtimeName(runtime), type: typeof d.deviceTypeIdentifier === "string" ? d.deviceTypeIdentifier : "", ...(Number.isFinite(at) ? { bootedAt: at } : {}) });
    }
  }
  return out;
}

/// "com.apple.CoreSimulator.SimRuntime.iOS-26-2" → "iOS 26.2".
export function runtimeName(id: string): string {
  // (one made for one device has that after it: iOS-27-2-iPhone19-4)
  const m = /SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)(?:-[A-Za-z].*)?$/.exec(id);
  if (m === null) return id;
  const os = m[1] === "xrOS" ? "visionOS" : m[1]!;
  return `${os} ${m[2]!.replaceAll("-", ".")}`;
}

/// A device type's main screen in pixels, as its capabilities.plist says it (0×0 when it does not).
export function screenOf(capabilities: unknown): { width: number; height: number } {
  const d = (capabilities as { capabilities?: { ScreenDimensionsCapability?: Record<string, unknown> } } | null)?.capabilities?.ScreenDimensionsCapability;
  const width = d?.["main-screen-width"], height = d?.["main-screen-height"];
  return typeof width === "number" && typeof height === "number" && width > 0 && height > 0 ? { width, height } : { width: 0, height: 0 };
}

/// CoreSimulator's simctl, not Xcode's (`xcrun simctl`): that one is a script that first runs `xcodebuild
/// -runFirstLaunch` where CoreSimulator is older than the Xcode (an Xcode updated, its first launch not done), which asks
/// for an administrator's password in a window of macOS's. Asked as the screens are, that window came back again and
/// again, one more left open each time (the run's timeout ends the script, not the xcodebuild it started).
export const SIMCTL = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl";

export type Run = (file: string, args: string[], signal?: AbortSignal) => Promise<string>;
export const runSimctlCommand: Run = (file, args, signal) =>
  new Promise((resolve, reject) =>
    execFile(file, args, { timeout: 60_000, maxBuffer: 16 << 20, ...(signal ? { signal } : {}) }, (error, out, err) =>
      error ? reject(new Error(`${file} ${args.join(" ")}: ${error.signal ?? error.code ?? ""} ${String(err).trim()}`.slice(0, 500))) : resolve(out),
    ),
  );
const run: Run = runSimctlCommand;

/// "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro" → "iPhone 17 Pro"; "" for any other.
export function deviceTypeName(id: string): string {
  const m = /SimDeviceType\.(.+)$/.exec(id);
  return m === null ? "" : m[1]!.replaceAll("-", " ");
}

/// A device type as its bundle says it: `#typed`.
type Typed = { model: string; size: { width: number; height: number }; panels: Panel[]; chrome: ChromeSource[] };

/// How long, while the first `simctl list` has not answered yet, the screens' list and a view's opening wait for it
/// (same ceiling as Android's `FIRST_LOOK_MOST`; none where there is no helper or no `simctl`).
export const FIRST_LOOK_MOST = 5_000;
/// Backoff for retrying `simctl list` after any failure other than missing `simctl` (ENOENT).
export const SIMCTL_RETRY_FIRST_MS = 2_000;
export const SIMCTL_RETRY_MAX_MS = 60_000;

export type SimTimer = { now(): number; after(ms: number, f: () => void): () => void };

export type SimulatorsOptions = {
  screens: Screens;
  /// still.fail Helper; none: no simulator is listed.
  helper: HelperApp | null;
  /// Where CoreSimulator keeps the devices (default ~/Library/Developer/CoreSimulator/Devices).
  devices?: string;
  run?: Run;
  /// Called first when the station stops, before simulator sources are removed (so live views hear `stopping`, not `gone`).
  stopping?: () => void;
  /// Optional clock and deadline override for deterministic tests.
  timer?: SimTimer;
  /// Optional probe for whether `simctl` exists (defaults to checking `SIMCTL` on disk when `run` is not injected).
  hasSimctl?: () => Promise<boolean>;
  /// Optional directory watcher override for deterministic tests.
  watch?: typeof watch;
};

/// The booted simulators, each a source in `screens` while it is booted.
export class Simulators {
  readonly #o: SimulatorsOptions;
  readonly #run: Run;
  readonly #devices: string;
  readonly #timer: SimTimer;
  readonly #stopping: () => void;
  readonly #hasSimctl: () => Promise<boolean>;
  readonly #watch: typeof watch;
  readonly #listed = new Map<string, { source: Simulator; remove: () => void }>();
  /// A device type's screen and panels (`#typed`), by its identifier.
  readonly #types = new Map<string, Typed>();
  readonly #watchers = new Map<string, FSWatcher>();
  readonly #waiters = new Set<() => void>();
  #looking: Promise<void> | null = null;
  #again = false;
  #firstState: "idle" | "looking" | "done" | "missing" | "failed" = "idle";
  #firstBy = 0;
  #lastError = "";
  #lookGen = 0;
  #completedGen = 0;
  #lastResult: "none" | "ok" | "missing" | "failed" = "none";
  #staleBefore = 0;
  #retryDelay = 0;
  #retryTimer: (() => void) | null = null;
  /// Calls off the look armed after a change on disk.
  #soon: (() => void) | null = null;
  readonly #closing = new AbortController();
  #closed = false;
  #said = false;

  constructor(options: SimulatorsOptions) {
    this.#o = options;
    this.#run = options.run ?? run;
    this.#devices = options.devices ?? join(homedir(), "Library/Developer/CoreSimulator/Devices");
    this.#timer = options.timer ?? { now: () => wall.now(), after: (ms, f) => wall.after(ms, f) };
    this.#stopping = options.stopping ?? (() => {});
    this.#hasSimctl = options.hasSimctl ?? (options.run !== undefined ? async () => true : () => access(SIMCTL).then(() => true, () => false));
    this.#watch = options.watch ?? watch;
    if (options.helper === null) this.#firstState = "missing";
  }

  /// Follows the devices' changes (none where there are no simulators), and looks once.
  start(): Promise<void> {
    if (this.#closed || this.#o.helper === null) return Promise.resolve();
    if (this.#firstState === "idle") {
      this.#firstState = "looking";
      this.#firstBy = this.#timer.now() + FIRST_LOOK_MOST;
    }
    return this.#follow().then(() => this.refresh());
  }

  /// Members are told the screens, or resumed from what they held: start looking once if not started yet.
  told(): void {
    if (this.#closed || this.#o.helper === null || this.#firstState !== "idle") return;
    void this.start();
  }

  /// What `tellScreens` waits for before pushing the screen list: only the initial cold-start look, bounded by FIRST_LOOK_MOST.
  first(signal: AbortSignal): Promise<void> | null {
    if (this.#closed || this.#o.helper === null || this.#firstState !== "looking") return null;
    const left = this.#firstBy - this.#timer.now();
    if (left <= 0) {
      this.#firstBy = 0;
      return null;
    }
    return this.#until(() => this.#closed || this.#firstState !== "looking", left, signal);
  }

  /// Foreground `GET /screens` and tool refresh: waits up to FIRST_LOOK_MOST for a read started after the ask (never 60 s).
  /// When `simctl` was missing, cheaply re-checks whether it appeared and returns immediately if still absent.
  async refreshForList(): Promise<void> {
    if (this.#closed || this.#o.helper === null) return;
    if (this.#firstState === "missing") {
      if (!(await this.#hasSimctl()) || this.#closed) return;
      if (this.#firstState === "missing") {
        this.#firstState = "looking";
        this.#lastResult = "none";
        this.#firstBy = this.#timer.now() + FIRST_LOOK_MOST;
        void this.#follow();
      }
    }
    const wantAfter = this.#lookGen;
    if (this.#looking !== null) {
      this.#again = true;
    } else {
      void this.refresh();
    }
    await this.#until(() => this.#closed || this.#completedGen > wantAfter, FIRST_LOOK_MOST);
  }

  /// A view of `simulator:<udid>` is about to open. Already-listed devices open immediately; otherwise waits up to
  /// FIRST_LOOK_MOST (capped by `o.by`) for a read started after the ask. Answers 404 only when a fresh read completed
  /// cleanly (or no `simctl` ever listed any); answers 503 when the read failed, did not finish in time, or `simctl` is gone for now.
  async ready(id: string, o: FindOptions = {}): Promise<void> {
    if (this.#closed || o.signal?.aborted || this.#o.helper === null) return;
    if (this.#o.screens.get(id) !== undefined) return;
    if (this.#firstState === "missing") {
      if (!(await this.#hasSimctl()) || this.#closed || o.signal?.aborted) return;
      if (this.#firstState === "missing") {
        this.#firstState = "looking";
        this.#lastResult = "none";
        this.#firstBy = this.#timer.now() + FIRST_LOOK_MOST;
        void this.#follow();
      }
    }
    const wantAfter = this.#lookGen;
    const left = Math.min(FIRST_LOOK_MOST, o.by === undefined ? Infinity : Math.max(0, o.by - this.#timer.now()));
    if (this.#looking !== null) {
      this.#again = true;
    } else {
      void this.refresh();
    }
    if (left > 0) {
      await this.#until(
        () => this.#closed || this.#o.screens.get(id) !== undefined || this.#completedGen > wantAfter,
        left,
        o.signal,
      );
    }
    if (this.#closed || o.signal?.aborted) return;
    if (this.#o.screens.get(id) !== undefined) return;
    if (this.#completedGen > wantAfter && (this.#lastResult === "ok" || (this.#lastResult === "missing" && this.#firstState !== "done"))) return;
    throw new ScreenRefused(503, "station.screen.failed", { said: this.#lastError || "simctl did not list the simulators in time" });
  }

  #until(cond: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    if (cond() || signal?.aborted === true) return Promise.resolve();
    return new Promise((resolve) => {
      let cancel = () => {};
      const done = () => {
        cancel();
        signal?.removeEventListener("abort", done);
        this.#waiters.delete(check);
        resolve();
      };
      const check = () => {
        if (cond()) done();
      };
      this.#waiters.add(check);
      signal?.addEventListener("abort", done, { once: true });
      cancel = this.#timer.after(Math.max(0, ms), done); // timer: a deadline (waiting for the first simctl list)
    });
  }

  #wake() {
    for (const check of [...this.#waiters]) check();
  }

  #finishFirst(state: "done" | "missing" | "failed") {
    if (this.#firstState === "done") return;
    this.#firstState = state;
    this.#firstBy = 0;
    if (state === "done") this.#lastError = "";
    this.#wake();
  }

  /// The booted devices looked at again (one look at a time; one asked meanwhile is made after it).
  refresh(): Promise<void> {
    if (this.#o.helper === null || this.#closed) return Promise.resolve();
    if (this.#looking !== null) {
      this.#again = true;
      return this.#looking;
    }
    if (this.#firstState === "idle") {
      this.#firstState = "looking";
      this.#firstBy = this.#timer.now() + FIRST_LOOK_MOST;
    }
    this.#looking = this.#look().finally(() => {
      this.#looking = null;
      this.#wake();
      if (this.#again && !this.#closed) {
        this.#again = false;
        void this.refresh();
      }
    });
    return this.#looking;
  }

  #clearRetry() {
    this.#retryTimer?.();
    this.#retryTimer = null;
    this.#retryDelay = 0;
  }

  #scheduleRetry() {
    if (this.#closed) return;
    this.#retryTimer?.();
    const wait = this.#retryDelay === 0 ? SIMCTL_RETRY_FIRST_MS : Math.min(SIMCTL_RETRY_MAX_MS, this.#retryDelay * 2);
    this.#retryDelay = wait;
    this.#retryTimer = this.#timer.after(wait, () => { // timer: backoff retry after simctl list failure (2s doubling to 60s)
      this.#retryTimer = null;
      void this.refresh();
    });
  }

  #discarded(udid: string) {
    // Any in-flight simctl read started before shutdown may still list this device; reject its result and re-read.
    this.#staleBefore = Math.max(this.#staleBefore, this.#lookGen);
    const listed = this.#listed.get(udid);
    if (listed !== undefined) {
      this.#listed.delete(udid);
      listed.remove();
      listed.source.gone();
    }
    if (this.#looking !== null) this.#again = true;
    else void this.refresh();
  }

  async #look() {
    if (this.#closed) return;
    const gen = ++this.#lookGen;
    if (!(await this.#hasSimctl())) {
      if (this.#closed) return;
      this.#clearRetry();
      this.#lastResult = "missing";
      this.#completedGen = gen;
      this.#finishFirst("missing");
      return;
    }
    if (this.#closed) return;
    let booted: Booted[];
    try {
      const parsed: unknown = JSON.parse(await this.#run(SIMCTL, ["list", "-j", "devices"], this.#closing.signal));
      if (this.#closed) return;
      const devices = (parsed as { devices?: unknown } | null)?.devices;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || devices === null || typeof devices !== "object" || Array.isArray(devices)) {
        throw new Error("simctl returned no devices object");
      }
      for (const list of Object.values(devices as Record<string, unknown>)) {
        if (!Array.isArray(list)) throw new Error("simctl returned a non-array device list");
      }
      booted = bootedOf(parsed);
    } catch (error) {
      if (this.#closed) return;
      const err = error as NodeJS.ErrnoException;
      const msg = (err?.message ?? String(error)).slice(0, 300);
      // No Xcode (no CoreSimulator), or CoreSimulator too busy to answer (a device booting on a loaded Mac): what is listed stays, said once.
      if (!this.#said) log.info("screens", "simctl did not list the simulators", { error: msg });
      this.#said = true;
      if (err?.code === "ENOENT" || /\bENOENT\b/.test(msg)) {
        this.#clearRetry();
        this.#lastResult = "missing";
        this.#completedGen = gen;
        if (this.#firstState !== "done") this.#finishFirst("missing");
        else this.#wake();
        return;
      }
      this.#lastError = msg;
      this.#lastResult = "failed";
      this.#completedGen = gen;
      if (this.#firstState !== "done") this.#finishFirst("failed");
      else this.#wake();
      this.#scheduleRetry();
      return;
    }
    if (this.#closed) return;
    if (gen <= this.#staleBefore) {
      this.#again = true;
      return;
    }
    // Cancel pending timer now, but keep `#retryDelay` until `#follow()` succeeds so repeated watch failures back off.
    this.#retryTimer?.();
    this.#retryTimer = null;
    const now = new Set(booted.map((b) => b.udid));
    for (const [udid, listed] of this.#listed) {
      if (now.has(udid)) continue;
      this.#listed.delete(udid);
      listed.remove();
      listed.source.gone();
    }
    for (const b of booted) {
      if (this.#closed) return;
      if (this.#listed.has(b.udid)) continue;
      const { model, size, panels, chrome } = await this.#typed(b.type);
      if (this.#closed) return;
      if (this.#listed.has(b.udid)) continue;
      if (gen <= this.#staleBefore) {
        this.#again = true;
        return;
      }
      const source = new Simulator(b, this.#o.helper!, size, this.#run, panels, chrome, { ms: OPEN_TIMEOUT_MS, after: this.#timer.after, now: this.#timer.now }, model, () => this.#discarded(b.udid));
      this.#listed.set(b.udid, { source, remove: this.#o.screens.add(source) });
      this.#wake();
    }
    if (this.#closed) return;
    this.#lastResult = "ok";
    this.#completedGen = gen;
    this.#finishFirst("done");
    this.#wake();
    const watchOk = await this.#follow();
    if (this.#closed) return;
    if (watchOk) this.#clearRetry();
    else this.#scheduleRetry();
  }

  /// A device type's model name, screen in pixels (its capabilities.plist; 0×0 when it cannot be read), panels (as its masks say
  /// them; none: no corners drawn) and case (as Xcode has it: sim-chrome.ts), read from its bundle once.
  async #typed(type: string): Promise<Typed> {
    const known = this.#types.get(type);
    if (known) return known;
    const typed: Typed = { model: "", size: { width: 0, height: 0 }, panels: [], chrome: [] };
    if (this.#closed) return typed;
    try {
      const types = JSON.parse(await this.#run(SIMCTL, ["list", "-j", "devicetypes"], this.#closing.signal)).devicetypes as { identifier?: string; name?: string; bundlePath?: string }[];
      if (this.#closed) return typed;
      const found = types.find((t) => t.identifier === type);
      if (typeof found?.name === "string" && found.name !== "") typed.model = found.name;
      const bundle = found?.bundlePath;
      if (bundle) {
        if (this.#closed) return typed;
        const capabilities = JSON.parse(await this.#run("plutil", ["-convert", "json", "-o", "-", join(bundle, "Contents/Resources/capabilities.plist")], this.#closing.signal));
        if (this.#closed) return typed;
        typed.size = screenOf(capabilities);
        const dir = join(bundle, "Contents/Resources");
        const masks = (await readdir(dir)).filter((f) => f.endsWith(".pdf") && !f.startsWith("sensor_bar"));
        if (this.#closed) return typed;
        typed.panels = (await Promise.all(masks.map(async (f) => panelOf(await readFile(join(dir, f)))))).flatMap((p) => p ?? []);
        if (this.#closed) return typed;
        const profile = JSON.parse(await this.#run("plutil", ["-convert", "json", "-o", "-", join(dir, "profile.plist")], this.#closing.signal));
        if (this.#closed) return typed;
        const sensor = typeof profile?.sensorBarImage === "string" ? profile.sensorBarImage : null;
        const cases = await Promise.all(displaysOf(capabilities, profile).map((d) => chromeOf(d, dir, sensor)));
        if (this.#closed) return typed;
        typed.chrome = cases.flatMap((c) => c ?? []);
      }
    } catch {}
    if (this.#closed) return typed;
    if (typed.model === "") typed.model = deviceTypeName(type);
    this.#types.set(type, typed);
    return typed;
  }

  async #dirMissing(dir: string): Promise<boolean> {
    try {
      return !(await stat(dir)).isDirectory();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      return code === "ENOENT" || code === "ENOTDIR";
    }
  }

  async #onWatchError(dir: string) {
    if (this.#closed) return;
    if (await this.#dirMissing(dir)) return;
    if (this.#closed || this.#watchers.has(dir)) return;
    if (this.#retryTimer === null) this.#scheduleRetry();
  }

  /// Watches the devices' folder (a device made or deleted) and each device's (its device.plist rewritten as it boots
  /// or shuts down; not what is below, which a running device writes all the time).
  async #follow(): Promise<boolean> {
    if (this.#closed) return true;
    const dirs = new Set([this.#devices]);
    try {
      for (const e of await readdir(this.#devices, { withFileTypes: true })) if (e.isDirectory() && /^[0-9A-F-]{36}$/i.test(e.name)) dirs.add(join(this.#devices, e.name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        // No devices' folder (no simulators): nothing to watch.
        for (const w of this.#watchers.values()) w.close();
        this.#watchers.clear();
        return true;
      }
      return false;
    }
    if (this.#closed) return true;
    for (const [dir, w] of this.#watchers) {
      if (dirs.has(dir)) continue;
      w.close();
      this.#watchers.delete(dir);
    }
    let failed = false;
    for (const dir of dirs) {
      if (this.#closed) return true;
      if (this.#watchers.has(dir)) continue;
      try {
        const w = this.#watch(dir, (_event, name) => {
          if (dir === this.#devices || name === null || String(name).startsWith("device.plist")) this.#changed();
        });
        w.on("error", () => {
          if (this.#watchers.get(dir) === w) this.#watchers.delete(dir);
          try { w.close(); } catch {}
          if (!this.#closed) void this.#onWatchError(dir);
        });
        this.#watchers.set(dir, w);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR" && !(await this.#dirMissing(dir))) {
          failed = true;
        }
      }
    }
    return !failed;
  }

  /// Something changed on disk: looked at once it settles (a boot rewrites device.plist a few times).
  #changed() {
    // CoreSimulator's own writes, waited on in the machine's time.
    this.#soon?.();
    this.#soon = this.#timer.after(300, () => { // timer: debounce CoreSimulator device.plist bursts (300 ms)
      this.#soon = null;
      void this.refresh();
    });
  }

  /// The station stopping: live views are told `stopping` first (when `stopping` is wired), then nothing is followed and every source is gone.
  close() {
    this.#stopping();
    this.#closed = true;
    this.#closing.abort();
    this.#soon?.();
    this.#soon = null;
    this.#clearRetry();
    this.#wake();
    for (const w of this.#watchers.values()) w.close();
    this.#watchers.clear();
    for (const listed of this.#listed.values()) {
      listed.remove();
      listed.source.gone();
    }
    this.#listed.clear();
  }
}

/// How long a view's opening (the helper's first message) is waited for: a helper stuck on CoreSimulator (a `simctl io`
/// that never ends) would otherwise hold the one who asked, and the socket, for ever.
export const OPEN_TIMEOUT_MS = 30_000;

/// `f` once, `ms` from now; the returned function calls it off (`wall.after`; a test's own).
export type After = (ms: number, f: () => void) => () => void;

/// One booted simulator: a view is a connection to the helper's `simulator.view`.
export class Simulator implements ScreenSource {
  readonly id: string;
  readonly kind = "simulator" as const;
  /// A preview opens as any view does: nothing to wake.
  readonly peek = true;
  /// Its apps' logs and their restart, for a person debugging one.
  readonly debug: SimDebug;
  readonly poses: boolean;
  readonly panels: Panel[];
  readonly chrome: ChromeSource[];
  readonly model?: string;
  readonly #device: Booted;
  readonly #helper: HelperApp;
  readonly #simctl: Run;
  /// When it was listed: its boot where simctl does not say it.
  readonly #listedAt = wall.now();
  #size: { width: number; height: number };
  readonly #views = new Set<HelperView>();
  /// Fast-end accounting shared by regular views of this simulator while it stays booted (CaptureStrikes).
  readonly #strikes = new CaptureStrikes();
  /// Separate fast-end accounting for preview (`peek`) views so previews never spend regular views' strikes.
  readonly #peekStrikes = new CaptureStrikes();
  readonly #onDiscard: (() => void) | undefined;
  readonly #opening: { ms: number; after: After; now?: () => number };

  constructor(device: Booted, helper: HelperApp, size: { width: number; height: number }, simctl: Run = run, panels: Panel[] = [], chrome: ChromeSource[] = [], opening: { ms: number; after: After; now?: () => number } = { ms: OPEN_TIMEOUT_MS, after: wall.after }, model = "", onDiscard?: () => void) {
    this.id = `simulator:${device.udid}`;
    this.debug = new SimDebug(SIMCTL, device.udid, simctl, () => this.#picture());
    this.poses = device.type.endsWith(".iPhone-Duo");
    this.panels = panels;
    this.chrome = chrome;
    if (model !== "") this.model = model;
    this.#device = device;
    this.#helper = helper;
    this.#simctl = simctl;
    this.#size = size;
    this.#opening = opening;
    this.#onDiscard = onDiscard;
  }

  title(): string {
    return `${this.#device.name} · ${this.#device.runtime}`;
  }

  since(): number {
    return this.#device.bootedAt ?? this.#listedAt;
  }

  /// Shut down from a person's app (one left running, the core's `longJobs`): it leaves the list as CoreSimulator says
  /// it shut down.
  async discard(): Promise<void> {
    await this.#simctl(SIMCTL, ["shutdown", this.#device.udid]);
    this.#onDiscard?.();
  }

  size(): { width: number; height: number } {
    return this.#size;
  }

  async open(options: ViewOptions): Promise<ScreenView> {
    // H.264 (the helper's encoder; H.265 where asked and this Mac has it), else a JPEG a picture (an agent's view, a
    // preview: a card that also takes a video still gets JPEGs).
    const codec = codecFor(options, ["h265", "h264", "jpeg"]);
    if (codec === undefined) throw new ScreenRefused(415, "station.screen.codec", { codec: "H.264, JPEG" });
    const socket = await this.#helper.connect({ op: "simulator.view", udid: this.#device.udid, codec, maxWidth: options.maxWidth, maxHeight: options.maxHeight, ...(options.bitrate ? { bitrate: Math.round(options.bitrate) } : {}), ...(options.fps ? { fps: options.fps } : {}) });
    const strikes = options.peek === true ? this.#peekStrikes : this.#strikes;
    const view = new HelperView(codec, socket, () => this.#views.delete(view), new SimInput(), "CoreSimulator", false, false, strikes, this.#opening.now);
    this.#views.add(view);
    let stop = () => {};
    try {
      // (the helper's own wait on the device, given up on: the view closed below, its socket with it)
      const late = new Promise<never>((_, reject) => (stop = this.#opening.after(this.#opening.ms, () => reject(new Error(`the simulator's view did not open in ${this.#opening.ms} ms`)))));
      await Promise.race([view.ready, late]);
      return view;
    } catch (error) {
      view.close();
      log.warn("screens", "a simulator's view did not open", { udid: this.#device.udid, error: (error as Error).message });
      throw new ScreenRefused(503, "station.screen.failed", { said: (error as Error).message });
    } finally {
      stop();
    }
  }

  /// Its screen as a view has it, as large as the device's own: a view of its own for one picture.
  async #picture(): Promise<Uint8Array> {
    const { width, height } = this.#size;
    const view = await this.open({ maxWidth: width || 4096, maxHeight: height || 4096, codecs: ["jpeg"] });
    try {
      const frame = await view.next();
      if (frame === null) throw new Error("the simulator's view ended");
      return frame.data;
    } finally {
      view.close();
    }
  }

  /// It shut down (or the station stops): its views end.
  gone() {
    this.debug.close();
    for (const view of [...this.#views]) view.close();
  }
}
