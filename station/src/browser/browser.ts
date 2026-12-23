// The station's browser: one real Chrome, kept for the agents, its tabs screens a person can
// see and drive. Started when an agent asks for it (the `browser` tool), started again if it dies while in use, closed
// after a long idle. It outlives a station process, as jobs do: the next one (a handover, a restart) finds it by its
// DevToolsActivePort and takes it up, its tabs and logins as they were.
import type { Clock } from "effect";
import { open, readFile, rename, unlink } from "node:fs/promises";
import type { HelperApp } from "../helper/app.ts";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { ScreenRefused } from "../screens/hub.ts";
import type { ScreenBrowser, Screens } from "../screens/source.ts";
import type { Cdp, CdpEvent } from "./cdp.ts";
import { BrowserState, type ChromeHost, ChromeLeftRunning, type Running } from "./chrome.ts";
import { Owners } from "./owners.ts";
import { PoolBrowser } from "./pool-browser.ts";
import { poolCallbackPort } from "./pool-navigation.ts";
import type { PoolBrowserEnd } from "./pool-browser-wire.ts";
import { Authenticators, type Passkey } from "./passkeys.ts";
import { groupAlive } from "../ops/group.ts";
import { BEHIND } from "./gate.ts";
import { allCookies, keptOf, stateOf } from "./signins.ts";
import { type TabInfo, Tabs, type TargetSnapshot } from "./tabs.ts";
import { addressOrSearch, BLANK_PAGE } from "./url.ts";
import { USER_TAB_IDLE_MS, UserTabs } from "./user-tabs.ts";
import { externalWebUrl, forwardMacosExternalUrl, isDefaultBrowserContext, macosAppBundleOf } from "./macos-external.ts";

export { USER_TAB_IDLE_MS };

/// Unused this long (no agent asking for it, no tab coming, going or navigated, no one watching), it is closed.
export const IDLE_MS = 60 * 60_000;
/// Empty headless Chrome on macOS (no chat contexts, live user tabs, login tabs or viewers) exits sooner so it does not
/// linger and outlive restarts of the person's own Chrome in LaunchServices.
export const MACOS_EMPTY_IDLE_MS = 5 * 60_000;
/// One that ran this long before it died is started again at once; one that keeps dying waits longer each time.
const STEADY_MS = 60_000;
const FIRST_PAUSE_MS = 1000;
const MAX_PAUSE_MS = 60_000;
/// How often its last use is written down (for the station process after this one), at most.
const NOTE_MS = 60_000;
/// How long whether there is a Chrome on the machine is taken to stay as it was found.
const INSTALLED_MS = 60_000;

export type BrowserStatus = {
  running: boolean;
  /// http://127.0.0.1:<port>: what chrome-devtools-mcp's --browserUrl and Playwright's connectOverCDP take.
  http?: string;
  /// The browser's WebSocket (chrome-devtools-mcp --wsEndpoint).
  ws?: string;
  binary?: string;
  headless?: boolean;
  pid?: number | null;
  tabs?: number;
  viewing?: number;
  /// When it was last used (ms).
  lastUse?: number;
};

export type BrowserOptions = {
  /// <data>/browser.
  dir: string;
  chrome: ChromeHost;
  screens?: Screens & { changed?(): void };
  clock?: Clock.Clock;
  idleMs?: number;
  emptyIdleMs?: number;
  userTabIdleMs?: number;
  /// Whether any chat still holds a Chrome browser context (browsers.ts): keeps the full `IDLE_MS` while true.
  hasActiveContexts?: () => boolean;
  /// Test/platform overrides for the macOS headless external-link guard and empty-idle timer.
  isMacos?: boolean;
  forwardExternalUrl?: (appBundlePath: string, url: string) => void;
  /// Chrome's time for the tabs (tabs.ts `later`): the machine's unless given.
  later?: (ms: number, f: () => void) => () => void;
  /// The session whose chat's context a browser context is (browsers.ts): a tab in it is that session's.
  contextOwner?: (browserContextId: string | undefined) => string | undefined;
  usedTab?: (session: string, targetId: string) => void;
  /// A tab of `session`'s crashed (tabs.ts `crashed`): where it was, and Chrome's word for how it ended.
  crashedTab?: (session: string, tab: { url: string; status: string }) => void;
  /// Runs after connecting CDP and attaching authenticators, BEFORE publishing tabs to screens or exposing `#up`.
  beforePublish?: (up: { ws: string; cdp: Cdp; keys: Authenticators }) => Promise<void>;
  /// macOS still.fail Helper for hardware H.264 browser encoding (`frames.encode`).
  helper?: HelperApp | null;
  /// An account's own Chrome (account-browsers.ts) rather than the station's: not the screens' browser, never started
  /// again when it dies, its sign-in tabs in its default (persistent) context.
  account?: AccountMode;
};

/// What makes a browser an account's own (account-browsers.ts).
export type AccountMode = {
  /// Before each tab's target id in its screen's id.
  screenPrefix: string;
  /// Its tabs among the screens (a pool's sign-in: none).
  publish: boolean;
  /// Once it is up, before its first sign-in tab: makes it ready (a sign-in kept before, moved in) and gives the
  /// passkeys to put in its context.
  prepare(cdp: Cdp): Promise<Passkey[]>;
  /// Its passkeys, as they are after one changed.
  keep(passkeys: Passkey[]): Promise<void>;
};

export type OpenTabOptions = {
  /// Where this tab's isolated browser context keeps its cookies and passkeys across sign-ins (null when gone).
  stateFile?: () => string | null;
  /// Workspace that owns this isolated login tab (null = home workspace, the default when `stateFile` is set).
  workspace?: string | null;
  pool?: true;
  /// The sign-in this tab is of (its run): a tab of an earlier one is never taken for it (logins/pages.ts).
  generation?: string;
  /// The home of the local account this sign-in is of: its own Chrome, on its own profile (account-browsers.ts); null
  /// or none: an isolated context of the station's browser, as `stateFile` says.
  home?: () => string | null;
  /// Optional transparent `pool-netns` egress IP/DNS or proxy + browser environment carried on a pool sign-in directive.
  poolEgress?: { proxyUrl?: string; sourceIp?: string; dnsServer?: string; strict?: boolean; timezone?: string; lang?: string; expectedIp?: string };
};

