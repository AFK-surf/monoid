// A login's page in the station's own browser (在 station 的浏览器中登录): a person who would
// rather not do a login's browser step on their own device (or whose device cannot: a web page takes no loopback
// callback) has the station open the page in a tab of its browser, and drives that tab from their app (a screen,
//). The page is the one the login command opened: one that comes back to a loopback port comes
// back to the command on this machine, with nothing to relay or paste. The tab is the login's, by a key of its own
// (`machine:<id>`, `profile:<id>`): kept while the login goes on (a person who went back finds it again), closed as it
// ends; a person closing it themselves is heard, and the login told again. A local account's sign-in (its home known:
// `OpenTabOptions.home`) opens in that account's own Chrome (browser/account-browsers.ts) rather than the station's;
// its end is awaited (`close`, `closed`): whoever moves or removes the home waits for its process to have ended.
import type { PoolBrowserEnd } from "../browser/pool-browser-wire.ts";
import type { PoolBrowserLike } from "../browser/pool-browser.ts";
import { type OpenTabOptions, PasskeysNotKept } from "../browser/browser.ts";
import type { AccountBrowser, AccountBrowsers } from "../browser/account-browsers.ts";
export type { OpenTabOptions };
import { log } from "../ops/log.ts";

/// What of the station's browser the logins use (browser/browser.ts StationBrowser).
export type PagesBrowser = {
  available(): boolean;
  openTab(url: string, options?: OpenTabOptions): Promise<string>;
  hasTab(targetId: string): boolean;
  closeTab(targetId: string, reason?: PoolBrowserEnd): Promise<void>;
  poolBrowser?(targetId: string): PoolBrowserLike | null;
  /// Where a tab is now (its address changing is told as the screens' change).
  tabUrl?(targetId: string): string | null;
  /// The last page of this machine a tab asked for (a sign-in's callback), answered or not.
  askedUrl?(targetId: string): string | null;
  /// The screen of tab `targetId` (none: `browser:<targetId>`).
  screenOf?(targetId: string): string;
};

/// The screen a tab of the station's browser is (browser/tabs.ts).
export const tabScreen = (targetId: string) => `browser:${targetId}`;

/// A login's page open: its tab, in which browser (an account's own, or the station's), of which sign-in.
type Page = { id: string; workspace: string | null; generation: string | undefined; browser: PagesBrowser; account: AccountBrowser | null };
/// A page being opened: asked again meanwhile, the same one (only within the same workspace and sign-in); closed
/// meanwhile (`cancelled`), what it opened is closed as it comes (`shut`).
type Opening = { workspace: string | null; generation: string | undefined; promise: Promise<string>; cancelled: boolean; closeReason?: PoolBrowserEnd; shut: Promise<void> | null };

export class LoginPages {
  readonly #browser: PagesBrowser;
  readonly #accounts: AccountBrowsers | null;
  /// The page open for each login, by its key.
  readonly #pages = new Map<string, Page>();
  readonly #listeners = new Set<(key: string) => void>();
  readonly #opening = new Map<string, Opening>();
  /// Pages being closed, by key: every caller waits for the one end.
  readonly #closing = new Map<string, { generation: string | undefined; promise: Promise<void> }>();
  /// Pages whose end was not confirmed (an account's Chrome still there), by key: asked again as they are waited for.
  readonly #stuck = new Map<string, Page>();
  /// The account home each login's page opened (or began to open) in, one entry an open: its Chromes confirmed gone by
  /// `closed`, which lets go of the entry it confirmed (never a newer open's).
  readonly #homes = new Map<string, { home: string }>();
  /// Where each login's tab was last seen, by key: a change of it is told (the page a sign-in comes back to).
  readonly #urls = new Map<string, string | null>();

