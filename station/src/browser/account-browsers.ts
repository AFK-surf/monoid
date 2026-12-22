// Each local account's own Chrome for its sign-ins (在 station 的浏览器中登录): a local account, a subscription or a
// service alike (Colab, OpenCode Go, Kimi), with a home of its own (not a machine login, not a borrowed copy:
// accounts/index.ts `ownsBrowserProfile`) signs in, in the station's browser or the pool's console, in a Chrome
// of its own on a profile kept in that home (`<home>/.stillfail-browser-profile`, 0700): what the sites kept of it
// (cookies, local storage, IndexedDB, the cache, a device trusted) is there the next time the same account signs in,
// and never another account's. The station's own Chrome (`<data>/browser/profile`, the people's `browser:u_*` pages,
// the chats' contexts) is not this.
//
// One Chrome a home at a time, started as a sign-in asks for its page and ended as that sign-in ends: the same sign-in
// (its generation) asking again has the one there; another first waits for that one's process to have ended. Its end
// is asked (`Browser.close`), waited for, and only past its time ended by its own process group, known by its start
// (chrome.ts `kill`); never by taking its profile's lock. Whoever moves or removes the home (accounts/index.ts) waits
// for that end, confirmed, first.
//
// Its tabs are screens as `browser:acct-<n>-<targetId>` (the n-th started here, a generation's own: two accounts'
// Chromes may name a target alike), only those of the sign-in (its tab, its siblings, what they open), never the
// tabs it opened with; a pool's are none.
//
// Kept beside the profile, inside it: its passkeys (DevTools' virtual authenticator keeps them in memory alone), and
// that the sign-in state kept before (`.stillfail-login-state.json`: cookies and passkeys, of the isolated contexts
// sign-ins had before) was moved in, by version, written only once moved: one cut short is moved again.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "effect";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { platform } from "../platform/index.ts";
import type { Screens } from "../screens/source.ts";
import { PasskeysNotKept, StationBrowser, type OpenTabOptions } from "./browser.ts";
import type { Cdp } from "./cdp.ts";
import { ACCOUNT_CHROME_ARGS, type ChromeHost, chromeHost } from "./chrome.ts";
import { type Passkey, passkeyOf } from "./passkeys.ts";
import type { PoolBrowserEnd } from "./pool-browser-wire.ts";
import type { PoolBrowserLike } from "./pool-browser.ts";
import { X11PoolBrowser, shouldUseX11PoolBrowser } from "./pool-x11-browser.ts";
import { hasOAuthCallbackParams } from "./pool-egress-proxy.ts";
import { allCookies } from "./signins.ts";

/// An account's Chrome profile, in its home. Never lent, copied or moved with the account (share/, pool/).
export const ACCOUNT_PROFILE_DIR = ".stillfail-browser-profile";
/// Its passkeys, in the profile.
export const ACCOUNT_PASSKEYS_FILE = "stillfail-passkeys.json";
/// That the state kept before was moved in, and by which version of the move.
export const ACCOUNT_MIGRATED_FILE = "stillfail-migrated.json";
export const ACCOUNT_MIGRATION_VERSION = 1;
/// The sign-in state the isolated contexts kept before, in the home (accounts/login.ts LOGIN_BROWSER_FILE).
export const LEGACY_LOGIN_STATE_FILE = ".stillfail-login-state.json";
/// How many accounts' Chromes run at once, at most.
export const ACCOUNT_BROWSERS_MOST = 4;
/// The prefix of an account's Chrome's screens.
export const ACCOUNT_SCREEN_PREFIX = "acct-";

export type AccountBrowsersOptions = {
  /// <data>/browser/accounts: each Chrome's own record (state.json, its port), by its home.
  dir: string;
  screens?: Screens & { changed?(): void };
  /// How a Chrome is had (a test's own); none: the machine's, on `profile`.
  chrome?: (o: { dir: string; profile: string; binary?: string; headless?: boolean }) => ChromeHost;
  /// Resolved browser launch settings (`binary`, `headless`), evaluated per start so config changes take effect on the next sign-in.
  browser?: () => { binary?: string; headless?: boolean };
  /// Optional factory override for zero-CDP X11 pool browsers (tests).
  x11Pool?: (o: { runDir: string; profile: string; chromium: string; egressProxyUrl?: string; egressSourceIp?: string; egressDns?: string; egressTimezone?: string; egressLang?: string; egressExpectedIp?: string; noteRequest: (url: string) => void; dispose: () => void }) => PoolBrowserLike & { stop(reason: PoolBrowserEnd): Promise<void> };
  clock?: Clock.Clock;
  later?: (ms: number, f: () => void) => () => void;
  most?: number;
};

