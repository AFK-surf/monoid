// Each chat's own environment in the station's browser ("A chat's own environment"): one
// Chrome for the station (browser.ts), and in it a browser context per chat, made over DevTools when the chat's agent
// first asks for the browser. A context is kept in memory only, as Chrome keeps one it is asked to make: no cookie of a
// chat is written to the station's disk, and none of another chat's reaches it (the gate on its agent's connection,
// gate.ts). What a chat is signed in to comes from the vault ( 登录态): a sign-in granted is put into its
// context (signins.ts) and taken out again when its grant ends, its cookies as they were then given back to the vault.
// The context goes when its chat is archived or deleted, and with Chrome when Chrome ends (idle, a crash): a chat asking
// again then has a new one, its sign-ins still granted put in again. The default context is the station's own, for the
// tabs it opens itself (a login's page), no chat's. Where Farview is a chat's browser (farview.ts
// `activeFor`: the station's config, or its agent's choice; `useFarview`), its sign-ins, tabs and sign-in form are its
// Farview's instead.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HelperApp } from "../helper/app.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import { type BrowserOptions, type BrowserStatus, StationBrowser } from "./browser.ts";
import type { Cdp } from "./cdp.ts";
import type { GateParts } from "./gate.ts";
import { type Authenticators, sitePasskeys } from "./passkeys.ts";
import { type SignedIn, expired, keptOf, siteCookies, stateOf } from "./signins.ts";
import type { FarviewTabs } from "./farview.ts";
import { type SignInForm, TabForm } from "./signin-form.ts";
import type { TabInfo } from "./tabs.ts";

const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 30_000;
const CHROME_DISPOSE_AFTER = 3;
const REVOKED_PENDING_MAX = 1024;

export type BrowsersOptions = BrowserOptions & {
  /// When true, persisted `contexts.json` sign-ins wait for `reconcileSignIns` (Keeper reconciliation after startup or
  /// handover) before publishing resumed browser tabs or handing out contexts.
  awaitReconcile?: boolean;
};

/// A sign-in taken out of a chat's context as its grant ended: its cookies (and passkeys) as they were then (the site may
/// have given new ones since), as the vault keeps them (signins.ts `keptOf`), for it to keep (secrets.ts `renewed`).
export type TakenOut = (session: string, request: string, cookies: string, workspace?: string) => void;

/// Each chat's context in the Chrome that runs, kept beside it (<data>/browser/contexts.json) so the next station
/// process takes them up with the browser: Chrome's DevTools address (which Chrome they are of) and, by session, its
/// context.
type Kept = { ws: string; contexts: Record<string, string>; signedIn?: Record<string, SignedIn[]> };

export class Browsers {
  /// The station's one Chrome; its default context the station's own.
  readonly station: StationBrowser;
  readonly #dir: string;
  readonly #fibers: Fibers;
  /// Each chat's context, by session, in the Chrome at `#ws`.
  #contexts = new Map<string, string>();
  #ws: string | null = null;
  #file: PrivateFile | null = null;
  /// Contexts being made, by session: asked again meanwhile, the same one.
  readonly #making = new Map<string, Promise<string>>();
  /// The sign-ins put into each chat's context and not taken out yet, by session; their timers by request.
  readonly #signedIn = new Map<string, SignedIn[]>();
  readonly #timers = new Map<string, () => void>();
  #takenOut: TakenOut = () => {};
  /// A chat's context made anew (Chrome started again): its sign-ins still granted are to be put in again.
  #fresh: (session: string) => void = () => {};
  /// A chat's context taken up from the station process before (its passkeys went with that process's connection):
  /// the passkeys of its sign-ins still granted are to be put in again.
  #resumed: (session: string) => void = () => {};
  #used: (session: string, host: string) => void = () => {};
  #agentAct: (session: string, target: string, method: string) => string | null = () => null;
  #stopped: (session: string) => void = () => {};
  #crashed: (session: string, tab: { url: string; status: string }) => void = () => {};
  /// The chats' Farview, where the config makes it their browser.
  #farview: FarviewTabs | null = null;
  /// Startup reconciliation gate (Keeper vs persisted `contexts.json`).
  readonly #reconciled: Promise<void>;
  #resolveReconcile: () => void = () => {};
  #reconcileDone = false;
  /// In-flight pre-publication cleanup during `StationBrowser.#take`.
  #chromeTaking: Promise<void> | null = null;
  /// Per-session serialization queue for sign-in, expiry, revocation, and pre-publication cleanup.
  readonly #queues = new Map<string, Promise<void>>();
  /// Requests revoked before/during an async `signIn` call (keyed by `${session}\0${request}`).
  readonly #revokedPending = new Set<string>();
  /// Bounded exponential backoff retry state for sessions with transient cleanup errors.
  readonly #retryTimers = new Map<string, () => void>();
  readonly #retryAttempts = new Map<string, number>();
  readonly #isolated = new Set<string>();
  readonly #isolateListeners = new Set<(session: string) => void>();
  #closed = false;