  /// `watch`: hears each time the station's screens change (a tab came or went). `accounts`: the local accounts' own
  /// Chromes (none: every sign-in in the station's browser, as before them).
  constructor(browser: PagesBrowser, watch: (changed: () => void) => () => void, accounts: AccountBrowsers | null = null) {
    this.#browser = browser;
    this.#accounts = accounts;
    watch(() => {
      for (const [key, page] of [...this.#pages]) {
        if (page.browser.hasTab(page.id)) {
          const url = page.browser.tabUrl?.(page.id) ?? null;
          if (url === (this.#urls.get(key) ?? null)) continue;
          this.#urls.set(key, url);
          this.#tell(key);
          continue;
        }
        this.#pages.delete(key);
        this.#urls.delete(key);
        // (an account's Chrome goes with its sign-in's tab: ended in the background, waited for as `closed`)
        if (page.account !== null) {
          const ending = this.#closing.get(key);
          this.#track(
            key,
            page.generation,
            (async () => {
              if (ending !== undefined) await ending.promise.catch(() => {});
              await this.#shut(key, page, "tab_closed");
            })(),
          );
        }
        this.#tell(key);
      }
    });
  }

  /// Hears the key of each login whose tab came or went.
  changes(listener: (key: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /// Whether a page can be opened here: the station has a browser.
  can(): boolean {
    return this.#browser.available();
  }

  #live(key: string): Page | null {
    const page = this.#pages.get(key);
    return page !== undefined && page.browser.hasTab(page.id) ? page : null;
  }

  /// Where the tab open for `key` is now, if one is.
  urlOf(key: string): string | null {
    const page = this.#live(key);
    return page === null ? null : (page.browser.tabUrl?.(page.id) ?? null);
  }

  /// The last page of this machine the tab open for `key` asked for, if it asked for one.
  askedOf(key: string): string | null {
    const page = this.#pages.get(key);
    return page === undefined ? null : (page.browser.askedUrl?.(page.id) ?? null);
  }

  poolBrowser(key: string): PoolBrowserLike | null {
    const page = this.#pages.get(key);
    return page === undefined ? null : (page.browser.poolBrowser?.(page.id) ?? null);
  }

  /// The screen of the tab open for `key`, if one is.
  screenOf(key: string): string | null {
    const page = this.#live(key);
    return page === null ? null : (page.browser.screenOf?.(page.id) ?? tabScreen(page.id));
  }

  /// The tab for `key`: the one open (in a window of its own, so seen as it is: browser.ts openTab), else a new one at
  /// `url`. Its screen. Refuses cross-workspace reuse when a live tab for `key` belongs to another workspace. One of
  /// another sign-in (`options.generation`) is closed, its end waited for, first. What it opens is known (`#opening`)
  /// from before anything is awaited, so a close meanwhile closes what it opens, and its account's home from then too.
  open(key: string, url: string, options?: OpenTabOptions): Promise<string> {
    const ws = options?.workspace ?? null;
    const generation = options?.generation;
    const had = this.#live(key);
    if (had !== null) {
      if (generation !== undefined && had.generation !== undefined && had.generation !== generation) {
        void this.close(key);
        return this.open(key, url, options);
      }
      if ((had.browser.poolBrowser?.(had.id) != null) !== (options?.pool === true)) return Promise.reject(new Error("the sign-in browser is closing"));
      if (had.workspace !== ws) return Promise.reject(new Error("this login page is already open in another workspace"));
      return Promise.resolve(had.browser.screenOf?.(had.id) ?? tabScreen(had.id));
    }
    if (this.#pages.has(key)) void this.close(key, "tab_closed");
    const pending = this.#opening.get(key);
    if (pending) {
      if (pending.workspace !== ws) return Promise.reject(new Error("this login page is already opening in another workspace"));
      if (generation === undefined || pending.generation === undefined || pending.generation === generation) return pending.promise;
      void this.close(key);
      return this.open(key, url, options);
    }
    const openOpts: OpenTabOptions | undefined = options ? { ...options, workspace: ws } : undefined;
    const home = this.#accounts !== null ? (options?.home?.() ?? null) : null;
    const priorEnding = this.#closing.get(key);
    const opening: Opening = { workspace: ws, generation, promise: null as unknown as Promise<string>, cancelled: false, shut: null };
    opening.promise = Promise.resolve()
      .then(async () => {
        if (opening.cancelled) throw new Error("the sign-in ended while its page opened");
        // (an end under way, or one not confirmed, of this login's page or of its account's Chrome: waited for first)
        // (one whose process ended with its passkeys unkept stays refused to its own sign-in alone: this one goes on)
        await this.#drainBeforeOpen(key, priorEnding, opening);
        if (opening.cancelled) throw new Error("the sign-in ended while its page opened");
        let page: Page;
        if (home !== null) {
          this.#homes.set(key, { home });
          const { browser, targetId } = await this.#accounts!.open(home, generation ?? key, url, openOpts ?? {});
          page = { id: targetId, workspace: ws, generation, browser: browser.browser, account: browser };
        } else {
          if (openOpts?.poolEgress !== undefined) {
            throw new Error("egress_source_ip requires an isolated account X11 browser; refusing to fall back to the station default browser");
          }
          const id = openOpts ? await this.#browser.openTab(url, openOpts) : await this.#browser.openTab(url);
          page = { id, workspace: ws, generation, browser: this.#browser, account: null };
        }
        if (opening.cancelled) {
          // Closed while it opened: what it opened goes too, its end what the close waits for.
          opening.shut = this.#shut(key, page, opening.closeReason ?? "cancelled");
          opening.shut.catch(() => {});
          throw new Error("the sign-in ended while its page opened");
        }
        this.#pages.set(key, page);
        this.#urls.set(key, page.browser.tabUrl?.(page.id) ?? null);
        log.info("logins", "a login's page opened in the station's browser", { login: key, own: page.account !== null });
        this.#tell(key);
        return page.browser.screenOf?.(page.id) ?? tabScreen(page.id);
      })
      .finally(() => {
        if (this.#opening.get(key) === opening) this.#opening.delete(key);
      });
    this.#opening.set(key, opening);
    return opening.promise;
  }

  /// The login ended: its tab closed (an account's own Chrome with it). Once ended: an account's Chrome's process
  /// confirmed gone (refused where it is not). Every caller while it ends waits for the same end. `generation`: only
  /// that sign-in's page (one of a newer sign-in is left as it is).
  close(key: string, reason?: PoolBrowserEnd, generation?: string): Promise<void> {
    const ending = this.#closing.get(key);
    const ours = (g: string | undefined) => generation === undefined || g === undefined || g === generation;
    const page = this.#pages.get(key);
    const opening = this.#opening.get(key);
    const pageOurs = page !== undefined && ours(page.generation);
    const openingOurs = opening !== undefined && ours(opening.generation);
    if (!pageOurs && !openingOurs) {
      if (ending !== undefined && ours(ending.generation)) return ending.promise;
      const stuck = this.#stuck.get(key);
      return stuck !== undefined && ours(stuck.generation) ? this.#track(key, stuck.generation, this.#shut(key, stuck, reason)) : Promise.resolve();
    }
    if (openingOurs) {
      opening!.cancelled = true;
      opening!.closeReason = reason;
      this.#opening.delete(key);
    }
    if (pageOurs) {
      this.#pages.delete(key);
      this.#urls.delete(key);
      this.#tell(key);
    }
    const closingGen = pageOurs ? page!.generation : openingOurs ? opening!.generation : generation;
    return this.#track(
      key,
      closingGen,
      (async () => {
        if (ending !== undefined) await ending.promise.catch(() => {});
        if (openingOurs) {
          await opening!.promise.catch(() => {});
          await opening!.shut;
        }
        if (pageOurs) await this.#shut(key, page!, reason);
      })(),
    );
  }

  /// Once `key`'s page has ended (none: at once): an account's Chrome's process confirmed gone, whether a page of it
  /// opened or not (its account's home's Chromes: account-browsers.ts `closedHome`); refused where it is not (an end not
  /// confirmed is asked again here).
  async closed(key: string): Promise<void> {
    const ending = this.#closing.get(key);
    if (ending !== undefined) await ending.promise;
    const stuck = this.#stuck.get(key);
    if (stuck !== undefined) await this.#track(key, stuck.generation, this.#shut(key, stuck));
    const entry = this.#homes.get(key);
    if (entry !== undefined && this.#accounts !== null && !this.#pages.has(key) && !this.#opening.has(key)) {
      await this.#accounts.closedHome(entry.home);
      // (confirmed: let go of, unless an open of it began meanwhile)
      if (this.#homes.get(key) === entry && !this.#pages.has(key) && !this.#opening.has(key)) this.#homes.delete(key);
    }
  }

  async #drainBeforeOpen(
    key: string,
    priorEnding: { generation: string | undefined; promise: Promise<void> } | undefined,
    opening: Opening,
  ): Promise<void> {
    const ignorePasskeys = (e: unknown) => {
      if (!(e instanceof PasskeysNotKept)) throw e;
    };
    if (priorEnding !== undefined) await priorEnding.promise.catch(ignorePasskeys);
    if (opening.cancelled) return;
    const stuck = this.#stuck.get(key);
    if (stuck !== undefined) await this.#track(key, stuck.generation, this.#shut(key, stuck)).catch(ignorePasskeys);
    if (opening.cancelled) return;
    const prevHome = this.#homes.get(key);
    if (prevHome !== undefined && this.#accounts !== null) {
      await this.#accounts.closedHome(prevHome.home).catch(ignorePasskeys);
      if (this.#homes.get(key) === prevHome) this.#homes.delete(key);
    }
  }

  #track(key: string, generation: string | undefined, p: Promise<void>): Promise<void> {
    const entry: { generation: string | undefined; promise: Promise<void> } = { generation, promise: null as unknown as Promise<void> };
    const tracked = p.finally(() => {
      if (this.#closing.get(key) === entry) this.#closing.delete(key);
    });
    entry.promise = tracked;
    this.#closing.set(key, entry);
    // (a caller that does not wait is not left an unhandled refusal: the next to wait hears it)
    tracked.catch(() => {});
    return tracked;
  }

  async #shut(key: string, page: Page, reason?: PoolBrowserEnd): Promise<void> {
    let tabError: unknown = null;
    let hasTabError = false;
    try {
      await page.browser.closeTab(page.id, reason);
    } catch (e) {
      tabError = e;
      hasTabError = true;
    }
    try {
      if (page.account !== null) await this.#accounts!.close(page.account);
    } catch (e) {
      // (one whose process ended, its passkeys unkept, is nothing to ask again: refused by its account's Chromes)
      if (page.account !== null && !(e instanceof PasskeysNotKept)) this.#stuck.set(key, page);
      throw e;
    }
    if (this.#stuck.get(key) === page) this.#stuck.delete(key);
    if (hasTabError) throw tabError;
  }

  #tell(key: string) {
    for (const l of this.#listeners) {
      try {
        l(key);
      } catch (e) {
        log.warn("logins", "a listener failed", { error: (e as Error).message });
      }
    }
  }
}