/// One account's Chrome, of one sign-in.
export type AccountBrowser = {
  readonly seq: number;
  readonly home: string;
  readonly generation: string;
  readonly browser: StationBrowser;
};

type Instance = AccountBrowser & {
  /// The home as its sign-in named it (it may be moved since: `closedHome` finds it by this too).
  given: string;
  profile: string;
  run: string;
  pool: boolean;
  workspace: string | null;
  closing: Promise<void> | null;
  /// Its passkeys file was read (or found not there): only then written, so one not read, or a Chrome that failed
  /// before reading it, never writes over what it kept.
  keysLoaded: boolean;
  /// Its process ended but its passkeys were not kept: its end stays refused to its sign-in (`closing`), and it is let
  /// go of by the next sign-in of its home.
  unkept: boolean;
};

const seen = (e: unknown) => (e as NodeJS.ErrnoException)?.code;

/// The passkeys an account keeps (none: none kept); null where its file is there but cannot be read.
export async function readAccountPasskeys(profile: string): Promise<Passkey[] | null> {
  let text: string;
  try {
    text = await readFile(join(profile, ACCOUNT_PASSKEYS_FILE), "utf8");
  } catch (e) {
    return seen(e) === "ENOENT" ? [] : null;
  }
  try {
    const v = JSON.parse(text);
    if (!Array.isArray(v?.passkeys)) return null;
    const keys = v.passkeys.map(passkeyOf);
    // (one row not understood makes it unreadable: written over, it would be lost)
    return keys.includes(null) ? null : (keys as Passkey[]);
  } catch {
    return null;
  }
}

/// The sign-in state kept before, read for a move that removes it after: all of it or nothing (a row of it not
/// understood is not dropped).
export function legacyStateStrict(text: string): { cookies: ReturnType<typeof allCookies>; passkeys: Passkey[] } {
  let v: any;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("does not parse");
  }
  const isObject = v !== null && typeof v === "object" && !Array.isArray(v);
  if (!Array.isArray(v) && !isObject) throw new Error("is neither a list nor an object");
  const rows: unknown[] = Array.isArray(v) ? v : v.cookies === undefined ? [] : Array.isArray(v.cookies) ? v.cookies : (() => { throw new Error("its cookies are not a list"); })();
  const cookies = allCookies(rows);
  if (cookies.length !== rows.length) throw new Error("a cookie of it is not understood");
  const items: unknown[] = !isObject || v.passkeys === undefined ? [] : Array.isArray(v.passkeys) ? v.passkeys : (() => { throw new Error("its passkeys are not a list"); })();
  const passkeys = items.map(passkeyOf);
  if (passkeys.includes(null)) throw new Error("a passkey of it is not understood");
  return { cookies, passkeys: passkeys as Passkey[] };
}

/// Whether the state kept before was moved into `profile` (by this version or a later one).
export async function accountMigrated(profile: string): Promise<boolean> {
  try {
    const v = JSON.parse(await readFile(join(profile, ACCOUNT_MIGRATED_FILE), "utf8"));
    return Number.isInteger(v?.version) && v.version >= ACCOUNT_MIGRATION_VERSION;
  } catch {
    return false;
  }
}

/// `home`'s Chrome profile made (0700) and checked: the home's own directory, not a link to another (two accounts
/// never share one). Its real path.
export async function accountProfile(home: string): Promise<{ home: string; profile: string }> {
  const real = await realpath(home);
  const profile = join(real, ACCOUNT_PROFILE_DIR);
  try {
    const st = await lstat(profile);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`the account's browser profile is not a directory of its own: ${profile}`);
  } catch (e) {
    if (seen(e) !== "ENOENT") throw e;
    await mkdir(profile, { mode: 0o700 });
  }
  await chmod(profile, 0o700);
  if ((await realpath(profile)) !== profile) throw new Error(`the account's browser profile is not a directory of its own: ${profile}`);
  return { home: real, profile };
}

