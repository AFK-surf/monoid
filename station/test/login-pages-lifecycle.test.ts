// Lifecycle, account-Chrome cleanup, and generation isolation for LoginPages:
// #shut always closes page.account even when closeTab throws (including PasskeysNotKept),
// open() drains a stale dead page in #pages instead of overwriting and leaking its Chrome,
// open() drains any previous home before recording a new home (and never spuriously probes the new home),
// close(key, reason, generation) honors generation on #stuck/#closing and forwards reason on cancelled opens,
// and immediate rejection in cancelled opening.shut never triggers an unhandledRejection.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountBrowser, AccountBrowsers } from "../src/browser/account-browsers.ts";
import { PasskeysNotKept } from "../src/browser/browser.ts";
import type { PoolBrowserEnd } from "../src/browser/pool-browser-wire.ts";
import { LoginPages, type PagesBrowser } from "../src/logins/pages.ts";

class StubBrowser implements PagesBrowser {
  tabs = new Set<string>();
  nextId = 1;
  closedTabs: { id: string; reason?: PoolBrowserEnd }[] = [];
  closeTabError: Error | null = null;
  onOpenTab: ((url: string) => Promise<string>) | null = null;

  available() {
    return true;
  }
  async openTab(url: string) {
    if (this.onOpenTab) return await this.onOpenTab(url);
    const id = `T${this.nextId++}`;
    this.tabs.add(id);
    return id;
  }
  hasTab(id: string) {
    return this.tabs.has(id);
  }
  async closeTab(id: string, reason?: PoolBrowserEnd) {
    this.closedTabs.push({ id, ...(reason !== undefined ? { reason } : {}) });
    this.tabs.delete(id);
    if (this.closeTabError) throw this.closeTabError;
  }
  screenOf(id: string) {
    return `browser:${id}`;
  }
}

class StubAccounts {
  opened: { home: string; key: string; browser: StubBrowser; account: AccountBrowser; targetId: string }[] = [];
  closedAccounts: AccountBrowser[] = [];
  closedHomes: string[] = [];
  closeError: ((account: AccountBrowser) => Error | null) | null = null;
  onOpen: ((home: string, key: string) => Promise<{ browser: AccountBrowser; targetId: string }>) | null = null;
  onClose: ((account: AccountBrowser) => Promise<void>) | null = null;
  onClosedHome: ((home: string) => Promise<void>) | null = null;

  async open(home: string, key: string): Promise<{ browser: AccountBrowser; targetId: string }> {
    if (this.onOpen) return await this.onOpen(home, key);
    const stub = new StubBrowser();
    const targetId = await stub.openTab("about:blank");
    const account = { home, browser: stub } as unknown as AccountBrowser;
    this.opened.push({ home, key, browser: stub, account, targetId });
    return { browser: account, targetId };
  }

  async close(account: AccountBrowser): Promise<void> {
    this.closedAccounts.push(account);
    if (this.onClose) return await this.onClose(account);
    const err = this.closeError?.(account) ?? null;
    if (err) throw err;
  }

  async closedHome(home: string): Promise<void> {
    this.closedHomes.push(home);
    if (this.onClosedHome) return await this.onClosedHome(home);
  }
}

function makePages() {
  const stationBrowser = new StubBrowser();
  const accounts = new StubAccounts();
  let triggerWatch = () => {};
  const pages = new LoginPages(
    stationBrowser,
    (changed) => {
      triggerWatch = changed;
      return () => {};
    },
    accounts as unknown as AccountBrowsers,
  );
  return { stationBrowser, accounts, pages, triggerWatch: () => triggerWatch() };
}

test("#shut still closes page.account when closeTab throws a transport error or PasskeysNotKept", async () => {
  for (const err of [new Error("CDP target disconnected"), new PasskeysNotKept("passkeys not saved")]) {
    const { pages, accounts } = makePages();
    await pages.open("profile:alice", "https://login.example.com/a", { generation: "1", home: () => "/homes/alice" });
    const opened = accounts.opened[0]!;
    opened.browser.closeTabError = err;

    await assert.rejects(pages.close("profile:alice", "cancelled", "1"), (thrown: unknown) => thrown === err);
    assert.deepEqual(
      accounts.closedAccounts,
      [opened.account],
      `accounts.close() must still run when closeTab throws ${err.constructor.name}`,
    );
  }
});

test("open() closes a dead tab still sitting in #pages before opening a replacement, instead of leaking its account Chrome", async () => {
  const { pages, accounts } = makePages();
  await pages.open("profile:alice", "https://login.example.com/a", { generation: "1", home: () => "/homes/alice-1" });
  const first = accounts.opened[0]!;

  // Tab disappears before watch() runs, leaving the dead Page entry inside #pages.
  first.browser.tabs.delete(first.targetId);
  assert.equal(pages.screenOf("profile:alice"), null);

  await pages.open("profile:alice", "https://login.example.com/b", { generation: "2", home: () => "/homes/alice-2" });
  assert.deepEqual(
    accounts.closedAccounts,
    [first.account],
    "open() must shut down the dead page's account Chrome before overwriting #pages",
  );
});