  constructor(o: BrowsersOptions) {
    this.#dir = o.dir;
    this.#fibers = new Fibers("browsers", o.clock);
    if (o.awaitReconcile) {
      this.#reconciled = new Promise<void>((resolve) => {
        this.#resolveReconcile = () => {
          this.#reconcileDone = true;
          resolve();
        };
      });
    } else {
      this.#reconcileDone = true;
      this.#reconciled = Promise.resolve();
    }
    this.station = new StationBrowser({
      ...o,
      contextOwner: (ctx) => this.#ownerOf(ctx),
      usedTab: (session, target) => this.used(session, target),
      crashedTab: (session, tab) => this.#crashed(session, tab),
      beforePublish: (up) => this.#beforeChromePublish(up),
    });
    const kept = this.#read();
    if (kept !== null) {
      this.#ws = kept.ws;
      this.#contexts = new Map(Object.entries(kept.contexts));
      for (const [session, all] of Object.entries(kept.signedIn ?? {})) {
        this.#signedIn.set(session, all);
        for (const x of all) this.#arm(session, x);
      }
    }
  }

  /// A timer for sign-in `x` of `session`, at its end.
  #arm(session: string, x: SignedIn) {
    this.#timers.get(x.request)?.();
    if (x.revoked) {
      this.#timers.delete(x.request);
      return;
    }
    this.#timers.set(x.request, this.#fibers.after(Math.max(0, x.until * 1000 - this.#fibers.now()), () => {
      this.#timers.delete(x.request);
      void this.#due(session).catch((e) => log.warn("browser", "a sign-in could not be taken out", { session, error: (e as Error).message }));
    }));
  }

  /// The chats' Farview (browser/module.ts): while its config is active, the chats' tabs and sign-ins are there.
  useFarview(f: FarviewTabs) {
    this.#farview = f;
    f.setBeforePublish((session, host) => this.#beforeFarviewPublish(session, host.agent));
  }

  /// Registers a listener called immediately whenever `session` must be isolated fail-closed (e.g. closing active
  /// DevTools proxy WebSockets when a revoked sign-in could not be cleared from its running context).
  onIsolate(f: (session: string) => void): () => void {
    this.#isolateListeners.add(f);
    return () => this.#isolateListeners.delete(f);
  }

  #isolate(session: string) {
    this.#isolated.add(session);
    for (const f of [...this.#isolateListeners]) {
      try { f(session); } catch {}
    }
  }

  #engineOf(session: string, x: SignedIn): "chrome" | "farview" {
    if (x.engine === "chrome" || x.engine === "farview") return x.engine;
    if (this.#contexts.has(session)) return "chrome";
    return this.#fv(session) !== null ? "farview" : "chrome";
  }

  #isDirty(x: SignedIn, now: number): boolean {
    return x.revoked === true || x.until <= now;
  }

  #hasSignedIn(session: string, engine?: "chrome" | "farview"): boolean {
    const list = this.#signedIn.get(session);
    if (!list || list.length === 0) return false;
    return engine === undefined ? true : list.some((x) => this.#engineOf(session, x) === engine);
  }

  #anySignedIn(engine: "chrome" | "farview"): boolean {
    for (const session of this.#signedIn.keys()) if (this.#hasSignedIn(session, engine)) return true;
    return false;
  }

  #hasDirty(session: string, engine?: "chrome" | "farview"): boolean {
    const now = this.#fibers.now() / 1000;
    const list = this.#signedIn.get(session);
    if (!list || list.length === 0) return false;
    return list.some((x) => this.#isDirty(x, now) && (engine === undefined || this.#engineOf(session, x) === engine));
  }

  #serialize<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(session) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {});
    this.#queues.set(session, tail);
    void tail.finally(() => {
      if (this.#queues.get(session) === tail) this.#queues.delete(session);
    });
    return run;
  }

  #removeSignedIn(session: string, request: string) {
    const cur = this.#signedIn.get(session);
    if (cur === undefined) return;
    const next = cur.filter((y) => y.request !== request);
    if (next.length === 0) this.#signedIn.delete(session);
    else this.#signedIn.set(session, next);
    this.#timers.get(request)?.();
    this.#timers.delete(request);
  }

  #clearChromeSignedIn() {
    for (const [session, list] of [...this.#signedIn]) {
      const keep: SignedIn[] = [];
      for (const x of list) {
        if (this.#engineOf(session, x) === "chrome") {
          this.#timers.get(x.request)?.();
          this.#timers.delete(x.request);
        } else {
          keep.push(x);
        }
      }
      if (keep.length === 0) this.#signedIn.delete(session);
      else this.#signedIn.set(session, keep);
      if (!this.#hasDirty(session)) {
        this.#clearRetry(session);
        this.#isolated.delete(session);
      }
    }
  }

  #clearRetry(session: string) {
    this.#retryTimers.get(session)?.();
    this.#retryTimers.delete(session);
    this.#retryAttempts.delete(session);
  }

  #scheduleRetry(session: string) {
    if (this.#closed || this.#retryTimers.has(session)) return;
    const attempts = Math.max(1, this.#retryAttempts.get(session) ?? 1);
    const delay = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1));
    this.#retryTimers.set(session, this.#fibers.after(delay, () => {
      this.#retryTimers.delete(session);
      if (this.#closed) return;
      void this.#clean(session).catch((e) => log.warn("browser", "retrying sign-in removal failed", { session, error: (e as Error).message }));
    }));
  }

  /// Immediately revokes an active sign-in (removes cookies/passkeys without returning renewals).
  async revokeSignIn(session: string, request: string): Promise<void> {
    const key = `${session}\0${request}`;
    this.#revokedPending.add(key);
    if (this.#revokedPending.size > REVOKED_PENDING_MAX) {
      const oldest = this.#revokedPending.values().next().value;
      if (oldest !== undefined) this.#revokedPending.delete(oldest);
    }
    this.#timers.get(request)?.();
    this.#timers.delete(request);
    await this.#serialize(session, async () => {
      const x = this.#signedIn.get(session)?.find((y) => y.request === request);
      if (x === undefined) return;
      this.#revokedPending.delete(key);
      x.revoked = true;
      await this.#writeDurable();
      await this.#cleanSessionLocked(session);
    });
  }

  /// Reconciles all persisted `contexts.json` sign-ins against the live `Keeper` after startup or handover.
  /// Entries without an active grant are marked revoked and stripped without returning cookie renewals.
  async reconcileSignIns(isActive: (session: string, request: string) => boolean): Promise<void> {
    let changed = false;
    for (const [session, list] of this.#signedIn) {
      for (const x of list) {
        if (!x.revoked && !isActive(session, x.request)) {
          x.revoked = true;
          this.#timers.get(x.request)?.();
          this.#timers.delete(x.request);
          changed = true;
        }
      }
    }
    if (changed) await this.#writeDurable();
    // Unblock any `beforePublish` wait BEFORE running cleanup so Chrome/Farview resume never deadlocks.
    this.#resolveReconcile();
    if (this.#chromeTaking !== null) await this.#chromeTaking.catch(() => {});
    for (const session of [...this.#signedIn.keys()]) {
      if (!this.#hasDirty(session)) continue;
      await this.#clean(session).catch((e) =>
        log.warn("browser", "reconciled sign-in could not be removed immediately; retrying", { session, error: (e as Error).message }),
      );
    }
  }

  async #beforeChromePublish(up: { ws: string; cdp: Cdp; keys: Authenticators }): Promise<void> {
    const work = (async () => {
      if (up.ws !== this.#ws) {
        // Another Chrome than the one the contexts were made in: Chrome contexts and Chrome sign-ins went with it,
        // while any Farview sign-ins stay tracked independently.
        this.#ws = up.ws;
        this.#contexts.clear();
        this.#clearChromeSignedIn();
        this.#write();
        return;
      }
      if (!this.#reconcileDone && this.#anySignedIn("chrome")) await this.#reconciled;
      if (this.#closed) return;
      for (const session of [...this.#signedIn.keys()]) {
        if (!this.#hasDirty(session, "chrome")) continue;
        await this.#serialize(session, () =>
          this.#cleanSessionLocked(session, { engine: "chrome", chrome: { cdp: up.cdp, keys: up.keys }, disposeOnFail: true }),
        );
      }
    })();
    this.#chromeTaking = work;
    try {
      await work;
    } finally {
      if (this.#chromeTaking === work) this.#chromeTaking = null;
    }
  }

  async #beforeFarviewPublish(session: string, agent: number): Promise<void> {
    if (!this.#reconcileDone && this.#hasSignedIn(session, "farview")) await this.#reconciled;
    if (this.#closed) throw new Error("The station is stopping.");
    if (!this.#hasDirty(session, "farview")) return;
    await this.#serialize(session, () => this.#cleanSessionLocked(session, { engine: "farview", farviewAgent: agent }));
    if (this.#hasDirty(session, "farview")) {
      throw new Error("a revoked or ended sign-in could not be removed from this chat's Farview profile");
    }
  }

  async #ensureClean(session: string, engine: "chrome" | "farview"): Promise<void> {
    if (!this.#reconcileDone && this.#hasSignedIn(session, engine)) await this.#reconciled;
    if (this.#closed) throw new Error("The station is stopping.");
    if (this.#hasDirty(session, engine) || this.#isolated.has(session)) {
      await this.#serialize(session, () => this.#cleanSessionLocked(session, { engine, escalate: false }));
    }
    if (this.#hasDirty(session, engine)) {
      throw new Error("a revoked or ended sign-in could not be removed from this chat's browser yet");
    }
  }

  /// macOS still.fail Helper for hardware H.264 browser encoding (`frames.encode`).
  useHelper(helper: HelperApp | null) {
    this.station.useHelper(helper);
  }

  /// The chats' Farview where it is `session`'s chat's browser (farview.ts `activeFor`: the config's, or its agent's
  /// choice), else null: its Chrome context.
  #fv(session: string): FarviewTabs | null {
    return this.#farview?.activeFor(session) ? this.#farview : null;
  }

  /// Whether `session`'s chat uses Farview rather than Chrome.
  isFarview(session: string): boolean {
    return this.#fv(session) !== null;
  }

  /// Hears each sign-in taken out of a chat's context, with its cookies as they were.
  onTakenOut(f: TakenOut) {
    this.#takenOut = f;
  }

  /// Hears each chat whose context was made anew, to put its sign-ins still granted in again.
  onFresh(f: (session: string) => void) {
    this.#fresh = f;
  }

  /// Hears each chat whose context was taken up from the station process before, to put its passkeys in again.
  onResumed(f: (session: string) => void) {
    this.#resumed = f;
  }

  /// A person or agent deliberately used a site in this chat's browser.
  onUsed(f: (session: string, host: string) => void) { this.#used = f; }

  /// An agent operated a tab of its chat's browser over DevTools (`Gate`).
  onAgentAct(f: (session: string, target: string, method: string) => string | null) { this.#agentAct = f; }

  /// `session`'s browser context was stopped or closed.
  onStopped(f: (session: string) => void) { this.#stopped = f; }

  /// A tab of `session`'s crashed (its renderer killed, by the kernel for memory too).
  onCrashed(f: (session: string, tab: { url: string; status: string }) => void) { this.#crashed = f; }

  used(session: string, target: string, url?: string) {
    const address = url ?? this.tabs(session).find((t) => t.id === target)?.url;
    if (!address) return;
    try { this.#used(session, new URL(address).hostname.toLowerCase()); } catch { /* not a site */ }
  }

  /// Extend the browser's removal timer without putting old cookies back over the current ones.
  extendSignIn(session: string, request: string, until: number) {
    const x = this.#signedIn.get(session)?.find((y) => y.request === request);
    if (!x || x.revoked || x.until <= this.#fibers.now() / 1000) return;
    x.until = until;
    this.#write();
    this.#arm(session, x);
  }

  /// Takes up the Chrome an earlier station process left running, with the chats' contexts in it.
  async resume(): Promise<void> {
    await this.station.resume();
    if (this.station.status().running && this.#reconcileDone) this.passkeysAgain();
  }

  /// Each chat with sign-ins in its context: their passkeys asked to be put in again (`onResumed`).
  passkeysAgain() {
    for (const session of this.#signedIn.keys()) if (this.#contexts.has(session) && !this.#isolated.has(session)) this.#resumed(session);
  }

  /// The passkeys of a sign-in still granted put into `session`'s chat's context again (its cookies are there still), if
  /// the browser runs with it.
  async passkeysIn(session: string, d: { sites: string[]; cookies: string }): Promise<void> {
    const passkeys = sitePasskeys(stateOf(d.cookies).passkeys, d.sites);
    const fv = this.#fv(session);
    if (fv !== null) {
      // (its profile keeps them on disk: put in again only where its tab runs, no host started for it)
      if (passkeys.length > 0 && fv.status(session).running) await fv.putPasskeys(session, passkeys);
      return;
    }
    const ctx = this.#contexts.get(session);
    if (ctx === undefined || passkeys.length === 0 || !this.station.status().running) return;
    await (await this.station.passkeys()).put(ctx, passkeys);
  }

  /// The session whose chat's context `ctx` is.
  #ownerOf(ctx: string | undefined): string | undefined {
    if (ctx === undefined) return undefined;
    for (const [session, c] of this.#contexts) if (c === ctx) return session;
    return undefined;
  }

  /// `session`'s chat's context in the browser (started if it is not running), made if it has none there.
  async context(session: string): Promise<string> {
    const status = await this.station.endpoint();
    const ws = status.ws ?? "";
    if (ws !== this.#ws) {
      // Another Chrome than the one the contexts were made in: theirs went with it, the Chrome sign-ins in them too
      // (those still granted are put in again as each chat's context is made anew; Farview sign-ins stay intact).
      this.#ws = ws;
      this.#contexts.clear();
      this.#clearChromeSignedIn();
      this.#write();
    }
    const had = this.#contexts.get(session);
    if (had !== undefined) return had;
    const making = this.#making.get(session);
    if (making) return making;
    const made = (async () => {
      const { browserContextId } = await this.station.send("Target.createBrowserContext", { disposeOnDetach: false });
      if (typeof browserContextId !== "string" || browserContextId === "") throw new Error("Chrome made no browser context.");
      this.#contexts.set(session, browserContextId);
      this.#write();
      log.info("browser", "a chat's own context made", { session });
      this.#fresh(session);
      return browserContextId;
    })().finally(() => this.#making.delete(session));
    this.#making.set(session, made);
    return made;
  }

  /// The door's way in for `session` (proxy.ts): the browser's DevTools and the gate's parts for its chat's context.
  async open(session: string): Promise<{ ws: string; gate: GateParts }> {
    if (!this.#reconcileDone && this.#hasSignedIn(session, "chrome")) await this.#reconciled;
    const context = await this.context(session);
    await this.#ensureClean(session, "chrome");
    const ws = this.station.status().ws;
    if (ws === undefined) throw new Error("the browser has no DevTools address");
    return {
      ws,
      gate: {
        context,
        contextOf: (id) => this.station.contextOf(id),
        opened: (id) => { this.#agentAct(session, id, "Target.createTarget"); },
        used: (id, url) => this.used(session, id, url),
        act: (id, method) => this.#agentAct(session, id, method),
      },
    };
  }

  /// What `session`'s agent is told of the browser (its tool): it runs, its chat's context made.
  async endpoint(session: string): Promise<BrowserStatus> {
    if (!this.#reconcileDone && this.#hasSignedIn(session, "chrome")) await this.#reconciled;
    await this.context(session);
    await this.#ensureClean(session, "chrome");
    return this.status(session);
  }

  /// The tabs of `session`'s chat.
  tabs(session: string): TabInfo[] {
    const fv = this.#fv(session);
    if (fv !== null) return fv.tabs(session);
    return this.station.tabs().filter((t) => t.session === session);
  }

  /// The sign-in form of `session`'s chat's tab `targetId`, on a connection of its own (signin-form.ts); refused for a
  /// tab not its chat's.
  async form(session: string, targetId: string): Promise<SignInForm> {
    if (!this.tabs(session).some((t) => t.id === targetId)) throw new Error("no such tab in this chat's browser");
    const fv = this.#fv(session);
    await this.#ensureClean(session, fv !== null ? "farview" : "chrome");
    if (fv !== null) return fv.form(session, targetId);
    const { cdp, session: tab } = await this.station.attach(targetId);
    return new TabForm(cdp, tab, targetId);
  }

  status(session: string): BrowserStatus {
    const s = this.station.status();
    if (!s.running || !this.#contexts.has(session)) return { running: false };
    return { ...s, tabs: this.tabs(session).length };
  }

  /// Closes `session`'s chat's context, its tabs with it; its sign-ins still granted are put in again when it asks.
  async stop(session: string): Promise<void> {
    this.#stopped(session);
    await this.#dispose(session);
  }

  /// `session`'s chat was archived or deleted: its context goes, its tabs and sign-ins with it; tabs it opened in the
  /// station's own context (before chats had their own) are closed.
  async closeOf(session: string): Promise<void> {
    this.#stopped(session);
    this.#isolate(session);
    this.#clearRetry(session);
    this.#isolated.delete(session);
    await this.#dispose(session);
    for (const x of this.#signedIn.get(session) ?? []) {
      this.#timers.get(x.request)?.();
      this.#timers.delete(x.request);
    }
    this.#signedIn.delete(session);
    for (const k of [...this.#revokedPending]) if (k.startsWith(`${session}\0`)) this.#revokedPending.delete(k);
    this.#write();
    await this.station.closeOf(session);
  }

  async #dispose(session: string) {
    const ctx = this.#contexts.get(session);
    if (ctx === undefined) return;
    this.#contexts.delete(session);
    this.#write();
    if (this.station.status().running) {
      (await this.station.passkeys()).forget(ctx);
      await this.station.send("Target.disposeBrowserContext", { browserContextId: ctx }).catch(() => {});
    }
  }

  /// The sign-in to `sites` in `session`'s chat's context (its Farview's profile where that is its browser), or in the
  /// station's own (`station`), as the vault keeps it (signins.ts `keptOf`): its cookies, and its passkeys (a chat's
  /// only: the station's has no authenticator); the browser started if it is not running.
  async cookies(session: string, sites: string[], station: boolean): Promise<string> {
    const fv = this.#fv(session);
    if (fv !== null && !station) {
      await this.#ensureClean(session, "farview");
      return keptOf({ cookies: siteCookies(await fv.cookies(session), sites), passkeys: sitePasskeys(await fv.passkeys(session), sites) });
    }
    if (!station) {
      if (!this.#reconcileDone && this.#hasSignedIn(session, "chrome")) await this.#reconciled;
      await this.context(session);
      await this.#ensureClean(session, "chrome");
    }
    const ctx = station ? undefined : await this.context(session);
    const { cookies } = await this.station.send("Storage.getCookies", ctx ? { browserContextId: ctx } : {});
    const passkeys = ctx === undefined ? [] : await (await this.station.passkeys()).read(ctx, sites);
    return keptOf({ cookies: siteCookies(cookies, sites), passkeys });
  }

  /// A sign-in granted (`request`): its cookies and passkeys of `sites` put into `session`'s chat's context (the browser
  /// started if it is not running), taken out again at `until` (unix seconds).
  async signIn(session: string, d: { request: string; workspace?: string; sites: string[]; cookies: string; until: number }): Promise<void> {
    const state = stateOf(d.cookies);
    const cookies = siteCookies(state.cookies, d.sites);
    const passkeys = sitePasskeys(state.passkeys, d.sites);
    const key = `${session}\0${d.request}`;
    if (this.#revokedPending.has(key)) {
      this.#revokedPending.delete(key);
      return;
    }
    const fvStart = this.#fv(session);
    if (fvStart !== null) await fvStart.endpoint(session);
    else await this.context(session);
    await this.#serialize(session, async () => {
      if (this.#revokedPending.has(key)) {
        this.#revokedPending.delete(key);
        return;
      }
      const fv = this.#fv(session);
      if (fv !== null) {
        const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "farview" };
        this.#signedIn.set(session, [...(this.#signedIn.get(session) ?? []).filter((y) => y.request !== d.request), x]);
        await this.#writeDurable();
        await fv.putCookies(session, cookies);
        if (this.#revokedPending.has(key)) {
          this.#revokedPending.delete(key);
          x.revoked = true;
          this.#write();
          await this.#cleanSessionLocked(session, { engine: "farview" });
          return;
        }
        await fv.putPasskeys(session, passkeys);
        if (this.#revokedPending.has(key)) {
          this.#revokedPending.delete(key);
          x.revoked = true;
          this.#write();
          await this.#cleanSessionLocked(session, { engine: "farview" });
          return;
        }
        log.info("browser", "a sign-in put into a chat's Farview", { session, request: d.request, sites: d.sites, cookies: cookies.length, passkeys: passkeys.length });
        this.#arm(session, x);
        return;
      }
      const ctx = await this.context(session);
      if (this.#revokedPending.has(key)) {
        this.#revokedPending.delete(key);
        return;
      }
      const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "chrome" };
      this.#signedIn.set(session, [...(this.#signedIn.get(session) ?? []).filter((y) => y.request !== d.request), x]);
      await this.#writeDurable();
      if (cookies.length > 0) await this.station.send("Storage.setCookies", { browserContextId: ctx, cookies });
      if (this.#revokedPending.has(key)) {
        this.#revokedPending.delete(key);
        x.revoked = true;
        this.#write();
        await this.#cleanSessionLocked(session, { engine: "chrome" });
        return;
      }
      await (await this.station.passkeys()).put(ctx, passkeys);
      if (this.#revokedPending.has(key)) {
        this.#revokedPending.delete(key);
        x.revoked = true;
        this.#write();
        await this.#cleanSessionLocked(session, { engine: "chrome" });
        return;
      }
      log.info("browser", "a sign-in put into a chat's context", { session, request: d.request, sites: d.sites, cookies: cookies.length, passkeys: passkeys.length });
      this.#arm(session, x);
    });
  }

  /// Takes out of `session`'s chat's browser any sign-ins whose grant ended or was revoked.
  async #due(session: string) {
    if (!this.#reconcileDone && this.#hasSignedIn(session)) await this.#reconciled;
    if (this.#closed) return;
    await this.#clean(session);
  }

  async #clean(session: string): Promise<void> {
    if (!this.#hasDirty(session) && !this.#isolated.has(session)) return;
    await this.#serialize(session, () => this.#cleanSessionLocked(session));
  }

  async #cleanSessionLocked(
    session: string,
    opts?: { engine?: "chrome" | "farview"; chrome?: { cdp: Cdp; keys: Authenticators }; farviewAgent?: number; disposeOnFail?: boolean; escalate?: boolean },
  ): Promise<void> {
    const escalate = opts?.escalate !== false;
    const now = this.#fibers.now() / 1000;
    const all = this.#signedIn.get(session) ?? [];
    const dirty = all.filter((x) => this.#isDirty(x, now) && (opts?.engine === undefined || this.#engineOf(session, x) === opts.engine));
    if (dirty.length === 0) {
      if (!this.#hasDirty(session)) {
        this.#clearRetry(session);
        this.#isolated.delete(session);
      }
      return;
    }
    const chromeDirty = dirty.filter((x) => this.#engineOf(session, x) === "chrome");
    const farviewDirty = dirty.filter((x) => this.#engineOf(session, x) === "farview");
    let failed: unknown = null;

    if (chromeDirty.length > 0) {
      if (opts?.chrome !== undefined || this.station.status().running) {
        const ctx = this.#contexts.get(session);
        if (ctx === undefined) {
          for (const x of chromeDirty) this.#removeSignedIn(session, x.request);
          this.#write();
        } else {
          const send = opts?.chrome
            ? (method: string, params: object) => opts.chrome!.cdp.send(method, params)
            : (method: string, params: object) => this.station.send(method, params);
          try {
            const keys = opts?.chrome ? opts.chrome.keys : await this.station.passkeys();
            const { cookies: read } = await send("Storage.getCookies", { browserContextId: ctx });
            for (const x of chromeDirty) {
              const cookies = siteCookies(read, x.sites);
              if (cookies.length > 0) await send("Storage.setCookies", { browserContextId: ctx, cookies: expired(cookies) });
              const passkeys = await keys.takeOut(ctx, x.sites);
              this.#removeSignedIn(session, x.request);
              this.#write();
              log.info(
                "browser",
                x.revoked ? "a revoked sign-in taken out of a chat's context" : "a sign-in taken out of a chat's context as its grant ended",
                { session, request: x.request, sites: x.sites },
              );
              if (!x.revoked && (cookies.length > 0 || passkeys.length > 0)) {
                this.#takenOut(session, x.request, keptOf({ cookies, passkeys }), x.workspace);
              }
            }
          } catch (err) {
            this.#isolate(session);
            const attempts = escalate ? (this.#retryAttempts.get(session) ?? 0) + 1 : Math.max(1, this.#retryAttempts.get(session) ?? 1);
            this.#retryAttempts.set(session, attempts);
            let disposed = false;
            if (opts?.disposeOnFail || (escalate && attempts >= CHROME_DISPOSE_AFTER)) {
              try {
                const keys = opts?.chrome ? opts.chrome.keys : await this.station.passkeys();
                await send("Target.disposeBrowserContext", { browserContextId: ctx });
                keys.forget(ctx);
                this.#contexts.delete(session);
                for (const x of [...(this.#signedIn.get(session) ?? [])]) {
                  if (this.#engineOf(session, x) === "chrome") this.#removeSignedIn(session, x.request);
                }
                this.#write();
                disposed = true;
                log.warn("browser", "disposed chat Chrome context after sign-in cleanup failure", { session, error: (err as Error).message });
              } catch {}
            }
            if (!disposed) {
              this.#scheduleRetry(session);
              failed = err;
            }
          }
        }
      }
    }

    if (farviewDirty.length > 0 && this.#farview !== null) {
      const fv = this.#farview;
      for (const x of farviewDirty) {
        try {
          const res = await fv.takeOut(session, x.sites, {
            ...(opts?.farviewAgent === undefined ? { ephemeral: true } : { agent: opts.farviewAgent }),
          });
          if (!res.cleaned) continue;
          this.#removeSignedIn(session, x.request);
          this.#write();
          log.info(
            "browser",
            x.revoked ? "a revoked sign-in taken out of a chat's Farview" : "a sign-in taken out of a chat's Farview as its grant ended",
            { session, request: x.request, sites: x.sites },
          );
          if (!x.revoked && (res.cookies.length > 0 || res.passkeys.length > 0)) {
            this.#takenOut(session, x.request, keptOf({ cookies: res.cookies, passkeys: res.passkeys }), x.workspace);
          }
        } catch (err) {
          this.#isolate(session);
          if (opts?.farviewAgent === undefined) await fv.isolate(session).catch(() => {});
          const attempts = escalate ? (this.#retryAttempts.get(session) ?? 0) + 1 : Math.max(1, this.#retryAttempts.get(session) ?? 1);
          this.#retryAttempts.set(session, attempts);
          this.#scheduleRetry(session);
          failed ??= err;
          break;
        }
      }
    }

    if (!this.#hasDirty(session)) {
      this.#clearRetry(session);
      this.#isolated.delete(session);
    }
    if (failed !== null) throw failed;
  }

  /// This station process ends: lets go of the browser, which goes on running with the chats' contexts for the next
  /// one to take up.
  async close(): Promise<void> {
    this.#closed = true;
    this.#resolveReconcile();
    for (const stop of this.#timers.values()) stop();
    this.#timers.clear();
    for (const stop of this.#retryTimers.values()) stop();
    this.#retryTimers.clear();
    this.#retryAttempts.clear();
    this.#farview?.setBeforePublish(null);
    await this.station.close();
    await this.#fibers.close();
    // What the next station process takes up: written down before this one lets go.
    await this.#file?.written();
  }

  #read(): Kept | null {
    try {
      const v = JSON.parse(readFileSync(join(this.#dir, "contexts.json"), "utf8")); // sync: once, as it is made
      return typeof v?.ws === "string" && v.contexts && typeof v.contexts === "object" ? v : null;
    } catch {
      return null;
    }
  }

  /// What is kept in memory, written down off the station's thread (the latest only).
  #write() {
    this.#file ??= new PrivateFile(join(this.#dir, "contexts.json"));
    void this.#file.write(JSON.stringify({ ws: this.#ws ?? "", contexts: Object.fromEntries(this.#contexts), signedIn: Object.fromEntries(this.#signedIn) } satisfies Kept, null, 2) + "\n")
      .catch((e) => log.warn("browser", "the chats' contexts could not be written down", { error: (e as Error).message }));
  }

  /// Writes `contexts.json` and waits for the atomic rename to finish (used on revocation/reconciliation boundaries).
  async #writeDurable(): Promise<void> {
    this.#write();
    await this.#file?.written();
  }
}