export class AccountBrowsers {
  readonly #o: AccountBrowsersOptions;
  readonly #byHome = new Map<string, Instance>();
  /// Starts under way, by home: another for the same home waits for it.
  readonly #starting = new Map<string, Promise<unknown>>();
  /// Chromes being started now, not yet among `#byHome`: held against the most at once with them.
  #beginning = 0;
  #seq = 0;
  #closed = false;

  constructor(o: AccountBrowsersOptions) {
    this.#o = o;
  }

  /// The running ones (a test's look).
  list(): AccountBrowser[] {
    return [...this.#byHome.values()];
  }

  /// Opens sign-in `generation`'s page in `home`'s Chrome (started if it is not running; one of another sign-in ended
  /// first). Its browser and the tab's target id.
  async open(home: string, generation: string, url: string, options: OpenTabOptions): Promise<{ browser: AccountBrowser; targetId: string }> {
    if (this.#closed) throw new Error("The station is stopping.");
    const { home: real, profile } = await accountProfile(home);
    // (one start a home at a time: a second waits for the first, then finds it)
    while (this.#starting.has(real)) await this.#starting.get(real)!.catch(() => {});
    // (the station may have begun to stop meanwhile: looked at again with nothing awaited before it is registered, so
    // `closeAll` either waits for this start or it never begins)
    if (this.#closed) throw new Error("The station is stopping.");
    const step = this.#openIn(real, profile, home, generation, url, options);
    const held = step.catch(() => {});
    this.#starting.set(real, held);
    try {
      return await step;
    } finally {
      if (this.#starting.get(real) === held) this.#starting.delete(real);
    }
  }

  async #openIn(real: string, profile: string, given: string, generation: string, url: string, options: OpenTabOptions): Promise<{ browser: AccountBrowser; targetId: string }> {
    const pool = options.pool === true;
    const workspace = options.workspace ?? null;
    let inst = this.#byHome.get(real);
    // (an earlier sign-in's whose process ended with its passkeys unkept: that refusal stays its own, this goes on)
    if (inst !== undefined && inst.unkept) {
      this.#byHome.delete(real);
      await rm(inst.run, { recursive: true, force: true }).catch(() => {});
      inst = undefined;
    }
    if (inst !== undefined && (inst.closing !== null || inst.generation !== generation || inst.pool !== pool || inst.workspace !== workspace)) {
      // Another sign-in's (or one ending): its process ended first, confirmed.
      await this.close(inst);
      inst = undefined;
    }
    const started = inst === undefined;
    if (inst === undefined) {
      // (its place among the most at once taken as it is checked, before anything is awaited: two starting together
      // never both take the last)
      if (this.#running() + this.#beginning >= (this.#o.most ?? ACCOUNT_BROWSERS_MOST)) throw new Error("too many accounts are signing in on this station at once: finish or cancel one, then try again");
      this.#beginning++;
      try {
        // (its own record's directory, where its Chrome is started from)
        await mkdir(this.#runOf(real), { recursive: true, mode: 0o700 });
        const settings = this.#o.browser?.();
        const useX11 =
          pool &&
          (this.#o.x11Pool !== undefined ||
            (this.#o.chrome === undefined && (await shouldUseX11PoolBrowser(profile, { binary: settings?.binary }))));
        const pe = options?.poolEgress;
        if (pe?.strict === true && pe.proxyUrl === undefined && pe.sourceIp === undefined) {
          throw new Error("egress_strict requires egress_proxy_url or egress_source_ip for pool browser launch");
        }
        if ((pe?.proxyUrl !== undefined || pe?.sourceIp !== undefined) && !useX11) {
          throw new Error(
            pe.proxyUrl !== undefined
              ? "egress_proxy_url requires the zero-CDP X11 pool-netns browser backend (cannot fall back to unbound browser)"
              : "egress_source_ip requires the zero-CDP X11 pool-netns browser backend (cannot fall back to unbound browser)",
          );
        }
        inst = useX11 ? await this.#startX11(real, profile, given, generation, workspace, pe) : this.#start(real, profile, given, generation, pool, workspace);
      } finally {
        this.#beginning--;
      }
    }
    try {
      const targetId = await inst.browser.openTab(url, options);
      return { browser: inst, targetId };
    } catch (e) {
      // (one started for this tab and left with none: ended, not left running for nobody; one whose end is not
      // confirmed stays, its home held, refused again to whoever waits for it: `closedHome`)
      if (started) {
        try {
          await this.close(inst);
        } catch (ended) {
          throw new Error(`${(e as Error).message}; and its browser did not end: ${(ended as Error).message}`);
        }
      }
      throw e;
    }
  }

  /// Once no Chrome of `home` (as its sign-in named it, or where it is now) runs: each there ended, confirmed; refused
  /// where one's end is not. What moves or removes the home waits for this, whether its page opened or not.
  async closedHome(home: string): Promise<void> {
    const real = await realpath(home).catch(() => null);
    for (let s = real === null ? undefined : this.#starting.get(real); s !== undefined; s = real === null ? undefined : this.#starting.get(real)) await s.catch(() => {});
    for (const inst of [...this.#byHome.values()]) {
      if (inst.home === real || inst.given === home) await this.close(inst);
    }
  }

  /// How many of its Chromes may still run (one whose process ended unkept is not counted).
  #running(): number {
    let n = 0;
    for (const inst of this.#byHome.values()) if (!inst.unkept) n++;
    return n;
  }

  #runOf(real: string): string {
    return join(this.#o.dir, createHash("sha256").update(real).digest("hex").slice(0, 16));
  }

  #start(real: string, profile: string, given: string, generation: string, pool: boolean, workspace: string | null): Instance {
    const seq = ++this.#seq;
    const run = this.#runOf(real);
    const settings = this.#o.browser?.();
    const chromeOpts = {
      dir: run,
      profile,
      ...(settings?.binary !== undefined ? { binary: settings.binary } : {}),
      ...(settings?.headless !== undefined ? { headless: settings.headless } : {}),
    };
    const chrome = this.#o.chrome?.(chromeOpts) ?? chromeHost({ ...chromeOpts, extraArgs: ACCOUNT_CHROME_ARGS });
    const inst: Instance = {
      seq, home: real, given, generation, profile, run, pool, workspace, closing: null, keysLoaded: false, unkept: false,
      browser: null as unknown as StationBrowser,
    };
    (inst as { browser: StationBrowser }).browser = new StationBrowser({
      dir: run,
      chrome,
      ...(this.#o.screens ? { screens: this.#o.screens } : {}),
      ...(this.#o.clock ? { clock: this.#o.clock } : {}),
      ...(this.#o.later ? { later: this.#o.later } : {}),
      account: {
        screenPrefix: `${ACCOUNT_SCREEN_PREFIX}${seq}-`,
        publish: !pool,
        prepare: (cdp) => this.#prepare(inst, given, cdp),
        keep: (passkeys) => this.#keep(inst, passkeys),
      },
    });
    this.#byHome.set(real, inst);
    log.info("browser", "an account's own browser opened", { seq, pool });
    return inst;
  }

  /// Zero-CDP X11 + netns pool browser for an account's pool sign-in (no `--remote-debugging-port`).
  async #startX11(real: string, profile: string, given: string, generation: string, workspace: string | null, poolEgress?: { proxyUrl?: string; sourceIp?: string; dnsServer?: string; strict?: boolean; timezone?: string; lang?: string; expectedIp?: string }): Promise<Instance> {
    const seq = ++this.#seq;
    const run = this.#runOf(real);
    const settings = this.#o.browser?.();
    const chromium = settings?.binary ?? (await platform.browsersSoon(process.env))[0];
    if (!chromium) throw new Error("There is no Chrome on this machine: install Google Chrome (or Chromium or Edge) and ask again.");
    let asked: string | null = null;
    let tabId = "";
    const noteCallback = (url: string) => {
      // Sticky OAuth callback capture: never let a later non-callback request overwrite a recorded code=/error= URL.
      if (asked !== null && hasOAuthCallbackParams(asked) && !hasOAuthCallbackParams(url)) return;
      asked = url;
    };
    const pool = this.#o.x11Pool
      ? this.#o.x11Pool({
          runDir: run,
          profile,
          chromium,
          ...(poolEgress?.proxyUrl !== undefined ? { egressProxyUrl: poolEgress.proxyUrl } : {}),
          ...(poolEgress?.sourceIp !== undefined ? { egressSourceIp: poolEgress.sourceIp } : {}),
          ...(poolEgress?.dnsServer !== undefined ? { egressDns: poolEgress.dnsServer } : {}),
          ...(poolEgress?.timezone !== undefined ? { egressTimezone: poolEgress.timezone } : {}),
          ...(poolEgress?.lang !== undefined ? { egressLang: poolEgress.lang } : {}),
          ...(poolEgress?.expectedIp !== undefined ? { egressExpectedIp: poolEgress.expectedIp } : {}),
          noteRequest: noteCallback,
          dispose: () => { this.#o.screens?.changed?.(); },
        })
      : new X11PoolBrowser({
          runDir: run,
          profile,
          chromium,
          ...(poolEgress?.proxyUrl !== undefined ? { egressProxyUrl: poolEgress.proxyUrl } : {}),
          ...(poolEgress?.sourceIp !== undefined ? { egressSourceIp: poolEgress.sourceIp } : {}),
          ...(poolEgress?.dnsServer !== undefined ? { egressDns: poolEgress.dnsServer } : {}),
          ...(poolEgress?.timezone !== undefined ? { egressTimezone: poolEgress.timezone } : {}),
          ...(poolEgress?.lang !== undefined ? { egressLang: poolEgress.lang } : {}),
          ...(poolEgress?.expectedIp !== undefined ? { egressExpectedIp: poolEgress.expectedIp } : {}),
          noteRequest: noteCallback,
          now: () => wall.now(),
          used: () => {},
          dispose: () => { this.#o.screens?.changed?.(); },
        });
    const adapter = {
      available: () => true,
      screenOf: (id: string) => `browser:${ACCOUNT_SCREEN_PREFIX}${seq}-${id}`,
      openTab: async (url: string) => {
        tabId = await pool.start(url);
        return tabId;
      },
      hasTab: (id: string) => id !== "" && id === tabId && pool.open,
      closeTab: async (id: string, reason: PoolBrowserEnd = "cancelled") => {
        if (id === tabId) await pool.stop(reason);
      },
      poolBrowser: (id: string): PoolBrowserLike | null => (id === tabId && pool.open ? pool : null),
      tabUrl: () => null,
      askedUrl: (id: string) => (id === tabId ? asked : null),
      openLoginSiblingTab: async () => null,
      flushed: async () => {},
      quit: async () => { await pool.stop("cancelled"); },
    };
    const inst: Instance = {
      seq, home: real, given, generation, profile, run, pool: true, workspace, closing: null, keysLoaded: true, unkept: false,
      browser: adapter as unknown as StationBrowser,
    };
    this.#byHome.set(real, inst);
    log.info("browser", "an account's own zero-CDP X11 pool browser opened", { seq });
    return inst;
  }

  /// Ready for its first sign-in tab: the state kept before moved in (once, by version), its passkeys read.
  async #prepare(inst: Instance, given: string, cdp: Cdp): Promise<Passkey[]> {
    let passkeys = await readAccountPasskeys(inst.profile);
    if (passkeys === null) {
      log.warn("browser", "an account's passkeys could not be read; kept as they are");
      passkeys = [];
    } else {
      inst.keysLoaded = true;
    }
    if (await accountMigrated(inst.profile)) return passkeys;
    const legacyPath = join(given, LEGACY_LOGIN_STATE_FILE);
    let legacy: string | null = null;
    try {
      legacy = await readFile(legacyPath, "utf8");
    } catch (e) {
      if (seen(e) !== "ENOENT") throw e;
    }
    if (legacy !== null) {
      // (read strictly: one not wholly understood, or whose passkeys cannot join the account's, is kept for a later
      // try, never marked as moved nor removed)
      let state: ReturnType<typeof legacyStateStrict>;
      try {
        state = legacyStateStrict(legacy);
      } catch (e) {
        throw new Error(`the sign-in state kept before ${(e as Error).message}; it is kept for a later try`);
      }
      if (state.passkeys.length > 0 && !inst.keysLoaded) throw new Error("the account's passkeys could not be read; the sign-in state kept before is kept for a later try");
      const cookies = state.cookies;
      if (cookies.length > 0) await cdp.send("Storage.setCookies", { cookies });
      if (state.passkeys.length > 0) {
        const have = new Set(passkeys.map((p) => p.credentialId));
        passkeys = [...passkeys, ...state.passkeys.filter((p) => !have.has(p.credentialId))];
        await this.#write(inst, passkeys);
      }
    }
    await writePrivateSoon(join(inst.profile, ACCOUNT_MIGRATED_FILE), JSON.stringify({ version: ACCOUNT_MIGRATION_VERSION }) + "\n");
    // (moved: never read again, so a sign-out since is not undone by it)
    if (legacy !== null) await rm(legacyPath, { force: true }).catch((e) => log.warn("browser", "the sign-in state kept before was not removed", { error: (e as Error).message }));
    log.info("browser", "an account's sign-in state kept before moved into its own browser", { moved: legacy !== null });
    return passkeys;
  }

  /// Its passkeys written as its browser holds them: never where its file was not read (refused where that leaves new
  /// ones unkept).
  async #keep(inst: Instance, passkeys: Passkey[]): Promise<void> {
    if (!inst.keysLoaded) {
      if (passkeys.length > 0) throw new Error(`the account's passkeys could not be read, so the ${passkeys.length} it holds were not kept`);
      return;
    }
    await this.#write(inst, passkeys);
  }

  async #write(inst: Instance, passkeys: Passkey[]): Promise<void> {
    await writePrivateSoon(join(inst.profile, ACCOUNT_PASSKEYS_FILE), JSON.stringify({ version: 1, passkeys }) + "\n");
  }

  /// The account browser whose screen `screen` is (`browser:acct-<n>-<targetId>`), and the target's id.
  ofScreen(screen: string): { browser: AccountBrowser; targetId: string } | null {
    const tail = screen.startsWith("browser:") ? screen.slice("browser:".length) : screen;
    const m = /^acct-(\d+)-(.+)$/.exec(tail);
    if (m === null) return null;
    const seq = Number(m[1]);
    for (const inst of this.#byHome.values()) if (inst.seq === seq && inst.closing === null) return { browser: inst, targetId: m[2]! };
    return null;
  }

  /// A sibling of a sign-in's tab, in its account's Chrome (null, fail-closed: not a sign-in tab's, another workspace's,
  /// a pool's, or ending).
  async openLoginSiblingTab(fromScreen: string, url: string, workspace: string | null): Promise<string | null> {
    const at = this.ofScreen(fromScreen);
    if (at === null || (at.browser as Instance).pool) return null;
    return at.browser.browser.openLoginSiblingTab(at.targetId, url, workspace);
  }

  /// Ends `browser` (its sign-in's tabs saved, the process asked to close and waited for): once ended, confirmed. Every
  /// caller shares the one end; one not confirmed is refused, and tried again by the next.
  close(browser: AccountBrowser): Promise<void> {
    const inst = browser as Instance;
    if (inst.closing !== null) return inst.closing;
    const closing = (async () => {
      await inst.browser.flushed();
      await inst.browser.quit();
      if (this.#byHome.get(inst.home) === inst) this.#byHome.delete(inst.home);
      await rm(inst.run, { recursive: true, force: true }).catch(() => {});
      log.info("browser", "an account's own browser ended", { seq: inst.seq });
    })();
    inst.closing = closing;
    closing.catch((e) => {
      if (e instanceof PasskeysNotKept) {
        // (its process ended: let go of, its end refused for good to its sign-in, its home kept)
        log.warn("browser", "an account's own browser ended without its passkeys kept", { seq: inst.seq, error: e.message });
        inst.unkept = true;
        return;
      }
      log.warn("browser", "an account's own browser's end was not confirmed", { seq: inst.seq, error: (e as Error).message });
      if (inst.closing === closing) inst.closing = null;
    });
    return closing;
  }

  /// This station process ends: every account's Chrome ended (a sign-in does not outlive it).
  async closeAll(): Promise<void> {
    this.#closed = true;
    // (starts under way finish first, so none is left out of what is ended)
    while (this.#starting.size > 0) await Promise.all([...this.#starting.values()].map((s) => s.catch(() => {})));
    await Promise.all([...this.#byHome.values()].map((i) => this.close(i).catch(() => {})));
  }
}
