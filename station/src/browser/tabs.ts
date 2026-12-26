// The tabs of the station's browser, as its DevTools tell of them (Target.setDiscoverTargets on the station's own
// connection): listed to the agents, and each a screen source (`browser:<targetId>`) in the station's Screens while it
// is there, saying the session that opened it (owners.ts) and closed from a person's app.
import { ScreenRefused } from "../screens/hub.ts";
import { CaptureStrikes } from "../screens/capture-strikes.ts";
import type { HelperApp } from "../helper/app.ts";
import type { ClipType, EndVerdict, ScreenSource, ScreenView, Screens, ViewOptions } from "../screens/source.ts";
import { wall } from "../ops/fibers.ts";
import type { Cdp, CdpEvent } from "./cdp.ts";
import type { Owners } from "./owners.ts";
import { addressOrSearch, siteOfBrowserUrl } from "./url.ts";
import { TabView, viewportOf } from "./view.ts";

/// `session`: the session that opened it, when known.
export type TabInfo = { id: string; title: string; url: string; attached: boolean; session?: string };

export type TargetSnapshot = {
  targetId: string;
  type?: string;
  title?: string;
  url?: string;
  attached?: boolean;
  openerId?: string;
  browserContextId?: string;
};

export type UserTabHooks = {
  targetCreated(info: TargetSnapshot): string | undefined;
  targetInfoChanged(info: TargetSnapshot): boolean;
  targetDestroyed(targetId: string): boolean;
  refreshTitles(infos: TargetSnapshot[]): void;
};

/// What the tabs need of the browser.
export type TabsParts = {
  /// The station's connection to the browser (its watch on the targets).
  cdp: Cdp;
  /// Where the tabs are added as screens (a registry made by `makeScreens`: its `changed` says a title changed).
  screens?: Screens & { changed?(): void };
  /// A new connection to the browser, for a view of its own.
  connect(): Promise<Cdp>;
  /// Milliseconds.
  now(): number;
  /// Something happened in the browser (a tab came, went, was navigated), or a view opened or ended.
  activity(): void;
  /// `f` once, `ms` from now (Chrome's time: the machine's); the function returned calls it off.
  later?(ms: number, f: () => void): () => void;
  /// Which session opened each tab of the station's own context; none: not known.
  owners?: Owners;
  /// The session whose chat's context a browser context is (browsers.ts).
  contextOwner?: (browserContextId: string | undefined) => string | undefined;
  /// The workspace a browser context belongs to when it has no chat session (e.g. login tabs: null = home workspace).
  contextWorkspace?: (browserContextId: string | undefined) => string | null | undefined;
  /// The workspace a default-context tab belongs to (e.g. machine login tabs without an isolated context).
  tabWorkspace?: (targetId: string) => string | null | undefined;
  usedTab?: (session: string, targetId: string) => void;
  /// Whether tab `targetId`'s context has a passkey of relying party `rpId` its authenticator signs (passkeys.ts).
  ownPasskey?: (targetId: string, rpId: string) => boolean;
  /// Claims and tracks persistent user pages (`user-tabs.ts`) so they stay separate from agent tabs.
  userTabs?: UserTabHooks;
  /// macOS still.fail Helper for hardware H.264 browser encoding (`frames.encode`).
  helper?: HelperApp | null;
  /// Tab `targetId` crashed (Chrome's `status`: `killed` when its renderer was killed, by the kernel for memory too).
  crashed?: (targetId: string, status: string) => void;
  /// Put before a tab's target id in its screen's id (`browser:<prefix><targetId>`): an account's own Chrome's
  /// (account-browsers.ts), whose target ids may be another Chrome's too.
  screenPrefix?: string;
  /// Whether a tab just come is among the screens (none: every one not of an isolated context).
  publish?: (targetId: string) => boolean;
};

/// How long a tab's capture-end target check waits for `Target.getTargets`.
export const CHROME_END_CHECK_MS = 5_000;