test("open() drains previous home before recording a new home and does not probe closedHome for a fresh or cancelled open", async () => {
  // Subcase A: fresh open must not call closedHome(newHome) before accounts.open().
  {
    const { pages, accounts } = makePages();
    await pages.open("profile:fresh", "https://login.example.com/a", { generation: "1", home: () => "/homes/fresh" });
    assert.deepEqual(accounts.closedHomes, [], "brand-new open must not spuriously call closedHome(newHome)");
  }

  // Subcase B: failed open left home-1 in #homes; next open with home-2 must confirm closedHome(home-1), not closedHome(home-2).
  {
    const { pages, accounts } = makePages();
    let failFirst = true;
    accounts.onOpen = async (home, key) => {
      if (failFirst) {
        failFirst = false;
        throw new Error("chrome start failed");
      }
      accounts.onOpen = null;
      return await accounts.open(home, key);
    };
    await assert.rejects(
      pages.open("profile:switch", "https://login.example.com/a", { generation: "1", home: () => "/homes/home-1" }),
      /chrome start failed/,
    );
    accounts.closedHomes.length = 0;

    await pages.open("profile:switch", "https://login.example.com/b", { generation: "2", home: () => "/homes/home-2" });
    assert.deepEqual(
      accounts.closedHomes,
      ["/homes/home-1"],
      "open() switching to home-2 must drain previous home-1 via closedHome(home-1) first",
    );
  }

  // Subcase C: open cancelled while draining an in-flight close must not record home-2 in #homes.
  {
    const { pages, accounts } = makePages();
    const releaseClose = Promise.withResolvers<void>();
    await pages.open("profile:cancel", "https://login.example.com/a", { generation: "1", home: () => "/homes/home-1" });
    accounts.onClose = async () => {
      await releaseClose.promise;
    };
    const closing1 = pages.close("profile:cancel", "cancelled", "1");

    const open2 = pages.open("profile:cancel", "https://login.example.com/b", { generation: "2", home: () => "/homes/home-2" });
    const close2 = pages.close("profile:cancel", "cancelled", "2");
    releaseClose.resolve();

    await closing1;
    await assert.rejects(open2, /ended while its page opened/);
    await close2;

    accounts.closedHomes.length = 0;
    await pages.closed("profile:cancel");
    assert.deepEqual(
      accounts.closedHomes.filter((h) => h === "/homes/home-2"),
      [],
      "cancelled open() that never started accounts.open(home-2) must not record home-2 in #homes",
    );
  }
});

test("close(key, reason, generation) honors generation on #stuck and #closing without interfering with a newer sign-in", async () => {
  const { pages, accounts } = makePages();
  await pages.open("profile:gen", "https://login.example.com/a", { generation: "2", home: () => "/homes/alice" });
  const acct2 = accounts.opened[0]!.account;
  accounts.closeError = () => new Error("chrome still held");
  await assert.rejects(pages.close("profile:gen", "cancelled", "2"), /chrome still held/);
  accounts.closedAccounts.length = 0;

  // Stale close for generation "1" must ignore generation "2"'s stuck page completely.
  await pages.close("profile:gen", "cancelled", "1");
  assert.deepEqual(accounts.closedAccounts, [], "stale generation close must not retry another generation's #stuck page");

  // Start a slow close for generation "2"; stale close("1") must resolve immediately without joining gen "2"'s #closing.
  const releaseClose2 = Promise.withResolvers<void>();
  accounts.closeError = null;
  accounts.onClose = async () => {
    await releaseClose2.promise;
  };
  const close2 = pages.close("profile:gen", "done", "2");
  let staleResolved = false;
  await pages.close("profile:gen", "cancelled", "1").then(() => {
    staleResolved = true;
  });
  assert.equal(staleResolved, true, "stale generation close must not wait on a newer generation's #closing");
  releaseClose2.resolve();
  await close2;
  assert.deepEqual(accounts.closedAccounts, [acct2]);
});

test("close(key, reason) cancelling an in-flight open() forwards reason and handles immediate shut rejection cleanly", async () => {
  // Subcase A: explicit close reason ("done") must be forwarded to closeTab instead of hardcoded "cancelled".
  {
    const { pages, stationBrowser } = makePages();
    const enteredOpen = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<string>();
    stationBrowser.onOpenTab = () => {
      enteredOpen.resolve();
      return releaseOpen.promise;
    };

    const opening = pages.open("machine:m1", "https://login.example.com/a", { generation: "1" });
    await enteredOpen.promise;
    const closing = pages.close("machine:m1", "done", "1");
    stationBrowser.tabs.add("T9");
    releaseOpen.resolve("T9");

    await assert.rejects(opening, /ended while its page opened/);
    await closing;
    assert.deepEqual(stationBrowser.closedTabs, [{ id: "T9", reason: "done" }]);
  }

  // Subcase B: immediate rejection in cancelled opening.shut must propagate to close() without unhandledRejection.
  {
    const { pages, stationBrowser } = makePages();
    const enteredOpen = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<string>();
    stationBrowser.onOpenTab = () => {
      enteredOpen.resolve();
      return releaseOpen.promise;
    };
    stationBrowser.closeTabError = new Error("tab already gone");

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const opening = pages.open("machine:m2", "https://login.example.com/a", { generation: "1" });
      await enteredOpen.promise;
      const closing = pages.close("machine:m2", "done", "1");
      stationBrowser.tabs.add("T10");
      releaseOpen.resolve("T10");

      await assert.rejects(opening, /ended while its page opened/);
      await assert.rejects(closing, /tab already gone/);
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }
});