/// The pages on this machine's loopback: where a sign-in's page comes back to its command.
const LOOPBACK_PAGES = ["localhost", "127.0.0.1", "[::1]"].map((host) => ({ urlPattern: `http://${host}:*`, resourceType: "Document" }));

type LoginTab = {
  ctx: string;
  stateFile: () => string | null;
  ending: Promise<void> | null;
  /// The DevTools session its requests to this machine are heard on (`#watchAsked`), and the last address asked there.
  session?: string;
  asked?: string;
  navigated?: string;
  saving: Promise<void>;
  pool?: PoolBrowser;
  /// In an account's own Chrome (its default context, which is never disposed).
  persistent?: true;
};

type Up = {
  running: Running;
  cdp: Cdp;
  tabs: Tabs;
  keys: Authenticators;
  loginContexts: Map<string, string | null>;
  loginTabs: Map<string, LoginTab>;
  tabWorkspaces: Map<string, string | null>;
  stationDefaultTargets: Set<string>;
  deferExternal: boolean;
  pendingExternal: Set<string>;
  forwardedExternal: Set<string>;
  deferredExternal: Map<string, TargetSnapshot>;
  forwardExternal: ((url: string) => void) | null;
  unlisten: () => void;
  since: number;
};

let loginStateSeq = 0;