/// Chrome tells of a tab's new address, not of its title, which the page sets after (Chrome 155): the titles are read
/// again this long after a tab came or changed.
const TITLES_AFTER_MS = [1000, 5000];
/// How long a tab just created is waited for (`arrived`).
const ARRIVE_MS = 3000;

type ActiveView = {
  targetId: string;
  view: TabView;
  children: Set<(screenId: string) => void>;
};

/// A tab as a screen source.
class Tab implements ScreenSource {
  readonly id: string;
  readonly kind = "browser" as const;
  readonly peek = true;
  info: { targetId: string; title: string; url: string; attached: boolean };
  #size = { width: 0, height: 0 };
  readonly #strikes = new CaptureStrikes();
  readonly #tabs: Tabs;

  constructor(tabs: Tabs, info: Tab["info"]) {
    this.#tabs = tabs;
    this.info = info;
    this.id = `browser:${tabs.screenPrefix}${info.targetId}`;
  }

  title(): string {
    return this.info.title || this.info.url;
  }

  site(): string | undefined {
    return siteOfBrowserUrl(this.info.url);
  }

  address(): string {
    return this.info.url;
  }

  size() {
    return this.#size;
  }

  /// Text: what the page copies is heard (view.ts COPY_HOOK), what the viewer pastes is inserted where its focus is.
  clipboard(): ClipType[] {
    return ["text"];
  }

  /// Its viewport, as measured or as a view's frames say it: the screens' watchers hear when it changed.
  sized(size: { width: number; height: number }) {
    if (size.width === this.#size.width && size.height === this.#size.height) return;
    this.#size = size;
    this.#tabs.resized(this);
  }

  open(options: ViewOptions): Promise<ScreenView> {
    return this.#tabs.open(this, options);
  }

  reopenAfter(endedAt: number, openedAt: number, signal: AbortSignal): Promise<EndVerdict> {
    return this.#tabs.reopenAfterTab(this, endedAt, openedAt, signal);
  }

  strike(endedAt: number, openedAt: number): boolean {
    return this.#strikes.strike(endedAt, openedAt, endedAt - openedAt);
  }

  resetStrikes() {
    this.#strikes.reset();
  }

  openedBy(): string | undefined {
    return this.#tabs.ownerOf(this.info.targetId);
  }

  workspace(): string | null | undefined {
    return this.#tabs.workspaceOf(this.info.targetId);
  }

  openUrl(rawUrl: string): Promise<void> {
    const url = addressOrSearch(rawUrl);
    if (url === null) throw new ScreenRefused(400, "station.screen.badUrl");
    return this.#tabs.navigateTarget(this.info.targetId, url);
  }

  reload(): Promise<void> {
    return this.#tabs.reloadTarget(this.info.targetId);
  }

  back(): Promise<void> {
    return this.#tabs.historyTarget(this.info.targetId, -1);
  }

  forward(): Promise<void> {
    return this.#tabs.historyTarget(this.info.targetId, 1);
  }

  discard(): Promise<void> {
    return this.#tabs.closeTab(this.info.targetId);
  }
}

export class Tabs {
  readonly #p: TabsParts;
  readonly #tabs = new Map<string, { tab: Tab; remove: () => void; attached: boolean }>();
  readonly #isolatedContexts = new Set<string>();
  readonly #liveTargets = new Set<string>();
  /// The browser context of every target told of (pages, frames, workers): whose chat's it is (gate.ts).
  readonly #contexts = new Map<string, string>();
  /// Inherited workspace for popups opened from a non-session tab (e.g. a joined workspace login tab's OAuth popup).
  readonly #inheritedWorkspaces = new Map<string, string | null>();
  readonly #views = new Set<ActiveView>();
  /// Per-target token of the active view that owns `Emulation.setDeviceMetricsOverride`, so overlapping reopens never clear a newer fit.
  readonly #fitOwners = new Map<string, number>();
  #fitSeq = 0;
  #unlisten: () => void = () => {};
  #closed = false;
  #cdpClosed = false;
  readonly #cdpCloseWaiters = new Set<() => void>();
  /// Past the tabs that were there at start (told as created): what comes now is the browser being used.
  #ready = false;
  #rereads: (() => void)[] = [];
  /// Who waits for a tab to come (`arrived`), by its target id.
  readonly #awaited = new Map<string, (() => void)[]>();
  #helper: HelperApp | null;

