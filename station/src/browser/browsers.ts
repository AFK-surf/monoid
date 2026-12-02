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
import type { GateParts } from "./gate.ts";
import { sitePasskeys } from "./passkeys.ts";
import { type SignedIn, expired, keptOf, siteCookies, stateOf } from "./signins.ts";
import type { FarviewTabs } from "./farview.ts";
import { type SignInForm, TabForm } from "./signin-form.ts";
import type { TabInfo } from "./tabs.ts";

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
  /// The sign-ins put into each chat's context and not taken out yet, by session; their timers by `${request}\0${engine}`.
  readonly #signedIn = new Map<string, SignedIn[]>();
  readonly #timers = new Map<string, () => void>();
  /// Per-session FIFO queue serializing sign-in injection, passkey re-injection, revocation, and due cleanup.
  readonly #queues = new Map<string, Promise<void>>();
  /// Entries whose `signIn` is actively writing cookies/passkeys (skipped by out-of-queue Farview startup cleanup).
  readonly #writing = new Set<SignedIn>();
  /// Requests revoked via `revokeSignIn`, keyed by `${session}\0${request}`, preventing queued or in-flight writes.
  readonly #revokedReqs = new Set<string>();
  readonly #expectFarview: boolean;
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

  constructor(o: BrowserOptions) {
    this.#dir = o.dir;
    this.#expectFarview = o.expectFarview === true;
    this.#fibers = new Fibers("browsers", o.clock);
    this.station = new StationBrowser({ ...o, contextOwner: (ctx) => this.#ownerOf(ctx), usedTab: (session, target) => this.used(session, target),
      crashedTab: (session, tab) => this.#crashed(session, tab) });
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

  #timerKey(x: SignedIn): string {
    return `${x.request}\0${x.engine ?? "legacy"}`;
  }

  /// Serialize sign-in lifecycle operations per session so injection, passkey restore, revocation, and cleanup never race.
  #serial<T>(session: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(session) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.#queues.set(session, tail);
    void tail.finally(() => {
      if (this.#queues.get(session) === tail) this.#queues.delete(session);
    });
    return run;
  }

  /// A timer for sign-in `x` of `session`, at its end.
  #arm(session: string, x: SignedIn) {
    const k = this.#timerKey(x);
    this.#timers.get(k)?.();
    this.#timers.set(k, this.#fibers.after(Math.max(0, x.until * 1000 - this.#fibers.now()), () => {
      this.#timers.delete(k);
      void this.#due(session).catch((e) => log.warn("browser", "a sign-in could not be taken out", { session, error: (e as Error).message }));
    }));
  }

  /// The chats' Farview (browser/module.ts): while its config is active, the chats' tabs and sign-ins are there.
  useFarview(f: FarviewTabs) {
    this.#farview = f;
    f.onHostReady?.(
      (session) => this.#cleanFarviewDue(session),
      (session) => this.#hasFarviewDue(session),
    );
    for (const [session, all] of this.#signedIn) {
      if (all.some((x) => x.revoked || x.until <= this.#fibers.now() / 1000)) {
        void this.#due(session).catch((e) => log.warn("browser", "a sign-in could not be taken out", { session, error: (e as Error).message }));
      }
    }
  }

  #hasFarviewDue(session: string): boolean {
    const now = this.#fibers.now() / 1000;
    return (this.#signedIn.get(session) ?? []).some(
      (x) => (x.revoked === true || x.until <= now) && (x.engine === "farview" || x.engine === undefined) && !this.#writing.has(x),
    );
  }

  /// Directly scrubs due/revoked Farview entries on a newly started/resumed Farview host without re-entering `#serial`
  /// (so host startup triggered inside or outside `#serial` can never deadlock). Throws fail-closed on any scrub error.
  async #cleanFarviewDue(session: string): Promise<void> {
    if (this.#farview === null) return;
    const now = this.#fibers.now() / 1000;
    const ended = (this.#signedIn.get(session) ?? []).filter(
      (x) => (x.revoked === true || x.until <= now) && (x.engine === "farview" || x.engine === undefined) && !this.#writing.has(x),
    );
    for (const x of ended) {
      const res = await this.#farview.takeOut(session, x.sites);
      if (res.cleared === false) throw new Error(`Farview profile for ${session} was not cleared for ${x.request}`);
      log.info("browser", x.revoked ? "a sign-in taken out of a chat's Farview as its grant was revoked" : "a sign-in taken out of a chat's Farview as its grant ended", { session, request: x.request, sites: x.sites });
      if (!x.revoked && (res.cookies.length > 0 || res.passkeys.length > 0)) this.#takenOut(session, x.request, keptOf({ cookies: res.cookies, passkeys: res.passkeys }), x.workspace);
      if (x.engine === "farview") {
        const cur = this.#signedIn.get(session) ?? [];
        const next = cur.filter((y) => y !== x);
        if (next.length > 0) this.#signedIn.set(session, next);
        else this.#signedIn.delete(session);
        this.#write();
      } else {
        // Legacy untagged entry: Farview side confirmed clean; leave Chrome side to `#dueNow`.
        x.engine = "chrome";
        this.#write();
      }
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
    const entries = (this.#signedIn.get(session) ?? []).filter((y) => y.request === request && !y.revoked && y.until > this.#fibers.now() / 1000);
    if (entries.length === 0) return;
    for (const x of entries) {
      x.until = until;
      this.#arm(session, x);
    }
    this.#write();
  }

  /// Immediately revoke a granted sign-in across every browser engine that received it: mark the request revoked before
  /// entering the per-session queue so any in-flight or queued `signIn`/`passkeysIn` aborts or is followed strictly by
  /// `#dueNow`, and keep persisted entries until each owning engine confirms removal (without renewal write-back).
  async revokeSignIn(session: string, request: string): Promise<void> {
    const reqKey = `${session}\0${request}`;
    this.#revokedReqs.add(reqKey);
    const matching = (this.#signedIn.get(session) ?? []).filter((y) => y.request === request);
    if (matching.length > 0) {
      for (const x of matching) {
        const k = this.#timerKey(x);
        this.#timers.get(k)?.();
        this.#timers.delete(k);
        x.revoked = true;
        x.until = 0;
      }
      this.#write();
    }
    await this.#serial(session, async () => {
      // Also mark any entry registered by an in-flight `signIn` that finished just before this queued turn.
      const latest = (this.#signedIn.get(session) ?? []).filter((y) => y.request === request);
      if (latest.length > 0) {
        for (const x of latest) {
          const k = this.#timerKey(x);
          this.#timers.get(k)?.();
          this.#timers.delete(k);
          x.revoked = true;
          x.until = 0;
        }
        this.#write();
      }
      await this.#dueNow(session);
      if (!(this.#signedIn.get(session) ?? []).some((y) => y.request === request)) {
        this.#revokedReqs.delete(reqKey);
      }
    });
  }

  /// Takes up the Chrome an earlier station process left running, with the chats' contexts in it.
  async resume(): Promise<void> {
    await this.station.resume();
    if (this.station.status().running) {
      for (const session of [...this.#signedIn.keys()]) {
        await this.#due(session).catch((e) => log.warn("browser", "a sign-in could not be taken out on resume", { session, error: (e as Error).message }));
      }
      this.passkeysAgain();
    }
  }

  /// Each chat with sign-ins in its context: their passkeys asked to be put in again (`onResumed`).
  passkeysAgain() {
    for (const session of this.#signedIn.keys()) if (this.#contexts.has(session)) this.#resumed(session);
  }

  /// The passkeys of a sign-in still granted put into `session`'s chat's context again (its cookies are there still), if
  /// the browser runs with it.
  async passkeysIn(session: string, d: { request?: string; sites: string[]; cookies: string }): Promise<void> {
    return this.#serial(session, async () => {
      const fv = this.#fv(session);
      const targetEngine = fv !== null ? "farview" : "chrome";
      if (d.request !== undefined) {
        if (this.#revokedReqs.has(`${session}\0${d.request}`)) return;
        const now = this.#fibers.now() / 1000;
        const active = (this.#signedIn.get(session) ?? []).some(
          (y) => y.request === d.request && !y.revoked && y.until > now && (y.engine === undefined || y.engine === targetEngine),
        );
        if (!active) return;
      }
      const passkeys = sitePasskeys(stateOf(d.cookies).passkeys, d.sites);
      if (fv !== null) {
        // (its profile keeps them on disk: put in again only where its tab runs, no host started for it)
        if (passkeys.length > 0 && fv.status(session).running) await fv.putPasskeys(session, passkeys);
        return;
      }
      const ctx = this.#contexts.get(session);
      if (ctx === undefined || passkeys.length === 0 || !this.station.status().running) return;
      await (await this.station.passkeys()).put(ctx, passkeys);
    });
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
      // Another Chrome than the one the contexts were made in: Chrome contexts and their sign-ins went with it
      // (preserve Farview-owned sign-ins, and narrow legacy untagged records to Farview when Farview is configured).
      this.#ws = ws;
      this.#contexts.clear();
      for (const [s, all] of [...this.#signedIn]) {
        const keep: SignedIn[] = [];
        for (const x of all) {
          if (x.engine === "farview") {
            keep.push(x);
          } else if (x.engine === undefined && (this.#farview !== null || this.#expectFarview)) {
            const oldKey = this.#timerKey(x);
            this.#timers.get(oldKey)?.();
            this.#timers.delete(oldKey);
            x.engine = "farview";
            keep.push(x);
            if (!x.revoked) this.#arm(s, x);
          } else {
            const k = this.#timerKey(x);
            this.#timers.get(k)?.();
            this.#timers.delete(k);
          }
        }
        if (keep.length > 0) this.#signedIn.set(s, keep);
        else this.#signedIn.delete(s);
      }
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
    const context = await this.context(session);
    await this.#due(session);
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
    await this.context(session);
    await this.#due(session);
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
    await this.#dispose(session);
    for (const x of this.#signedIn.get(session) ?? []) {
      const k = this.#timerKey(x);
      this.#timers.get(k)?.();
      this.#timers.delete(k);
      this.#revokedReqs.delete(`${session}\0${x.request}`);
    }
    this.#signedIn.delete(session);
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
    if (fv !== null && !station) return keptOf({ cookies: siteCookies(await fv.cookies(session), sites), passkeys: sitePasskeys(await fv.passkeys(session), sites) });
    const ctx = station ? undefined : await this.context(session);
    const { cookies } = await this.station.send("Storage.getCookies", ctx ? { browserContextId: ctx } : {});
    const passkeys = ctx === undefined ? [] : await (await this.station.passkeys()).read(ctx, sites);
    return keptOf({ cookies: siteCookies(cookies, sites), passkeys });
  }

  /// A sign-in granted (`request`): its cookies and passkeys of `sites` put into `session`'s chat's context (the browser
  /// started if it is not running), taken out again at `until` (unix seconds).
  async signIn(session: string, d: { request: string; workspace?: string; sites: string[]; cookies: string; until: number }): Promise<void> {
    const reqKey = `${session}\0${d.request}`;
    return this.#serial(session, async () => {
      if (this.#revokedReqs.has(reqKey)) return;
      const state = stateOf(d.cookies);
      const cookies = siteCookies(state.cookies, d.sites);
      const passkeys = sitePasskeys(state.passkeys, d.sites);
      const fv = this.#fv(session);
      if (fv !== null) {
        const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "farview" };
        // Deduplicate by (request, engine) so a later Chrome `signInAgain` never overwrites a Farview entry.
        this.#signedIn.set(session, [...(this.#signedIn.get(session) ?? []).filter((y) => !(y.request === d.request && y.engine === "farview")), x]);
        this.#write();
        this.#writing.add(x);
        try {
          await fv.putCookies(session, cookies);
          if (!x.revoked && !this.#revokedReqs.has(reqKey)) {
            await fv.putPasskeys(session, passkeys);
          }
        } finally {
          this.#writing.delete(x);
        }
        if (x.revoked || this.#revokedReqs.has(reqKey)) {
          x.revoked = true;
          x.until = 0;
          this.#write();
          return;
        }
        log.info("browser", "a sign-in put into a chat's Farview", { session, request: d.request, sites: d.sites, cookies: cookies.length, passkeys: passkeys.length });
        this.#arm(session, x);
        return;
      }
      const ctx = await this.context(session);
      if (this.#revokedReqs.has(reqKey)) return;
      const x: SignedIn = { request: d.request, ...(d.workspace === undefined ? {} : { workspace: d.workspace }), sites: d.sites, until: d.until, engine: "chrome" };
      this.#signedIn.set(session, [...(this.#signedIn.get(session) ?? []).filter((y) => !(y.request === d.request && y.engine === "chrome")), x]);
      this.#write();
      this.#writing.add(x);
      try {
        if (cookies.length > 0) await this.station.send("Storage.setCookies", { browserContextId: ctx, cookies });
        if (!x.revoked && !this.#revokedReqs.has(reqKey)) {
          await (await this.station.passkeys()).put(ctx, passkeys);
        }
      } finally {
        this.#writing.delete(x);
      }
      if (x.revoked || this.#revokedReqs.has(reqKey)) {
        x.revoked = true;
        x.until = 0;
        this.#write();
        return;
      }
      log.info("browser", "a sign-in put into a chat's context", { session, request: d.request, sites: d.sites, cookies: cookies.length, passkeys: passkeys.length });
      this.#arm(session, x);
    });
  }

  /// Serialized entry point for taking out due or revoked sign-ins of `session`.
  async #due(session: string): Promise<void> {
    return this.#serial(session, () => this.#dueNow(session));
  }

  /// Takes out of `session`'s chat's context the sign-ins whose grant ended or was revoked, routing each entry to the
  /// exact engine (`farview`, `chrome`, or both for legacy untagged entries) and retaining entries until confirmed cleared.
  async #dueNow(session: string): Promise<void> {
    const now = this.#fibers.now() / 1000;
    const all = this.#signedIn.get(session) ?? [];
    const ended = all.filter((x) => x.revoked === true || x.until <= now);
    if (ended.length === 0) return;
    const removeEntry = (x: SignedIn) => {
      const cur = this.#signedIn.get(session) ?? [];
      const next = cur.filter((y) => y !== x);
      if (next.length > 0) this.#signedIn.set(session, next);
      else this.#signedIn.delete(session);
      this.#write();
    };
    const clearFarview = async (x: SignedIn): Promise<boolean> => {
      if (this.#farview === null) return false;
      try {
        const res = await this.#farview.takeOut(session, x.sites);
        if (res.cleared === false) return false;
        log.info("browser", x.revoked ? "a sign-in taken out of a chat's Farview as its grant was revoked" : "a sign-in taken out of a chat's Farview as its grant ended", { session, request: x.request, sites: x.sites });
        if (!x.revoked && (res.cookies.length > 0 || res.passkeys.length > 0)) this.#takenOut(session, x.request, keptOf({ cookies: res.cookies, passkeys: res.passkeys }), x.workspace);
        return true;
      } catch (e) {
        log.warn("browser", "a sign-in could not be taken out of Farview", { session, request: x.request, error: (e as Error).message });
        return false;
      }
    };
    const chromeRunning = this.station.status().running;
    const ctx = this.#contexts.get(session);
    const needChrome = ended.some((x) => x.engine === "chrome" || x.engine === undefined);
    let chromeRead: Awaited<ReturnType<StationBrowser["send"]>>["cookies"] | null = null;
    let chromeKeys: Awaited<ReturnType<StationBrowser["passkeys"]>> | null = null;
    let chromeReadFailed = false;
    if (needChrome && chromeRunning && ctx !== undefined) {
      try {
        chromeRead = (await this.station.send("Storage.getCookies", { browserContextId: ctx })).cookies;
        chromeKeys = await this.station.passkeys();
      } catch (e) {
        chromeReadFailed = true;
        log.warn("browser", "Chrome cookies or passkeys could not be read for sign-in cleanup", { session, error: (e as Error).message });
      }
    }
    const clearChrome = async (x: SignedIn): Promise<boolean> => {
      if (!chromeRunning) return false;
      if (ctx === undefined) return true;
      if (chromeReadFailed || chromeKeys === null) return false;
      try {
        const cookies = siteCookies(chromeRead ?? [], x.sites);
        if (cookies.length > 0) await this.station.send("Storage.setCookies", { browserContextId: ctx, cookies: expired(cookies) });
        const passkeys = await chromeKeys.takeOut(ctx, x.sites);
        log.info("browser", x.revoked ? "a sign-in taken out of a chat's context as its grant was revoked" : "a sign-in taken out of a chat's context as its grant ended", { session, request: x.request, sites: x.sites });
        if (!x.revoked && (cookies.length > 0 || passkeys.length > 0)) this.#takenOut(session, x.request, keptOf({ cookies, passkeys }), x.workspace);
        return true;
      } catch (e) {
        log.warn("browser", "a sign-in could not be taken out of Chrome", { session, request: x.request, error: (e as Error).message });
        return false;
      }
    };
    for (const x of ended) {
      if (x.engine === "farview") {
        if (await clearFarview(x)) removeEntry(x);
      } else if (x.engine === "chrome") {
        if (await clearChrome(x)) removeEntry(x);
      } else {
        // Legacy pre-engine record: retain Farview half while `expectFarview` awaits `useFarview()`, and narrow to any
        // engine still pending once one side confirms removal.
        const fvDone = this.#farview === null ? !this.#expectFarview : await clearFarview(x);
        const chromeDone = await clearChrome(x);
        if (fvDone && chromeDone) {
          removeEntry(x);
        } else if (fvDone && !chromeDone) {
          x.engine = "chrome";
          this.#write();
        } else if (!fvDone && chromeDone) {
          x.engine = "farview";
          this.#write();
        }
      }
    }
  }

  /// This station process ends: lets go of the browser, which goes on running with the chats' contexts for the next
  /// one to take up.
  async close(): Promise<void> {
    for (const stop of this.#timers.values()) stop();
    this.#timers.clear();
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
}