/// Writes `content` to `resolvePath()` (mode 0600) only when its parent directory exists: never recreates a dropped
/// pending login's home, and follows a new login's home if `pendingChanged` just renamed it.
async function writeLoginState(resolvePath: () => string | null, content: string): Promise<void> {
  let tried: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const path = resolvePath();
    if (path === null || path === tried) return;
    tried = path;
    const tmp = `${path}.${process.pid}.${++loginStateSeq}.tmp`;
    let handle;
    try {
      handle = await open(tmp, "w", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    try {
      await handle.writeFile(content, { encoding: "utf8" });
      await handle.datasync();
    } catch (e) {
      await handle.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw e;
    }
    await handle.close();
    try {
      await rename(tmp, path);
      return;
    } catch (e) {
      await unlink(tmp).catch(() => {});
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
  }
}

/// An account's own browser ended (its process gone) with its passkeys not kept: its end is refused all the same.
export class PasskeysNotKept extends Error {}

export class StationBrowser implements ScreenBrowser {
  readonly #o: BrowserOptions;
  readonly #fibers: Fibers;
  readonly #idleMs: number;
  readonly #flushing = new Set<Promise<void>>();
  readonly #userTabs: UserTabs;
  #defaultCreateQueue: Promise<void> = Promise.resolve();
  #creatingDefaultTarget = 0;
  #activeLoginContexts: Map<string, string | null> | null = null;
  #up: Up | null = null;
  /// A start under way: whoever asks meanwhile waits for it.
  #starting: Promise<Up> | null = null;
  #lastUse = 0;
  #noted = 0;
  #pause = 0;
  #idle: () => void = () => {};
  #restart: () => void = () => {};
  /// Closing on purpose (stopped, idle, or this station process ending): its end is not a death.
  #leaving = false;
  #closed = false;
  /// Which session opened each tab (owners.ts).
  readonly #owners: Owners;
  /// Its state.json (its last use): the Chrome host's, shared.
  readonly #state: BrowserState;
  /// Its last use as state.json said it, read as it was made: taken before a Chrome is started or taken up.
  readonly #loaded: Promise<void>;
  /// Whether a Chrome was found on the machine, and when it was looked for.
  #installed: { at: number; is: boolean } | null = null;
  #helper: HelperApp | null;
  readonly #isolatedContexts = new Set<string>();
  /// An account's own: the tabs there before its first sign-in tab (a new tab page, one restored), never screens; and
  /// whether one was opened since.
  readonly #startup = new Set<string>();
  #claimed = false;
  /// An account's own: the Chrome it last started or took up (its end confirmed against it by `quit`, again if asked
  /// again), and the end of one that died by itself, under way.
  #quitting: Running | null = null;
  /// An account's own: why its passkeys' last keep failed (null: kept, or none tried).
  #unkept: string | null = null;
  #ending: Promise<void> = Promise.resolve();
  #prepared: Promise<Passkey[]> | null = null;

  constructor(o: BrowserOptions) {
    this.#o = o;
    this.#helper = o.helper ?? null;
    this.#owners = new Owners(o.dir);
    this.#fibers = new Fibers("browser", o.clock);
    this.#idleMs = o.idleMs ?? IDLE_MS;
    this.#state = o.chrome.state ?? new BrowserState(o.dir);
    // A use since it was made is newer than what the file says.
    this.#loaded = this.#state.read().then((s) => void (this.#lastUse = Math.max(this.#lastUse, s.lastUse ?? 0)));
    this.#userTabs = new UserTabs({
      dir: o.dir,
      screens: o.screens,
      clock: o.clock,
      idleMs: o.userTabIdleMs,
      isIsolatedContext: (ctx) => Boolean(ctx && (o.contextOwner?.(ctx) !== undefined || this.#activeLoginContexts?.has(ctx))),
      matchClaimById: () => this.#up?.deferExternal === true,
      createTarget: (url, claim, claimed) => this.#createDefaultTarget(url, claim, claimed),
    });
    if (o.account === undefined) o.screens?.setBrowser?.(this);
  }

  /// The screen of tab `targetId`.
  screenOf(targetId: string): string {
    return `browser:${this.#o.account?.screenPrefix ?? ""}${targetId}`;
  }

  /// Takes up the Chrome an earlier station process left running, if there is one (its tabs become screens again).
  async resume(): Promise<void> {
    await Promise.all([this.#userTabs.ready(), this.#owners.ready(), this.#loaded]);
    if (this.#closed || this.#up || this.#starting) return;
    const found = await this.#o.chrome.find().catch(() => null);
    if (found === null || this.#closed || this.#up || this.#starting) return;
    const taking = this.#take(found).finally(() => {
      if (this.#starting === taking) this.#starting = null;
    });
    this.#starting = taking;
    try {
      await taking;
      log.info("browser", "took up the Chrome left running", { port: found.port, pid: found.pid });
    } catch (e) {
      log.warn("browser", "the Chrome left running could not be taken up", { error: (e as Error).message });
    }
  }

  /// Detaches published screens and closes active views for Chrome `browserContextId` `ctx` fail-closed.
  isolateContext(ctx: string) {
    this.#isolatedContexts.add(ctx);
    this.#up?.tabs.isolateContext(ctx);
  }

  /// Re-publishes screens for Chrome `browserContextId` `ctx` once clean.
  restoreContext(ctx: string) {
    this.#isolatedContexts.delete(ctx);
    this.#up?.tabs.restoreContext(ctx);
  }

  /// The browser, started if it is not running: what an agent connects to.
  async endpoint(): Promise<BrowserStatus> {
    this.used();
    const up = await this.#ensure();
    return this.#status(up);
  }

  /// Its tabs (none while it is not running).
  tabs(): TabInfo[] {
    if (this.#up) this.used();
    return this.#up?.tabs.list() ?? [];
  }

  /// Whether it can be had here: it runs, or there is a Chrome on the machine to start (looked for again a minute on).
  available(): boolean {
    if (this.#up !== null) return true;
    const now = this.#fibers.now();
    if (this.#installed === null || now - this.#installed.at >= INSTALLED_MS) this.#installed = { at: now, is: this.#o.chrome.installed?.() ?? true };
    return this.#installed.is;
  }

  /// Opens a persistent user page (`browser:u_<id>`) in Chrome's default profile, recycled to sleep when idle.
  openUserTab(url: string, id?: string): Promise<string> {
    return this.#userTabs.openNew(url, id);
  }

  /// Opens a sibling tab in the same isolated login `BrowserContext` as `fromTargetId` (fail-closed: returns null
  /// when `fromTargetId` is not in an active non-pool login context belonging to `workspace`).
  async openLoginSiblingTab(fromTargetId: string, rawUrl: string, workspace: string | null): Promise<string | null> {
    const up = this.#up;
    if (up === null) return null;
    const ctx = up.tabs.contextOf(fromTargetId) ?? up.loginTabs.get(fromTargetId)?.ctx;
    if (ctx === undefined || !up.loginContexts.has(ctx)) return null;
    if (up.loginContexts.get(ctx) !== workspace) return null;
    for (const tab of up.loginTabs.values()) {
      if (tab.ctx === ctx && (tab.pool !== undefined || tab.ending !== null)) return null;
    }
    const targetUrl = rawUrl.trim() === "" ? BLANK_PAGE : addressOrSearch(rawUrl);
    if (targetUrl === null) throw new ScreenRefused(400, "station.screen.badUrl");
    this.used();
    const created = await up.cdp.send("Target.createTarget", { url: targetUrl, browserContextId: ctx, ...BEHIND });
    const targetId = typeof created?.targetId === "string" ? created.targetId : "";
    if (targetId === "") throw new Error("Chrome opened no tab.");
    await up.tabs.arrived(targetId);
    this.#o.screens?.changed?.();
    return this.screenOf(targetId);
  }

  /// macOS still.fail Helper for hardware H.264 browser encoding (`frames.encode`).
  useHelper(helper: HelperApp | null) {
    this.#helper = helper;
    this.#up?.tabs.useHelper(helper);
  }

  async #createDefaultTarget(
    url: string,
    claim?: () => void,
    claimed?: (targetId: string, tabs: Tabs) => void,
  ): Promise<{ targetId: string; tabs: Tabs }> {
    this.used();
    const up = await this.#ensure();
    let release!: () => void;
    const prev = this.#defaultCreateQueue;
    this.#defaultCreateQueue = new Promise<void>((r) => (release = r));
    await prev;
    this.#creatingDefaultTarget++;
    try {
      claim?.();
      const { targetId } = await up.cdp.send("Target.createTarget", { url, ...BEHIND });
      if (typeof targetId !== "string" || targetId === "") throw new Error("Chrome opened no tab.");
      up.stationDefaultTargets.add(targetId);
      claimed?.(targetId, up.tabs);
      const deferred = up.deferredExternal.get(targetId);
      if (deferred !== undefined) {
        up.deferredExternal.delete(targetId);
        up.tabs.releaseDeferred(deferred);
      }
      return { targetId, tabs: up.tabs };
    } finally {
      this.#creatingDefaultTarget--;
      if (this.#creatingDefaultTarget === 0 && up.deferredExternal.size > 0) {
        const drained = [...up.deferredExternal.values()];
        up.deferredExternal.clear();
        if (this.#up === up) {
          for (const snap of drained) {
            if (up.stationDefaultTargets.has(snap.targetId) || up.tabWorkspaces.has(snap.targetId) || up.loginTabs.has(snap.targetId)) {
              up.tabs.releaseDeferred(snap);
              continue;
            }
            if (up.forwardedExternal.has(snap.targetId)) continue;
            const extUrl = externalWebUrl(snap.url);
            if (extUrl !== null && up.forwardExternal !== null) {
              up.forwardedExternal.add(snap.targetId);
              up.forwardExternal(extUrl);
              void up.tabs.closeTarget(snap.targetId).catch(() => {});
            } else if (!snap.url || snap.url === BLANK_PAGE) {
              up.pendingExternal.add(snap.targetId);
            } else {
              up.tabs.releaseDeferred(snap);
            }
          }
        }
      }
      release();
    }
  }

  /// A tab of the station's own (no session's) at `url`, in a window of its own opened behind the others (as a
  /// session's: proxy.ts), the browser started if it is not running: its target id, once it is among the screens.
  /// With `options.stateFile`, opened in a browser context of its own whose cookies and passkeys are read from and
  /// saved back to that file (and disposed when the tab closes).
  async openTab(url: string, options?: OpenTabOptions): Promise<string> {
    this.used();
    if (this.#o.account !== undefined) return this.#openAccountTab(url, options ?? {});
    if (!options?.stateFile) {
      const ws = options?.workspace ?? null;
      const { targetId, tabs } = await this.#createDefaultTarget(url, undefined, (id) => {
        if (this.#up) this.#up.tabWorkspaces.set(id, ws);
      });
      await tabs.arrived(targetId);
      this.#o.screens?.changed?.();
      return targetId;
    }
    const up = await this.#ensure();
    const { browserContextId } = await up.cdp.send("Target.createBrowserContext", { disposeOnDetach: options.pool === true });
    if (typeof browserContextId !== "string" || browserContextId === "") throw new Error("Chrome made no browser context.");
    up.loginContexts.set(browserContextId, options.workspace ?? null);
    if (options.pool) up.tabs.isolateContext(browserContextId);
    const initialPath = options.stateFile();
    if (initialPath !== null) {
      const kept = await readFile(initialPath, "utf8").catch(() => null);
      if (kept !== null) {
        const state = stateOf(kept);
        const cookies = allCookies(state.cookies);
        if (cookies.length > 0) {
          await up.cdp.send("Storage.setCookies", { browserContextId, cookies }).catch(async () => {
            for (const cookie of cookies) {
              await up.cdp.send("Storage.setCookies", { browserContextId, cookies: [cookie] }).catch(() => {});
            }
          });
        }
        if (state.passkeys.length > 0) await up.keys.put(browserContextId, state.passkeys);
      }
    }
    let targetId = "";
    const tab: LoginTab = { ctx: browserContextId, stateFile: options.stateFile, ending: null, saving: Promise.resolve() };
    try {
      if (options.pool) {
        const connect = () => this.#o.chrome.connect(up.running.ws);
        const cdp = await connect();
        tab.pool = new PoolBrowser({
          cdp, connect, context: browserContextId, callbackPort: poolCallbackPort(url),
          noteRequest: (asked) => { tab.asked = asked; },
          noteNavigation: (url) => { tab.navigated = url; this.#o.screens?.changed?.(); },
          now: () => this.#fibers.now(), used: () => this.used(),
          dispose: () => {
            if (targetId !== "" && tab.ending === null) void this.#trackFlush(this.#endLoginTab(up, targetId, false));
          },
        });
        targetId = await tab.pool.start(url);
      } else {
        const created = await up.cdp.send("Target.createTarget", { url, browserContextId, ...BEHIND });
        targetId = typeof created?.targetId === "string" ? created.targetId : "";
      }
      if (targetId === "") throw new Error("Chrome opened no tab.");
      up.loginTabs.set(targetId, tab);
      await up.tabs.arrived(targetId);
      if (tab.pool === undefined) await this.#watchAsked(up, tab, targetId);
      return targetId;
    } catch (e) {
      if (targetId !== "") up.loginTabs.delete(targetId);
      await up.cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
      tab.pool?.detach();
      up.loginContexts.delete(browserContextId);
      up.keys.forget(browserContextId);
      throw e;
    }
  }

  /// A sign-in tab in an account's own Chrome: in its default context, which keeps what the sites keep (cookies, local
  /// storage, IndexedDB, the cache) in the account's profile; its passkeys put in from what the account keeps. The tabs
  /// Chrome opened with are closed once it is there, never among the screens.
  async #openAccountTab(url: string, options: OpenTabOptions): Promise<string> {
    const account = this.#o.account!;
    const up = await this.#ensure();
    const contexts = await up.cdp.send("Target.getBrowserContexts");
    const ctx = typeof contexts?.defaultBrowserContextId === "string" ? contexts.defaultBrowserContextId : "";
    if (ctx === "") throw new Error("Chrome said no default browser context.");
    this.#prepared ??= account.prepare(up.cdp);
    let passkeys: Passkey[];
    try {
      passkeys = await this.#prepared;
    } catch (e) {
      this.#prepared = null;
      throw e;
    }
    if (this.#up !== up) throw new Error("the sign-in browser ended");
    up.loginContexts.set(ctx, options.workspace ?? null);
    if (options.pool) up.tabs.isolateContext(ctx);
    if (passkeys.length > 0) await up.keys.put(ctx, passkeys);
    this.#claimed = true;
    let targetId = "";
    const tab: LoginTab = { ctx, stateFile: options.stateFile ?? (() => null), ending: null, saving: Promise.resolve(), persistent: true };
    try {
      if (options.pool) {
        const connect = () => this.#o.chrome.connect(up.running.ws);
        const cdp = await connect();
        tab.pool = new PoolBrowser({
          cdp, connect, context: ctx, callbackPort: poolCallbackPort(url),
          noteRequest: (asked) => { tab.asked = asked; },
          noteNavigation: (url) => { tab.navigated = url; this.#o.screens?.changed?.(); },
          now: () => this.#fibers.now(), used: () => this.used(),
          dispose: () => {
            if (targetId !== "" && tab.ending === null) void this.#trackFlush(this.#endLoginTab(up, targetId, false));
          },
        });
        targetId = await tab.pool.start(url);
      } else {
        const created = await up.cdp.send("Target.createTarget", { url, ...BEHIND });
        targetId = typeof created?.targetId === "string" ? created.targetId : "";
      }
      if (targetId === "") throw new Error("Chrome opened no tab.");
      up.loginTabs.set(targetId, tab);
      await up.tabs.arrived(targetId);
      if (tab.pool === undefined) await this.#watchAsked(up, tab, targetId);
    } catch (e) {
      if (targetId !== "") up.loginTabs.delete(targetId);
      tab.pool?.detach();
      throw e;
    }
    for (const id of [...this.#startup]) {
      this.#startup.delete(id);
      if (id !== targetId) await up.cdp.send("Target.closeTarget", { targetId: id }).catch(() => {});
    }
    return targetId;
  }

  poolBrowser(targetId: string): PoolBrowser | null {
    const tab = this.#up?.loginTabs.get(targetId);
    return tab?.pool?.open ? tab.pool : null;
  }

  /// Each page of this machine the tab asks for held until its address is noted: a sign-in's command may exit as soon
  /// as it has answered, before the tab is heard to have moved there.
  async #watchAsked(up: Up, tab: LoginTab, targetId: string) {
    try {
      const { sessionId } = await up.cdp.send("Target.attachToTarget", { targetId, flatten: true });
      tab.session = sessionId;
      await up.cdp.send("Fetch.enable", { patterns: LOOPBACK_PAGES }, sessionId);
    } catch (e) {
      log.warn("browser", "a sign-in tab's callback is not watched", { error: (e as Error).message });
    }
  }

  /// A command on the browser's own DevTools connection (its cookies: browsers.ts), the browser started if it is not
  /// running.
  async send(method: string, params: object = {}): Promise<any> {
    this.used();
    const up = await this.#ensure();
    return up.cdp.send(method, params);
  }

  /// A connection of its own to tab `targetId` (a sign-in's form filled by the station: signin-form.ts), the tab's
  /// session on it; closing it lets go of the tab.
  async attach(targetId: string): Promise<{ cdp: Cdp; session: string }> {
    this.used();
    const up = await this.#ensure();
    if (!up.tabs.has(targetId)) throw new Error("This tab is closed.");
    const cdp = await this.#o.chrome.connect(up.running.ws);
    try {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
      return { cdp, session: sessionId };
    } catch (e) {
      cdp.close();
      throw e;
    }
  }

  /// The chats' tabs' authenticators (passkeys.ts), the browser started if it is not running.
  async passkeys(): Promise<Authenticators> {
    this.used();
    return (await this.#ensure()).keys;
  }

  /// The browser context of target `targetId` (any target: a page, a frame, a worker), when it is known.
  contextOf(targetId: string): string | undefined {
    return this.#up?.tabs.contextOf(targetId);
  }

  /// Where tab `targetId` is now, or null where it is not there.
  tabUrl(targetId: string): string | null {
    return this.#up?.loginTabs.get(targetId)?.navigated ?? this.#up?.tabs.urlOf(targetId) ?? null;
  }

  /// The last page of this machine sign-in tab `targetId` asked for, answered or not.
  askedUrl(targetId: string): string | null {
    return this.#up?.loginTabs.get(targetId)?.asked ?? null;
  }

  /// Whether tab `targetId` is there.
  hasTab(targetId: string): boolean {
    return this.#up?.tabs.has(targetId) ?? false;
  }

  /// Closes tab `targetId`, if it is there.
  async closeTab(targetId: string, reason: PoolBrowserEnd = "cancelled"): Promise<void> {
    const up = this.#up;
    if (up === null) return;
    if (up.loginTabs.has(targetId)) {
      await this.#trackFlush(this.#endLoginTab(up, targetId, true, reason));
      return;
    }
    if (!up.tabs.has(targetId)) return;
    await up.tabs.closeTab(targetId).catch(() => {});
  }

  /// Waits for any in-flight login-context and user-tab saves and disposals to finish.
  async flushed(): Promise<void> {
    while (this.#flushing.size > 0) await Promise.all([...this.#flushing]);
    await this.#userTabs.written();
  }

  /// Tab `targetId` was opened by `session` (on its own connection, proxy.ts).
  own(targetId: string, session: string) {
    if (this.#up) this.#up.tabs.owned(targetId, session);
    else this.#owners.set(targetId, session);
  }

  /// Closes the tabs `session` opened (its chat archived or deleted); the browser stays.
  async closeOf(session: string): Promise<void> {
    const up = this.#up;
    if (up === null) return;
    const ids = up.tabs.ofSession(session);
    if (ids.length === 0) return;
    log.info("browser", "closing the tabs of a session that ended", { session, tabs: ids.length });
    await Promise.all(ids.map((id) => up.tabs.closeTab(id).catch(() => {})));
  }

  status(): BrowserStatus {
    return this.#up ? this.#status(this.#up) : { running: false, lastUse: this.#lastUse || undefined };
  }

  /// Something used it now (an agent asked, a tab changed, a view opened or ended).
  used() {
    this.#lastUse = this.#fibers.now();
    if (this.#lastUse - this.#noted >= NOTE_MS) this.#note();
  }

  /// Re-evaluates the idle deadline (for example once the last chat context or tab closes on macOS).
  recheckIdle() {
    if (this.#up !== null) this.#armIdle();
  }

  /// An account's own: closes it, waits for its process to end and lets go of it for good; refused (the profile still
  /// held) when its end cannot be confirmed: the process still there, or another holding its profile.
  async quit(): Promise<void> {
    const up = this.#up ?? (this.#starting ? await this.#starting.catch(() => null) : null);
    if (up !== null) await this.#end(up, "its sign-in ended");
    await this.close();
    // (one that died by itself: its group's end, under way since, waited for as well)
    await this.#ending;
    // (asked again after an end not confirmed, or after it died by itself: the process it ran ended again)
    const running = this.#quitting;
    if (running === null) {
      if (this.#unkept !== null) throw new PasskeysNotKept(`the sign-in's passkeys were not kept: ${this.#unkept}`);
      return;
    }
    // (one of unknown standing is told by no pid: `kill` signals nothing of it (chrome.ts `stillThere`), only its record
    // is let go of; whether anything holds its profile is what counts)
    if (up === null) await this.#o.chrome.kill(running).catch(() => {});
    const pid = running.pid;
    if (pid !== null && groupAlive(pid)) throw new Error(`the sign-in browser (pid ${pid}) did not end`);
    const holders = this.#o.chrome.holders === undefined ? undefined : await this.#o.chrome.holders().catch(() => null);
    if (Array.isArray(holders) && holders.length > 0) throw new Error(`the sign-in browser's profile is still held (pid ${holders.join(", ")})`);
    // (one whose process is not known, taken up from before: confirmed only where the machine says none holds its
    // profile; a machine that cannot say confirms nothing)
    if (pid === null && !(Array.isArray(holders) && holders.length === 0)) throw new Error("the sign-in browser's end could not be confirmed");
    // (its process gone: its passkeys' last keep told apart, never taken for kept)
    if (this.#unkept !== null) throw new PasskeysNotKept(`the sign-in's passkeys were not kept: ${this.#unkept}`);
  }

  /// Closes it (its tabs with it); the profile and its logins stay.
  async stop(): Promise<void> {
    const up = this.#up ?? (this.#starting ? await this.#starting.catch(() => null) : null);
    if (up === null) return;
    await this.#end(up, "asked to stop");
  }

  /// This station process ends: lets go of the browser, which goes on running for the next one to take up.
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#leaving = true;
    this.#idle();
    this.#restart();
    if (this.#o.account === undefined) this.#o.screens?.setBrowser?.(null);
    const up = this.#up;
    this.#up = null;
    this.#activeLoginContexts = null;
    if (up) {
      for (const tab of up.loginTabs.values()) {
        if (tab.pool) tab.pool.close("cancelled");
        else if (tab.ending === null) this.#trackFlush(this.#saveLoginTab(up, tab));
      }
      await this.flushed();
      await this.#userTabs.close();
      up.unlisten();
      up.tabs.close();
      up.keys.close();
      up.cdp.close();
    } else {
      await this.flushed();
      await this.#userTabs.close();
    }
    this.#note();
    // What the next station process takes up: written down before this one lets go.
    await Promise.all([this.#owners.written(), this.#state.written()]);
    await this.#fibers.close();
  }

  #status(up: Up): BrowserStatus {
    return {
      running: true,
      http: `http://127.0.0.1:${up.running.port}`,
      ws: up.running.ws,
      binary: up.running.binary,
      headless: up.running.headless,
      pid: up.running.pid,
      tabs: up.tabs.list().length,
      viewing: up.tabs.viewing(),
      lastUse: this.#lastUse,
    };
  }

  #ensure(): Promise<Up> {
    if (this.#closed) return Promise.reject(new Error("The station is stopping."));
    if (this.#up) return Promise.resolve(this.#up);
    if (this.#starting) return this.#starting;
    this.#restart();
    const starting = (async () => {
      await Promise.all([this.#userTabs.ready(), this.#owners.ready(), this.#loaded]);
      // One left running by an earlier station process, else a new one.
      const found = await this.#o.chrome.find().catch(() => null);
      let running: Running;
      try {
        running = found ?? (await this.#o.chrome.launch());
      } catch (e) {
        // (one whose start failed with its process not ended: an account's own ends it again before its home is let go of)
        if (e instanceof ChromeLeftRunning && this.#o.account !== undefined) this.#quitting = e.running;
        throw e;
      }
      // (an account's own: known from its start, so one whose connection then failed is ended all the same)
      if (this.#o.account !== undefined) this.#quitting = running;
      return this.#take(running);
    })();
    this.#starting = starting;
    void starting.then(
      () => (this.#starting = null),
      () => (this.#starting = null),
    );
    return starting;
  }

  /// Watches a running Chrome: its tabs into the screens, its end heard.
  async #take(running: Running): Promise<Up> {
    const { chrome, screens } = this.#o;
    const cdp = await chrome.connect(running.ws);
    // (each chat's tab and each isolated login tab its authenticator: passkeys.ts; the station's shared context has none)
    const owner = this.#o.contextOwner;
    const loginContexts = new Map<string, string | null>();
    const loginTabs = new Map<string, LoginTab>();
    const tabWorkspaces = new Map<string, string | null>();
    const stationDefaultTargets = new Set<string>();
    const pendingExternal = new Set<string>();
    const forwardedExternal = new Set<string>();
    const deferredExternal = new Map<string, TargetSnapshot>();
    this.#activeLoginContexts = loginContexts;
    let current: Up | null = null;
    const isMacos = this.#o.isMacos ?? process.platform === "darwin";
    const externalApp = isMacos && running.headless && this.#o.account === undefined ? macosAppBundleOf(running.binary) : null;
    let defaultContextId: string | null = null;
    if (externalApp !== null) {
      const contextsRes = await cdp.send("Target.getBrowserContexts").catch(() => null);
      if (typeof contextsRes?.defaultBrowserContextId === "string" && contextsRes.defaultBrowserContextId !== "") {
        defaultContextId = contextsRes.defaultBrowserContextId;
      }
    }
    const forward = this.#o.forwardExternalUrl ?? forwardMacosExternalUrl;
    const forwardExternal = externalApp === null ? null : (url: string) => forward(externalApp, url);
    const keys = new Authenticators(
      cdp,
      (ctx) => owner?.(ctx) !== undefined || loginContexts.has(ctx),
      (ctx) => this.#loginContextChanged(current, ctx),
    );
    const onExternalTarget = externalApp === null
      ? undefined
      : (event: "created" | "changed" | "destroyed", payload: TargetSnapshot | string): "forwarded" | "pending" | undefined => {
          if (event === "destroyed") {
            if (typeof payload === "string") {
              stationDefaultTargets.delete(payload);
              pendingExternal.delete(payload);
              forwardedExternal.delete(payload);
              deferredExternal.delete(payload);
            }
            return undefined;
          }
          if (typeof payload === "string") return undefined;
          const id = payload.targetId;
          if (event === "created") {
            if (typeof payload.openerId === "string" && payload.openerId !== "") return undefined;
            if (stationDefaultTargets.has(id) || tabWorkspaces.has(id) || loginTabs.has(id)) return undefined;
            if (typeof payload.browserContextId === "string" && (owner?.(payload.browserContextId) !== undefined || loginContexts.has(payload.browserContextId))) {
              return undefined;
            }
            if (!isDefaultBrowserContext(payload.browserContextId, defaultContextId)) return undefined;
            if (forwardedExternal.has(id)) return "forwarded";
            // Hold ambiguous default-context targets until the in-flight `Target.createTarget` returns its exact ID.
            if (this.#creatingDefaultTarget > 0) {
              deferredExternal.set(id, payload);
              return "pending";
            }
            const url = externalWebUrl(payload.url);
            if (url !== null) {
              forwardedExternal.add(id);
              forwardExternal!(url);
              return "forwarded";
            }
            if (!payload.url || payload.url === BLANK_PAGE) {
              pendingExternal.add(id);
              return "pending";
            }
            return undefined;
          }
          if (deferredExternal.has(id)) {
            const prev = deferredExternal.get(id)!;
            deferredExternal.set(id, { ...prev, ...payload });
            return "pending";
          }
          if (!pendingExternal.has(id)) return undefined;
          if (stationDefaultTargets.has(id) || tabWorkspaces.has(id) || loginTabs.has(id) || forwardedExternal.has(id)) {
            pendingExternal.delete(id);
            return undefined;
          }
          const url = externalWebUrl(payload.url);
          if (url !== null) {
            pendingExternal.delete(id);
            forwardedExternal.add(id);
            forwardExternal!(url);
            return "forwarded";
          }
          return undefined;
        };
    const tabs: Tabs = new Tabs({
      cdp, screens, connect: () => chrome.connect(running.ws), now: () => this.#fibers.now(), activity: () => this.used(), later: this.#o.later,
      owners: this.#owners, ...(owner ? { contextOwner: owner } : {}),
      contextWorkspace: (ctx) => (ctx !== undefined ? loginContexts.get(ctx) : undefined),
      tabWorkspace: (targetId) => tabWorkspaces.get(targetId),
      ownPasskey: (targetId: string, rpId: string): boolean => {
        const ctx = tabs.contextOf(targetId);
        return ctx !== undefined && keys.has(ctx, rpId);
      },
      usedTab: (session, targetId) => this.#o.usedTab?.(session, targetId),
      crashed: (targetId, status) => {
        const session = tabs.ownerOf(targetId);
        log.warn("browser", "a tab crashed", { targetId, status, session: session ?? null });
        if (session !== undefined) this.#o.crashedTab?.(session, { url: tabs.urlOf(targetId) ?? "", status });
      },
      userTabs: this.#userTabs,
      helper: this.#helper,
      ...(onExternalTarget ? { onExternalTarget } : {}),
      onStateChanged: () => this.recheckIdle(),
      ...(this.#o.account !== undefined ? { screenPrefix: this.#o.account.screenPrefix, publish: (targetId: string) => this.#publishes(targetId) } : {}),
    });
    this.#userTabs.attaching(tabs);
    const unlisten = cdp.on((e) => this.#heardLogin(current, e));
    try {
      await keys.start();
      await this.#o.beforePublish?.({ ws: running.ws, cdp, keys });
      for (const ctx of this.#isolatedContexts) tabs.isolateContext(ctx);
      await tabs.start();
      this.#userTabs.attached(tabs);
    } catch (e) {
      this.#activeLoginContexts = null;
      this.#userTabs.browserStopped();
      unlisten();
      keys.close();
      tabs.close();
      cdp.close();
      throw e;
    }
    if (this.#closed) {
      this.#activeLoginContexts = null;
      unlisten();
      keys.close();
      tabs.close();
      cdp.close();
      throw new Error("The station is stopping.");
    }
    const up: Up = { running, cdp, tabs, keys, loginContexts, loginTabs, tabWorkspaces, stationDefaultTargets, deferExternal: externalApp !== null, pendingExternal, forwardedExternal, deferredExternal, forwardExternal, unlisten, since: this.#fibers.now() };
    current = up;
    this.#up = up;
    this.#leaving = false;
    void cdp.closed.then(() => this.#lost(up));
    this.#armIdle();
    return up;
  }

  /// An account's own: whether a tab just come is among the screens: none it opened with (told before a sign-in tab
  /// was asked for), none of a pool's.
  #publishes(targetId: string): boolean {
    if (!this.#claimed) {
      this.#startup.add(targetId);
      return false;
    }
    return this.#o.account?.publish === true && !this.#startup.has(targetId);
  }

  /// Its connection ended: closed on purpose, or the browser is gone (it died, or someone quit it).
  #lost(up: Up) {
    if (this.#up !== up) return;
    this.#up = null;
    this.#activeLoginContexts = null;
    up.unlisten();
    up.tabs.close();
    this.#userTabs.browserStopped();
    up.keys.close();
    this.#idle();
    if (this.#leaving || this.#closed) return;
    const inUse = this.#fibers.now() - this.#lastUse < this.#idleMs;
    log.warn("browser", "Chrome ended by itself", { pid: up.running.pid, inUse });
    // Its group (what it left) ended, and its record taken away, before another is started.
    const killed = this.#o.chrome.kill(up.running).catch(() => {});
    if (this.#o.account !== undefined) this.#ending = killed;
    // (an account's own is started again only by its sign-in: account-browsers.ts)
    if (!inUse || this.#o.account !== undefined) return;
    // In use: started again, at once if it had run a while, else after a pause that grows.
    const ran = this.#fibers.now() - up.since;
    this.#pause = ran >= STEADY_MS ? 0 : Math.min(MAX_PAUSE_MS, Math.max(FIRST_PAUSE_MS, this.#pause * 2));
    const again = async () => {
      await killed;
      if (this.#up || this.#starting || this.#closed) return;
      return this.#ensure().then(
        () => log.info("browser", "Chrome started again"),
        (e) => log.warn("browser", "Chrome could not be started again", { error: (e as Error).message }),
      );
    };
    if (this.#pause === 0) void again();
    else this.#restart = this.#fibers.after(this.#pause, again);
  }

  /// Effective idle deadline for `up`: uses the shorter empty-idle window on macOS headless Chrome once no chat
  /// contexts, live user tabs, login tabs or viewers remain, while preserving any explicit `idleMs` override.
  #effectiveIdleMs(up: Up): number {
    if (this.#o.idleMs !== undefined && this.#o.emptyIdleMs === undefined) return this.#idleMs;
    const isMacos = this.#o.isMacos ?? process.platform === "darwin";
    const empty =
      isMacos &&
      up.running.headless &&
      this.#o.account === undefined &&
      !this.#o.hasActiveContexts?.() &&
      up.loginTabs.size === 0 &&
      !this.#userTabs.hasLiveTabs() &&
      !up.tabs.hasActiveTabs() &&
      up.tabs.viewing() === 0;
    return empty ? Math.min(this.#idleMs, this.#o.emptyIdleMs ?? MACOS_EMPTY_IDLE_MS) : this.#idleMs;
  }

  /// Closed once it has been idle long enough: looked at when it would be, and again then if it was used since.
  #armIdle() {
    this.#idle();
    const up = this.#up;
    if (up === null) return;
    const limit = this.#effectiveIdleMs(up);
    const left = Math.max(0, this.#lastUse + limit - this.#fibers.now());
    this.#idle = this.#fibers.after(left, () => {
      if (this.#up !== up) return;
      if (up.tabs.viewing() > 0) this.used();
      if (this.#fibers.now() - this.#lastUse >= this.#effectiveIdleMs(up)) return this.#end(up, "idle");
      this.#armIdle();
    });
  }

  async #end(up: Up, why: string) {
    this.#leaving = true;
    this.#idle();
    this.#restart();
    log.info("browser", "closing Chrome", { why, pid: up.running.pid });
    for (const tab of up.loginTabs.values()) {
      if (tab.ending === null) this.#trackFlush(this.#saveLoginTab(up, tab));
    }
    await this.flushed();
    up.unlisten();
    up.tabs.close();
    this.#userTabs.browserStopped();
    up.keys.close();
    await up.cdp.send("Browser.close").catch(() => {});
    up.cdp.close();
    if (this.#up === up) {
      this.#up = null;
      this.#activeLoginContexts = null;
    }
    await this.#o.chrome.kill(up.running);
    this.#pause = 0;
    this.#note();
  }

  #trackFlush(p: Promise<void>): Promise<void> {
    const tracked = p.then(() => {}, () => {});
    this.#flushing.add(tracked);
    void tracked.then(() => this.#flushing.delete(tracked));
    return p;
  }

  #heardLogin(up: Up | null, e: CdpEvent) {
    if (up === null) return;
    if (e.sessionId !== undefined) {
      if (e.method !== "Fetch.requestPaused") return;
      const tab = [...up.loginTabs.values()].find((t) => t.session === e.sessionId);
      if (tab === undefined) return;
      tab.asked = e.params?.request?.url;
      void up.cdp.send("Fetch.continueRequest", { requestId: e.params?.requestId }, e.sessionId).catch(() => {});
      return;
    }
    if (e.method === "Target.targetInfoChanged") {
      const targetId = e.params?.targetInfo?.targetId;
      const tab = typeof targetId === "string" ? up.loginTabs.get(targetId) : undefined;
      if (tab && tab.ending === null) void this.#trackFlush(this.#saveLoginTab(up, tab));
    } else if (e.method === "Target.targetDestroyed") {
      const targetId = e.params?.targetId;
      if (typeof targetId === "string") up.tabWorkspaces.delete(targetId);
      const tab = typeof targetId === "string" ? up.loginTabs.get(targetId) : undefined;
      if (tab?.pool) tab.pool.close("tab_closed");
      else if (tab && tab.ending === null) void this.#trackFlush(this.#endLoginTab(up, targetId, false));
    }
  }

  #loginContextChanged(up: Up | null, ctx: string) {
    if (up === null) return;
    for (const tab of up.loginTabs.values()) {
      if (tab.ctx === ctx && tab.ending === null) void this.#trackFlush(this.#saveLoginTab(up, tab));
    }
  }

  #saveLoginTab(up: Up, tab: LoginTab): Promise<void> {
    const next = tab.saving.then(async () => {
      if (tab.persistent) {
        // (its cookies are its profile's, Chrome's own: only the passkeys, which live in this connection, are kept; the
        // last try's failure is what its end says: `quit`)
        // (read strictly: a read that failed, but for a tab gone, is no state to keep, never taken for none)
        const passkeys = await up.keys.read(tab.ctx, undefined, true).catch(() => null);
        if (passkeys === null) {
          this.#unkept = "its passkeys could not be read from the browser";
          throw new Error(this.#unkept);
        }
        try {
          await this.#o.account?.keep(passkeys);
          this.#unkept = null;
        } catch (e) {
          this.#unkept = (e as Error).message;
          throw e;
        }
        return;
      }
      const path = tab.stateFile();
      if (path === null) return;
      const got = await up.cdp.send("Storage.getCookies", { browserContextId: tab.ctx }).catch(() => null);
      if (got === null) return;
      const cookies = allCookies(got.cookies);
      const passkeys = await up.keys.read(tab.ctx).catch(() => []);
      if (cookies.length === 0 && passkeys.length === 0) {
        const target = tab.stateFile();
        if (target !== null) await unlink(target).catch(() => {});
        return;
      }
      await writeLoginState(tab.stateFile, keptOf({ cookies, passkeys }));
    }).catch((e) => {
      log.warn("browser", "could not save a login tab's state", { error: (e as Error).message });
    });
    tab.saving = next;
    return next;
  }

  #endLoginTab(up: Up, targetId: string, closeTarget: boolean, reason: PoolBrowserEnd = "tab_closed"): Promise<void> {
    const tab = up.loginTabs.get(targetId);
    if (!tab) return Promise.resolve();
    if (tab.ending) return tab.ending;
    const ending = Promise.resolve().then(async () => {
      await this.#saveLoginTab(up, tab);
      if (closeTarget && !tab.pool && up.tabs.has(targetId)) await up.tabs.closeTab(targetId).catch(() => {});
      try {
        // (an account's own default context is never disposed: Chrome refuses it, and its profile is the account's)
        if (!tab.persistent) await up.cdp.send("Target.disposeBrowserContext", { browserContextId: tab.ctx }).catch(() => {});
      } finally {
        tab.pool?.detach();
        up.loginTabs.delete(targetId);
        up.loginContexts.delete(tab.ctx);
        up.keys.forget(tab.ctx);
        this.recheckIdle();
      }
    });
    tab.ending = ending;
    tab.pool?.close(reason);
    return ending;
  }

  #note() {
    this.#noted = this.#fibers.now();
    const lastUse = this.#lastUse;
    // Never older than what is there (read as it was made: a note before that is not to undo it).
    void this.#state.change((s) => ({ ...s, lastUse: Math.max(s.lastUse ?? 0, lastUse) })).catch(() => {});
  }
}