  constructor(p: TabsParts) {
    this.#p = p;
    this.#helper = p.helper ?? null;
    void p.cdp.closed.then(() => {
      this.#cdpClosed = true;
      for (const wake of [...this.#cdpCloseWaiters]) wake();
      this.#cdpCloseWaiters.clear();
    });
  }

  get screenPrefix(): string {
    return this.#p.screenPrefix ?? "";
  }

  useHelper(helper: HelperApp | null) {
    this.#helper = helper;
  }

  /// Starts watching: the tabs there now come as created.
  async start() {
    if (this.#closed) return;
    const unlisten = this.#p.cdp.on((e) => this.#heard(e));
    this.#unlisten = unlisten;
    try {
      await this.#p.cdp.send("Target.setDiscoverTargets", { discover: true });
    } catch (e) {
      if (this.#unlisten === unlisten) {
        this.#unlisten = () => {};
        unlisten();
      }
      throw e;
    }
    if (this.#closed) return;
    this.#ready = true;
    // Those of tabs closed while no station process watched are forgotten.
    this.#p.owners?.keep(new Set(this.#tabs.keys()));
  }

  list(): TabInfo[] {
    return [...this.#tabs.values()].map(({ tab }) => {
      const session = this.ownerOf(tab.info.targetId);
      return { id: tab.info.targetId, title: tab.info.title, url: tab.info.url, attached: tab.info.attached, ...(session ? { session } : {}) };
    });
  }

  /// Whether tab `targetId` is there (among the agent/station tabs).
  has(targetId: string): boolean {
    return this.#tabs.has(targetId);
  }

  /// Resolves once tab `targetId` is there (a tab just created: Chrome may answer before it tells of it), or after
  /// `ms` all the same.
  arrived(targetId: string, ms = ARRIVE_MS): Promise<void> {
    if (this.#closed || this.#tabs.has(targetId) || this.#liveTargets.has(targetId)) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let stop = () => {};
      const done = () => {
        if (settled) return;
        settled = true;
        stop();
        const left = (this.#awaited.get(targetId) ?? []).filter((w) => w !== done);
        if (left.length > 0) this.#awaited.set(targetId, left);
        else this.#awaited.delete(targetId);
        resolve();
      };
      this.#awaited.set(targetId, [...(this.#awaited.get(targetId) ?? []), done]);
      stop = (this.#p.later ?? wall.after)(ms, () => done());
      if (settled) stop();
    });
  }

  /// The session whose tab `targetId` is: its context's chat's, else the one that opened it in the station's own.
  ownerOf(targetId: string): string | undefined {
    return this.#p.contextOwner?.(this.#contexts.get(targetId)) ?? this.#p.owners?.of(targetId);
  }

  /// The workspace a non-session tab belongs to (e.g. login tabs: null = home workspace, string = joined workspace).
  /// An unattributed non-user tab (e.g. left over across a Chrome resume) defaults to home workspace (`null`) so it
  /// is never exposed to joined workspaces.
  workspaceOf(targetId: string): string | null | undefined {
    const byCtx = this.#p.contextWorkspace?.(this.#contexts.get(targetId));
    if (byCtx !== undefined) return byCtx;
    const byTab = this.#p.tabWorkspace?.(targetId);
    if (byTab !== undefined) return byTab;
    if (this.#inheritedWorkspaces.has(targetId)) return this.#inheritedWorkspaces.get(targetId);
    return this.ownerOf(targetId) === undefined ? null : undefined;
  }

  /// The browser context of target `targetId`, when it was told of.
  contextOf(targetId: string): string | undefined {
    return this.#contexts.get(targetId);
  }

  /// Tab `targetId` was opened by `session` (its connection said so): the screens' watchers hear, once it is there.
  owned(targetId: string, session: string) {
    if (this.#p.owners?.set(targetId, session) !== true) return;
    const known = this.#tabs.get(targetId);
    if (known !== undefined) this.#retitled(known);
  }

  /// The tabs `session` opened that are there now.
  ofSession(session: string): string[] {
    return [...this.#tabs.keys()].filter((id) => this.ownerOf(id) === session);
  }

  /// Closes tab `targetId` (it leaves the screens as Chrome tells it went).
  async closeTab(targetId: string): Promise<void> {
    if (this.#closed || !this.#tabs.has(targetId)) throw new Error("This tab is closed.");
    await this.#p.cdp.send("Target.closeTarget", { targetId });
  }

  /// Closes any live Chrome target `targetId` (used by `UserTabs` when sleeping or discarding).
  async closeTarget(targetId: string): Promise<void> {
    if (this.#closed) return;
    await this.#p.cdp.send("Target.closeTarget", { targetId });
  }

  /// Closes any open `ScreenView`s attached to `targetId`.
  closeViewsOf(targetId: string) {
    for (const active of [...this.#views]) {
      if (active.targetId === targetId) active.view.close();
    }
  }

  /// Fail-closed isolation: detaches every screen belonging to Chrome `browserContextId` `ctx`, closes active views,
  /// and suppresses screen publication for new targets in `ctx` until `restoreContext(ctx)` is called.
  isolateContext(ctx: string) {
    this.#isolatedContexts.add(ctx);
    for (const [targetId, known] of this.#tabs) {
      if (this.#contexts.get(targetId) !== ctx) continue;
      this.closeViewsOf(targetId);
      if (known.attached) {
        known.attached = false;
        known.remove();
        known.remove = () => {};
      }
    }
  }

  /// Re-publishes live tabs in Chrome `browserContextId` `ctx` once revoked sign-ins have been cleared.
  restoreContext(ctx: string) {
    if (!this.#isolatedContexts.delete(ctx)) return;
    if (this.#closed) return;
    for (const [targetId, known] of this.#tabs) {
      if (this.#contexts.get(targetId) !== ctx || known.attached) continue;
      known.remove = this.#p.screens?.add(known.tab) ?? (() => {});
      known.attached = true;
    }
  }

  #assertNotIsolated(targetId: string) {
    const ctx = this.#contexts.get(targetId);
    if (ctx !== undefined && this.#isolatedContexts.has(ctx)) {
      throw new ScreenRefused(503, "station.screen.isolated");
    }
  }

  /// Navigates a live target to `url`.
  async navigateTarget(targetId: string, url: string): Promise<void> {
    this.#assertNotIsolated(targetId);
    if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
      throw new ScreenRefused(404, "station.screen.notFound");
    }
    const cdp = await this.#p.connect();
    try {
      this.#assertNotIsolated(targetId);
      if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
        throw new ScreenRefused(404, "station.screen.notFound");
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await cdp.send("Page.navigate", { url }, sessionId);
    } finally {
      cdp.close();
    }
    if (this.#closed) return;
    this.#titlesLater();
    this.#p.activity();
  }

  /// Reloads a live target.
  async reloadTarget(targetId: string): Promise<void> {
    this.#assertNotIsolated(targetId);
    if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
      throw new ScreenRefused(404, "station.screen.notFound");
    }
    const cdp = await this.#p.connect();
    try {
      this.#assertNotIsolated(targetId);
      if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
        throw new ScreenRefused(404, "station.screen.notFound");
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      await cdp.send("Page.reload", {}, sessionId);
    } finally {
      cdp.close();
    }
    if (this.#closed) return;
    this.#titlesLater();
    this.#p.activity();
  }

  /// Goes `delta` steps through a live target's history (-1 back, 1 forward), as a browser's arrows do; nothing where
  /// its history has no page there.
  async historyTarget(targetId: string, delta: number): Promise<void> {
    this.#assertNotIsolated(targetId);
    if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
      throw new ScreenRefused(404, "station.screen.notFound");
    }
    const cdp = await this.#p.connect();
    try {
      this.#assertNotIsolated(targetId);
      if (this.#closed || (!this.#tabs.has(targetId) && !this.#liveTargets.has(targetId))) {
        throw new ScreenRefused(404, "station.screen.notFound");
      }
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      const history = (await cdp.send("Page.getNavigationHistory", {}, sessionId)) as { currentIndex?: unknown; entries?: unknown };
      const entries = Array.isArray(history.entries) ? (history.entries as { id?: unknown }[]) : [];
      const at = typeof history.currentIndex === "number" ? history.currentIndex + delta : -1;
      const entry = entries[at];
      if (entry === undefined || typeof entry.id !== "number") return;
      await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, sessionId);
    } finally {
      cdp.close();
    }
    if (this.#closed) return;
    this.#titlesLater();
    this.#p.activity();
  }

  /// How many views of the tabs are open.
  viewing(): number {
    return this.#views.size;
  }

  /// Performs one bounded `Target.getTargets` check for `targetId` over the existing control connection.
  async probeTarget(targetId: string, signal: AbortSignal, expectedContext?: string): Promise<"present" | "missing" | "closed" | "aborted" | { failed: string }> {
    if (signal.aborted) return "aborted";
    if (this.#closed || this.#cdpClosed) return "closed";
    const local = new AbortController();
    let cancelTimer = () => {};
    let onAbort = () => {};
    let onClose = () => {};
    try {
      const closed = new Promise<"closed">((resolve) => {
        onClose = () => {
          local.abort();
          resolve("closed");
        };
        this.#cdpCloseWaiters.add(onClose);
      });
      // timer: one 5 s deadline for the capture-end Target.getTargets check
      const timedOut = new Promise<{ failed: string }>((resolve) => {
        cancelTimer = (this.#p.later ?? wall.after)(CHROME_END_CHECK_MS, () => {
          local.abort();
          resolve({ failed: "Chrome did not list its tabs in time" });
        });
      });
      const aborted = new Promise<"aborted">((resolve) => {
        onAbort = () => {
          local.abort();
          resolve("aborted");
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const asked = this.#p.cdp.send("Target.getTargets", {}, undefined, { signal: local.signal, timeoutMs: CHROME_END_CHECK_MS }).then(
        (res: any): "present" | "missing" | { failed: string } => {
          if (res === null || typeof res !== "object" || !Array.isArray(res.targetInfos)) {
            return { failed: "Chrome did not return its targets" };
          }
          const hit = res.targetInfos.find((info: any) => info?.targetId === targetId && info?.type === "page");
          if (hit === undefined) return "missing";
          if (expectedContext === undefined) return "present";
          if (hit.browserContextId === expectedContext) return "present";
          if (typeof hit.browserContextId === "string") return "missing";
          return { failed: "Chrome did not return its targets" };
        },
        async (): Promise<"closed" | "aborted" | { failed: string }> => {
          if (signal.aborted) return "aborted";
          if (this.#closed || this.#cdpClosed) return "closed";
          // Yield one microtask so the single cached `cdp.closed` callback updates `#cdpClosed` without attaching a new `.then`.
          await Promise.resolve();
          if (this.#closed || this.#cdpClosed) return "closed";
          return { failed: "Chrome did not list its tabs" };
        },
      );
      return await Promise.race([asked, closed, timedOut, aborted]);
    } finally {
      cancelTimer();
      signal.removeEventListener("abort", onAbort);
      this.#cdpCloseWaiters.delete(onClose);
      local.abort();
    }
  }

  /// Decides whether a tab whose capture ended while the client link stayed open should end as `gone`, silently reopen,
  /// or fail with a message (never counting a strike or declaring `gone` on timeout/unreadable responses).
  async reopenAfterTab(tab: Tab, endedAt: number, openedAt: number, signal: AbortSignal): Promise<EndVerdict> {
    if (signal.aborted) return { failed: "aborted" };
    const id = tab.info.targetId;
    const known = this.#tabs.get(id);
    if (known === undefined || known.tab !== tab || !known.attached) return "gone";
    const status = await this.probeTarget(id, signal, this.#contexts.get(id));
    if (signal.aborted || status === "aborted") return { failed: "aborted" };
    const after = this.#tabs.get(id);
    if (after === undefined || after.tab !== tab || !after.attached) return "gone";
    if (status === "closed") return "gone";
    if (status === "missing") {
      this.#dropTab(id);
      return "gone";
    }
    if (status === "present") return tab.strike(endedAt, openedAt) ? "reopen" : { failed: "" };
    return status;
  }

  #dropTab(targetId: string) {
    const known = this.#tabs.get(targetId);
    if (known === undefined) return;
    known.tab.resetStrikes();
    this.#tabs.delete(targetId);
    this.#liveTargets.delete(targetId);
    this.#fitOwners.delete(targetId);
    this.#contexts.delete(targetId);
    this.#inheritedWorkspaces.delete(targetId);
    this.#p.owners?.drop(targetId);
    known.remove();
    if (this.#ready) this.#p.activity();
    this.#titlesLater();
  }

  /// Stops watching: every tab leaves the screens, every view ends.
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#unlisten();
    this.#unlisten = () => {};
    for (const stop of this.#rereads.splice(0)) stop();
    for (const wake of [...this.#cdpCloseWaiters]) wake();
    this.#cdpCloseWaiters.clear();
    for (const active of [...this.#views]) active.view.close();
    this.#views.clear();
    for (const { remove } of this.#tabs.values()) remove();
    this.#tabs.clear();
    this.#liveTargets.clear();
    this.#contexts.clear();
    this.#inheritedWorkspaces.clear();
    this.#fitOwners.clear();
    this.#isolatedContexts.clear();
    for (const waiters of [...this.#awaited.values()]) for (const done of waiters) done();
    this.#awaited.clear();
  }

  open(tab: Tab, options: ViewOptions): Promise<ScreenView> {
    if (this.#closed || !this.#tabs.has(tab.info.targetId)) return Promise.reject(new Error("This tab is closed."));
    const ctx = this.#contexts.get(tab.info.targetId);
    if (ctx !== undefined && this.#isolatedContexts.has(ctx)) return Promise.reject(new ScreenRefused(503, "station.screen.isolated"));
    return this.openTarget(tab.info.targetId, options, {
      sized: (size) => tab.sized(size),
      used: () => {
        const owner = this.ownerOf(tab.info.targetId);
        if (owner) this.#p.usedTab?.(owner, tab.info.targetId);
      },
    });
  }

  async openTarget(
    targetId: string,
    options: ViewOptions,
    hooks: { sized(size: { width: number; height: number }): void; used?(): void; ended?(): void },
  ): Promise<ScreenView> {
    if (!options.codecs.includes("jpeg") && !options.codecs.includes("h264")) throw new Error("A tab of the station's browser is seen as H.264 or JPEG frames, which this viewer does not take.");
    if (this.#closed) throw new Error("This tab is closed.");
    this.#assertNotIsolated(targetId);
    const cdp = await this.#p.connect();
    let view: TabView | null = null;
    let active: ActiveView | null = null;
    let returned = false;
    let viewEnded = false;
    try {
      if (this.#closed) throw new Error("This tab is closed.");
      this.#assertNotIsolated(targetId);
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      if (this.#closed) throw new Error("This tab is closed.");
      this.#assertNotIsolated(targetId);
      const children = new Set<(screenId: string) => void>();
      view = new TabView({
        cdp, session: sessionId, targetId, now: () => this.#p.now(),
        helper: this.#helper,
        fitSlot: {
          claim: () => {
            const token = ++this.#fitSeq;
            this.#fitOwners.set(targetId, token);
            return token;
          },
          releaseIfOwner: (token: number) => {
            if (this.#fitOwners.get(targetId) !== token) return false;
            this.#fitOwners.delete(targetId);
            return true;
          },
          clearActive: () => this.#fitOwners.delete(targetId),
        },
        ...(this.#p.ownPasskey ? { ownPasskey: (rpId: string) => this.#p.ownPasskey!(targetId, rpId) } : {}),
        sized: (size) => hooks.sized(size),
        used: () => hooks.used?.(),
        ended: () => {
          viewEnded = true;
          if (active) this.#views.delete(active);
          children.clear();
          if (returned) hooks.ended?.();
          if (!this.#closed) this.#p.activity();
        },
      });
      view.watchChild = (heard: (screenId: string) => void) => {
        children.add(heard);
        return () => children.delete(heard);
      };
      active = { targetId, view, children };
      this.#views.add(active);
      this.#p.activity();
      await view.start(options);
      this.#assertNotIsolated(targetId);
      if (this.#closed || viewEnded) throw new Error("This tab is closed.");
      returned = true;
      return view;
    } catch (e) {
      if (active) this.#views.delete(active);
      if (view) view.close();
      else cdp.close();
      throw e;
    }
  }

  #heard(e: CdpEvent) {
    if (e.sessionId !== undefined) return;
    const activity = () => {
      this.#titlesLater();
      if (this.#ready) this.#p.activity();
    };
    const info = e.params?.targetInfo;
    if (typeof info?.targetId === "string" && typeof info.browserContextId === "string") this.#contexts.set(info.targetId, info.browserContextId);
    if (e.method === "Target.targetDestroyed") this.#fitOwners.delete(e.params?.targetId);
    if (e.method === "Target.targetDestroyed" && !this.#tabs.has(e.params?.targetId)) this.#contexts.delete(e.params?.targetId);
    switch (e.method) {
      case "Target.targetCreated":
        if (info?.type !== "page") return;
        this.#liveTargets.add(info.targetId);
        {
          const claimed = this.#p.userTabs?.targetCreated(info);
          if (claimed !== undefined) {
            for (const done of this.#awaited.get(info.targetId) ?? []) done();
            if (typeof info.openerId === "string") this.#notifyChild(info.openerId, claimed);
            activity();
            return;
          }
        }
        if (!this.#tabs.has(info.targetId)) {
          // A tab a page opened (a link to a new window, a popup) inherits its opener's session or workspace.
          const opener = typeof info.openerId === "string" ? this.ownerOf(info.openerId) : undefined;
          if (opener !== undefined) this.#p.owners?.set(info.targetId, opener);
          else if (typeof info.openerId === "string") {
            const openerWs = this.workspaceOf(info.openerId);
            if (openerWs !== undefined) this.#inheritedWorkspaces.set(info.targetId, openerWs);
          }
          const tab = new Tab(this, { targetId: info.targetId, title: info.title ?? "", url: info.url ?? "", attached: Boolean(info.attached) });
          const isolated = (typeof info.browserContextId === "string" && this.#isolatedContexts.has(info.browserContextId)) || this.#p.publish?.(info.targetId) === false;
          const remove = isolated ? (() => {}) : (this.#p.screens?.add(tab) ?? (() => {}));
          this.#tabs.set(info.targetId, { tab, remove, attached: !isolated });
          void this.measureTarget(info.targetId, (s) => tab.sized(s), () => tab.size().width);
          for (const done of this.#awaited.get(info.targetId) ?? []) done();
          if (typeof info.openerId === "string") this.#notifyChild(info.openerId, tab.id);
        }
        activity();
        return;
      case "Target.targetInfoChanged": {
        if (info && this.#p.userTabs?.targetInfoChanged(info)) {
          activity();
          return;
        }
        const known = info ? this.#tabs.get(info.targetId) : undefined;
        if (known === undefined) return;
        const before = known.tab.title();
        const beforeUrl = known.tab.info.url;
        known.tab.info = { targetId: info.targetId, title: info.title ?? "", url: info.url ?? "", attached: Boolean(info.attached) };
        if (known.tab.title() !== before || known.tab.info.url !== beforeUrl) this.#retitled(known);
        activity();
        return;
      }
      case "Target.targetCrashed": {
        const targetId = e.params?.targetId;
        if (typeof targetId === "string" && this.#tabs.has(targetId)) this.#p.crashed?.(targetId, String(e.params?.status ?? ""));
        return;
      }
      case "Target.targetDestroyed": {
        const targetId = e.params?.targetId;
        if (typeof targetId === "string") this.#liveTargets.delete(targetId);
        if (typeof targetId === "string" && this.#p.userTabs?.targetDestroyed(targetId)) {
          this.#contexts.delete(targetId);
          activity();
          return;
        }
        if (typeof targetId === "string") this.#dropTab(targetId);
        return;
      }
    }
  }

  #notifyChild(openerTargetId: string, childScreenId: string) {
    for (const active of this.#views) {
      if (active.targetId === openerTargetId) {
        for (const heard of [...active.children]) heard(childScreenId);
      }
    }
  }

  /// The titles read again a little later (and again after that), once a tab came or changed.
  #titlesLater() {
    for (const stop of this.#rereads.splice(0)) stop();
    if (this.#closed) return;
    const later = this.#p.later ?? wall.after;
    this.#rereads = TITLES_AFTER_MS.map((ms) => later(ms, () => void this.#titles()));
  }

  async #titles() {
    if (this.#closed) return;
    const { targetInfos } = await this.#p.cdp.send("Target.getTargets").catch(() => ({ targetInfos: [] }));
    if (this.#closed) return;
    const infos: TargetSnapshot[] = Array.isArray(targetInfos) ? targetInfos : [];
    this.#p.userTabs?.refreshTitles(infos);
    for (const info of infos) {
      const known = this.#tabs.get(info.targetId);
      if (known === undefined || ((info.title ?? "") === known.tab.info.title && (info.url ?? known.tab.info.url) === known.tab.info.url)) continue;
      const before = known.tab.title();
      const beforeUrl = known.tab.info.url;
      known.tab.info = { ...known.tab.info, title: info.title ?? "", url: info.url ?? known.tab.info.url };
      if (known.tab.title() !== before || known.tab.info.url !== beforeUrl) this.#retitled(known);
    }
  }

  /// A tab's size changed: the screens' watchers hear of it.
  resized(tab: Tab) {
    const known = this.#tabs.get(tab.info.targetId);
    if (known !== undefined && known.tab === tab) this.#retitled(known);
  }

  /// Where tab `targetId` is now (its address), or null where there is no such tab.
  urlOf(targetId: string): string | null {
    return this.#tabs.get(targetId)?.tab.address() ?? null;
  }

  /// A tab's title changed: the screens' watchers hear of it.
  #retitled(known: { tab: Tab; remove: () => void; attached: boolean }) {
    if (!known.attached) return;
    const screens = this.#p.screens;
    if (screens === undefined) return;
    if (screens.changed) screens.changed();
    // A registry that cannot say so: the same source added again (its list is told).
    else known.remove = screens.add(known.tab);
  }

  /// A tab's size before a view says it: its viewport (what its frames show, not its window with the toolbar),
  /// read on a connection of its own (the browser's own attaches to no tab); its window's when that cannot be read.
  async measureTarget(targetId: string, sized: (size: { width: number; height: number }) => void, currentWidth: () => number) {
    const tracked = () => this.#tabs.has(targetId) || this.#liveTargets.has(targetId);
    let seen = tracked();
    const alive = () => {
      if (this.#closed) return false;
      if (tracked()) {
        seen = true;
        return true;
      }
      return !seen;
    };
    if (!alive()) return;
    let cdp: Cdp | null = null;
    try {
      cdp = await this.#p.connect();
      if (!alive()) return;
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      if (!alive()) return;
      const viewport = viewportOf(await cdp.send("Page.getLayoutMetrics", {}, sessionId));
      if (viewport !== null) {
        if (alive() && currentWidth() === 0) sized(viewport);
        return;
      }
    } catch {
    } finally {
      cdp?.close();
    }
    if (!alive()) return;
    try {
      const { bounds } = await this.#p.cdp.send("Browser.getWindowForTarget", { targetId });
      if (alive() && currentWidth() === 0 && bounds?.width > 0) sized({ width: bounds.width, height: bounds.height });
    } catch {}
  }
}
