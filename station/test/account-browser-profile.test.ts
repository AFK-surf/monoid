// Each local account's sign-ins in a Chrome of its own, on a profile kept in its home (browser/account-browsers.ts,
// logins/pages.ts): the same account always the same profile, never another's; its end awaited (the process gone,
// confirmed) before its home is moved or removed; the state its isolated context kept before moved in once, by version;
// its passkeys kept; its tabs screens of their own (`browser:acct-<n>-…`), a pool's none.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  ACCOUNT_MIGRATED_FILE,
  ACCOUNT_PASSKEYS_FILE,
  ACCOUNT_PROFILE_DIR,
  AccountBrowsers,
  LEGACY_LOGIN_STATE_FILE,
  accountProfile,
  readAccountPasskeys,
} from "../src/browser/account-browsers.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { type ChromeHost, ChromeLeftRunning, type GroupOps, type Running, chromeHost, spawnLeft, spawnedEnder } from "../src/browser/chrome.ts";
import { groupAlive, pidAlive } from "../src/ops/group.ts";
import { LoginPages, type PagesBrowser } from "../src/logins/pages.ts";
import { ScreenHub } from "../src/screens/hub.ts";
import { Accounts, ownsBrowserProfile } from "../src/accounts/index.ts";
import { signInFiles } from "../src/share/index.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { approval, exe, fakeLogin, script, upon } from "./accounts-fakes.ts";
import { WINDOWS } from "../src/platform/index.ts";

const dirs: string[] = [];
const scratch = (name = "acct-profile-") => {
  const d = mkdtempSync(join(tmpdir(), name));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

class FakeCdp implements Cdp {
  sent: { method: string; params: any; sessionId?: string }[] = [];
  answers: Record<string, (params: any) => any> = {};
  #listeners = new Set<(e: CdpEvent) => void>();
  #end!: () => void;
  closed = new Promise<void>((r) => (this.#end = r));
  gone = false;
  async send(method: string, params: object = {}, sessionId?: string) {
    if (this.gone) throw new Error("closed");
    this.sent.push({ method, params, sessionId });
    return this.answers[method]?.(params) ?? {};
  }
  on(listener: (e: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  emit(method: string, params: any, sessionId?: string) {
    for (const l of [...this.#listeners]) l({ method, params, sessionId });
  }
  close() {
    this.gone = true;
    this.#end();
  }
  of(method: string) {
    return this.sent.filter((s) => s.method === method);
  }
}

/// One account's Chrome, as a test has it: target ids counted from 1 in each (two accounts' alike), a new tab page it
/// opened with, its end confirmed unless `stuck`.
type FakeProc = {
  profile: string;
  launched: number;
  ended: number;
  alive: boolean;
  stuck: boolean;
  /// What its connections were asked, all of them.
  sent: { method: string; params: any }[];
  /// A start held until let go (`hold`).
  hold: Promise<void> | null;
  /// Fails `Storage.setCookies` (a move cut short).
  failCookies: boolean;
  cookies: any[];
  onEnd?: () => void;
  /// Told as its start begins.
  entered?: () => void;
  /// The machine cannot say who holds its profile.
  holdersUnknown?: boolean;
  /// Its start fails after its process was spawned, that process not ended (chrome.ts `ChromeLeftRunning`).
  leftRunning?: boolean;
  /// Its passkeys cannot be read (`WebAuthn.getCredentials` fails, its tab not gone).
  failCredentials?: boolean;
  /// With `leftRunning`: its spawn's pid runs again, of unknown standing (chrome.ts `spawnedEnder` "unknown").
  reused?: boolean;
  /// Every `kill` asked of it.
  kills?: Running[];
};

function fakeAccountChromes() {
  const procs: FakeProc[] = [];
  /// What the next Chromes made are to be (a start held, cookies refused), in turn.
  const next: Partial<FakeProc>[] = [];
  const make = ({ profile }: { dir: string; profile: string }): ChromeHost => {
    const proc: FakeProc = { profile, launched: 0, ended: 0, alive: false, stuck: false, sent: [], hold: null, failCookies: false, cookies: [], ...next.shift() };
    procs.push(proc);
    const targets = new Map<string, any>();
    const conns = new Set<FakeCdp>();
    const autoAttach = new Set<FakeCdp>();
    let seq = 0;
    const running = (): Running => ({ pid: null, started: null, port: 9400, ws: `ws://127.0.0.1:9400/devtools/browser/${profile}`, binary: "chrome", headless: true, userAgent: "UA" });
    const newTarget = (url: string) => {
      const targetId = `T${++seq}`;
      const info = { targetId, type: "page", title: "", url, attached: false, browserContextId: "DEFAULT" };
      targets.set(targetId, info);
      return info;
    };
    const host: ChromeHost = {
      async find() {
        return null;
      },
      async launch() {
        proc.entered?.();
        if (proc.hold) await proc.hold;
        proc.launched++;
        proc.alive = true;
        if (proc.leftRunning) {
          // (as launch tells it: what the spawn's end found, through the same helper)
          const end = await spawnedEnder(4242, () => true, { groupOutlivesLeader: true, groupAlive: () => true, pidAlive: () => proc.reused === true, signalGroup: () => {}, sleep: async () => {} })();
          throw spawnLeft("Chrome did not open its DevTools port", end === "ended" ? "running" : end, { ...running(), pid: 4242, started: 1 });
        }
        targets.clear();
        seq = 0;
        newTarget("chrome://newtab/");
        return running();
      },
      async kill(r: Running) {
        (proc.kills ??= []).push(r);
        // (as chromeHost's: a record with no pid is never signalled, so nothing of it ends by this)
        if (!proc.stuck && !(proc.reused && r.pid === null)) {
          if (proc.alive) proc.ended++;
          proc.alive = false;
          proc.onEnd?.();
        }
      },
      async holders() {
        if (proc.holdersUnknown) return null;
        return proc.alive ? [4242] : [];
      },
      async connect() {
        const c = new FakeCdp();
        conns.add(c);
        const record = c.send.bind(c);
        c.send = async (method: string, params: object = {}, sessionId?: string) => {
          proc.sent.push({ method, params });
          return record(method, params, sessionId);
        };
        c.answers["Target.setDiscoverTargets"] = () => {
          for (const info of targets.values()) setImmediate(() => c.emit("Target.targetCreated", { targetInfo: info }));
          return {};
        };
        c.answers["Target.getTargets"] = () => ({ targetInfos: [...targets.values()] });
        c.answers["Target.getBrowserContexts"] = () => ({ browserContextIds: [], defaultBrowserContextId: "DEFAULT" });
        c.answers["Target.attachToTarget"] = (p) => ({ sessionId: `S-${p.targetId}` });
        c.answers["WebAuthn.addVirtualAuthenticator"] = () => ({ authenticatorId: "A" });
        c.answers["WebAuthn.getCredentials"] = () => {
          if (proc.failCredentials) throw new Error("Internal error");
          return { credentials: [] };
        };
        c.answers["Storage.setCookies"] = (p) => {
          if (proc.failCookies) throw new Error("cookies refused");
          proc.cookies.push(...p.cookies);
          return {};
        };
        c.answers["Target.setAutoAttach"] = () => {
          autoAttach.add(c);
          return {};
        };
        c.answers["Target.createTarget"] = (p) => {
          const info = newTarget(p.url);
          for (const other of conns) setImmediate(() => other.emit("Target.targetCreated", { targetInfo: info }));
          for (const other of autoAttach) setImmediate(() => other.emit("Target.attachedToTarget", { sessionId: `P-${info.targetId}`, targetInfo: { ...info, attached: true }, waitingForDebugger: true }));
          return { targetId: info.targetId };
        };
        c.answers["Target.closeTarget"] = (p) => {
          targets.delete(p.targetId);
          for (const other of conns) setImmediate(() => other.emit("Target.targetDestroyed", { targetId: p.targetId }));
          return { success: true };
        };
        c.answers["Target.disposeBrowserContext"] = () => {
          throw new Error("Cannot dispose default browser context.");
        };
        c.answers["Browser.close"] = () => {
          for (const other of conns) queueMicrotask(() => other.close());
          return {};
        };
        return c;
      },
    };
    return host;
  };
  return { procs, make, next };
}

/// The station's browser, as the pages see it: never asked in these tests (an account's sign-in never falls back to it).
function stationBrowser() {
  const asked: string[] = [];
  const browser: PagesBrowser & { openLoginSiblingTab(from: string, url: string, ws: string | null): Promise<string | null> } = {
    available: () => true,
    async openTab(url) {
      asked.push(`open ${url}`);
      return "STATION1";
    },
    hasTab: () => false,
    async closeTab() {},
    async openLoginSiblingTab(from) {
      asked.push(`sibling ${from}`);
      return null;
    },
    tabUrl: () => null,
  };
  return { browser, asked };
}

function setup(o: { most?: number } = {}) {
  const dir = scratch();
  const hub = new ScreenHub();
  const chromes = fakeAccountChromes();
  const accounts = new AccountBrowsers({ dir: join(dir, "browser", "accounts"), screens: hub, chrome: chromes.make, ...(o.most ? { most: o.most } : {}) });
  hub.setAccountBrowsers(accounts);
  const station = stationBrowser();
  hub.setBrowser({ available: () => true, openUserTab: async () => "browser:u_x", openLoginSiblingTab: station.browser.openLoginSiblingTab });
  const pages = new LoginPages(station.browser, (changed) => hub.watch(() => changed()), accounts);
  const home = (name: string) => {
    const h = join(dir, "homes", name);
    mkdirSync(h, { recursive: true });
    return h;
  };
  return { dir, hub, chromes, accounts, pages, station, home };
}

const opts = (home: string, generation: string, extra: Record<string, unknown> = {}) => ({ home: () => home, generation, workspace: null, stateFile: () => join(home, LEGACY_LOGIN_STATE_FILE), ...extra });
const acctScreens = (hub: ScreenHub) => hub.list().map((s) => s.id).filter((id) => id.startsWith("browser:acct-")).sort();

test("an account's sign-in opens in its own Chrome on <home>/.stillfail-browser-profile (0700), in the default context, its start-up tab never a screen; its end awaited", async () => {
  const s = setup();
  const home = s.home("alice");
  const screen = await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  assert.match(screen, /^browser:acct-1-T\d+$/);
  const [proc] = s.chromes.procs;
  assert.equal(proc!.profile, join(home, ACCOUNT_PROFILE_DIR));
  if (!WINDOWS) assert.equal((await import("node:fs")).statSync(proc!.profile).mode & 0o777, 0o700);
  assert.deepEqual(acctScreens(s.hub), [screen], "the new tab page Chrome opened with is no screen");
  assert.equal(proc!.sent.filter((m) => m.method === "Target.createBrowserContext").length, 0, "no isolated context");
  assert.ok(proc!.sent.some((m) => m.method === "Target.closeTarget" && m.params.targetId === "T1"), "its start-up tab closed");
  assert.deepEqual(s.station.asked, [], "the station's own browser is not asked");
  // Its end: the tab saved, the process asked to close and its end confirmed, every caller sharing it.
  const a = s.pages.close("profile:alice");
  const b = s.pages.close("profile:alice");
  assert.equal(a, b);
  await a;
  await s.pages.closed("profile:alice");
  assert.deepEqual([proc!.alive, proc!.ended, s.accounts.list().length], [false, 1, 0]);
  assert.equal(proc!.sent.filter((m) => m.method === "Browser.close").length, 1);
  assert.equal(proc!.sent.filter((m) => m.method === "Target.disposeBrowserContext").length, 0, "the default context is never disposed");
  assert.deepEqual(acctScreens(s.hub), []);
});

test("the same account signs in again on the same profile; two accounts never share one, even through a link; their screens are their own though their target ids are alike", async () => {
  const s = setup();
  const alice = s.home("alice");
  const bob = s.home("bob");
  const a1 = await s.pages.open("profile:alice", "https://login.example.com/a", opts(alice, "1"));
  const b1 = await s.pages.open("profile:bob", "https://login.example.com/b", opts(bob, "1"));
  assert.notEqual(a1, b1);
  assert.equal(a1.replace(/^browser:acct-\d+-/, ""), b1.replace(/^browser:acct-\d+-/, ""), "the same target id in each Chrome");
  assert.deepEqual(acctScreens(s.hub), [a1, b1].sort());
  assert.notEqual(s.hub.get(a1), s.hub.get(b1));
  await s.pages.close("profile:bob");
  assert.deepEqual(acctScreens(s.hub), [a1], "one account's end leaves the other's");
  await s.pages.close("profile:alice");
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(alice, "2"));
  assert.deepEqual(s.chromes.procs.map((p) => p.profile), [join(alice, ACCOUNT_PROFILE_DIR), join(bob, ACCOUNT_PROFILE_DIR), join(alice, ACCOUNT_PROFILE_DIR)]);
  await s.pages.close("profile:alice");
  // A home whose profile is a link to another's is refused, never sharing that one.
  const carol = s.home("carol");
  symlinkSync(join(alice, ACCOUNT_PROFILE_DIR), join(carol, ACCOUNT_PROFILE_DIR));
  await assert.rejects(s.pages.open("profile:carol", "https://login.example.com/c", opts(carol, "1")), /not a directory of its own/);
  // Two names of one home are one account: one Chrome at a time.
  symlinkSync(alice, join(s.dir, "homes", "alias"));
  assert.equal((await accountProfile(join(s.dir, "homes", "alias"))).profile, join(alice, ACCOUNT_PROFILE_DIR));
});

test("a sign-in closed while its page opens: what opened is closed as it comes, and the close waits for its end; a newer sign-in's page is never the older's", async () => {
  const s = setup();
  const home = s.home("alice");
  let let1!: () => void;
  const held = new Promise<void>((r) => (let1 = r));
  // (the first Chrome's start held: the sign-in is cancelled meanwhile)
  let entered1!: () => void;
  const starting1 = new Promise<void>((r) => (entered1 = r));
  s.chromes.next.push({ hold: held, entered: entered1 });
  const opening = s.pages.open("profile:alice", "https://login.example.com/old", opts(home, "1"));
  await starting1;
  const closing = s.pages.close("profile:alice");
  let1();
  await assert.rejects(opening, /ended while its page opened/);
  await closing;
  assert.deepEqual([s.chromes.procs[0]!.alive, s.accounts.list().length, acctScreens(s.hub)], [false, 0, []]);

  // An older sign-in's page coming late never takes the newer's place: the newer one waits for the older's end.
  let let2!: () => void;
  let entered2!: () => void;
  const starting2 = new Promise<void>((r) => (entered2 = r));
  s.chromes.next.push({ hold: new Promise<void>((r) => (let2 = r)), entered: entered2 });
  const old = s.pages.open("profile:alice", "https://login.example.com/old", opts(home, "2"));
  await starting2;
  const newer = s.pages.open("profile:alice", "https://login.example.com/new", opts(home, "3"));
  let2();
  await assert.rejects(old);
  const screen = await newer;
  assert.equal(s.pages.screenOf("profile:alice"), screen);
  const live = s.accounts.list();
  assert.deepEqual(live.map((b) => b.generation), ["3"]);
  assert.equal(s.chromes.procs.filter((p) => p.alive).length, 1, "one Chrome for the home at a time");
  await s.pages.close("profile:alice");
});

test("an end not confirmed is refused and kept: the account's Chrome stays its, and is asked again as it is waited for", async () => {
  const s = setup();
  const home = s.home("alice");
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  const proc = s.chromes.procs[0]!;
  proc.stuck = true;
  await assert.rejects(s.pages.close("profile:alice"), /still held|did not end/);
  await assert.rejects(s.pages.closed("profile:alice"), /still held|did not end/);
  // A new sign-in of the same home waits for it too, refused while it is there.
  await assert.rejects(s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "2")), /still held|did not end/);
  proc.stuck = false;
  await s.pages.closed("profile:alice");
  assert.equal(proc.alive, false);
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "2"));
  await s.pages.close("profile:alice");
});

test("a sibling of a sign-in tab opens in that account's Chrome, never the station's; another workspace's, a pool's or an ended one is refused", async () => {
  const s = setup();
  const home = s.home("alice");
  const screen = await s.pages.open("profile:alice", "https://login.example.com/a", { ...opts(home, "1"), workspace: "ws1" });
  const sibling = await s.hub.openBrowser("https://login.example.com/help", undefined, { screen, workspace: "ws1" });
  assert.match(sibling, /^browser:acct-1-T\d+$/);
  assert.notEqual(sibling, screen);
  assert.ok(s.hub.get(sibling), "the sibling is a screen");
  await assert.rejects(s.hub.openBrowser("https://x.example.com/", undefined, { screen, workspace: "ws2" }), (e: any) => e.status === 404);
  await assert.rejects(s.hub.openBrowser("https://x.example.com/", undefined, { screen: "browser:acct-99-T2", workspace: "ws1" }), (e: any) => e.status === 404);
  // Its address, reload, back and forward go to its own Chrome's tab.
  const source = s.hub.get(sibling)!;
  await source.reload!();
  await s.pages.close("profile:alice");
  await assert.rejects(s.hub.openBrowser("https://x.example.com/", undefined, { screen, workspace: "ws1" }), (e: any) => e.status === 404);
  assert.deepEqual(s.station.asked, [], "never the station's browser");

  // A pool's: no screen at all, no sibling.
  const pool = s.home("pooled");
  await s.pages.open("profile:pooled", "http://127.0.0.1:45555/start", { ...opts(pool, "1"), pool: true });
  assert.deepEqual(acctScreens(s.hub), [], "a pool's sign-in is no member screen");
  const poolBrowser = s.accounts.list()[0]!;
  await assert.rejects(s.hub.openBrowser("https://x.example.com/", undefined, { screen: `browser:acct-${poolBrowser.seq}-T2`, workspace: null }), (e: any) => e.status === 404);
  await s.pages.close("profile:pooled", "cancelled");
  assert.equal(s.accounts.list().length, 0);
});

test("the state kept before is moved in once, by version, retried when cut short; its cookies never written back after; the passkeys kept and put in again", async () => {
  const s = setup();
  const home = s.home("alice");
  const passkey = { credentialId: "Y3JlZA", rpId: "example.com", privateKey: "a2V5", userHandle: "dXNlcg", signCount: 3 };
  writeFileSync(join(home, LEGACY_LOGIN_STATE_FILE), JSON.stringify({ cookies: [{ name: "sid", value: "v", domain: "example.com", path: "/", expires: 4102444800 }], passkeys: [passkey] }));
  const profile = join(home, ACCOUNT_PROFILE_DIR);

  // Cut short: nothing marked, the old file kept, moved again next time.
  mkdirSync(profile, { recursive: true });
  s.chromes.next.push({ failCookies: true });
  const cut = s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  await assert.rejects(cut, /cookies refused/);
  assert.equal(existsSync(join(profile, ACCOUNT_MIGRATED_FILE)), false);
  assert.equal(existsSync(join(home, LEGACY_LOGIN_STATE_FILE)), true);
  assert.equal(s.accounts.list().length, 0, "the Chrome a failed start opened is ended");

  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "2"));
  const moved = s.chromes.procs.at(-1)!;
  assert.deepEqual(moved.cookies.map((c) => c.name), ["sid"], "its cookies set in the default context");
  assert.deepEqual(JSON.parse(readFileSync(join(profile, ACCOUNT_MIGRATED_FILE), "utf8")), { version: 1 });
  assert.equal(existsSync(join(home, LEGACY_LOGIN_STATE_FILE)), false, "the old file is not kept to be read again");
  assert.deepEqual(JSON.parse(readFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "utf8")).passkeys, [passkey]);
  await s.pages.close("profile:alice");
  assert.equal(existsSync(join(home, LEGACY_LOGIN_STATE_FILE)), false, "nothing written back to it as it ends");

  // Next time: nothing moved again (a sign-out since stays signed out), the passkeys put in from what it keeps.
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "3"));
  const again = s.chromes.procs.at(-1)!;
  assert.deepEqual(again.cookies, []);
  const b = s.accounts.list()[0]!;
  assert.deepEqual(await (await b.browser.passkeys()).read("DEFAULT"), [passkey]);
  await s.pages.close("profile:alice");

  // An unreadable passkeys file is never written over.
  writeFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "{not json");
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "4"));
  await s.pages.close("profile:alice");
  assert.equal(readFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "utf8"), "{not json");
});

test("at most so many accounts' Chromes at once; none left once their sign-ins end", async () => {
  const s = setup({ most: 2 });
  for (const n of ["a", "b"]) await s.pages.open(`profile:${n}`, "https://login.example.com/", opts(s.home(n), "1"));
  await assert.rejects(s.pages.open("profile:c", "https://login.example.com/", opts(s.home("c"), "1")), /too many accounts/);
  await s.accounts.closeAll();
  assert.deepEqual([s.accounts.list().length, s.chromes.procs.filter((p) => p.alive).length], [0, 0]);
});

test("a home with no account (a machine login, a borrowed copy) signs in as before, in the station's browser", async () => {
  const s = setup();
  const screen = await s.pages.open("machine:claude", "https://login.example.com/m", { workspace: null });
  assert.equal(screen, "browser:STATION1");
  await s.pages.open("profile:borrowed", "https://login.example.com/m", { home: () => null, generation: "1", workspace: null });
  assert.equal(s.chromes.procs.length, 0);
});

test("an account's browser profile is never among the files a login carries to another station or a pool", () => {
  for (const runtime of ["claude", "codex", "grok", "cursor", "devin", "agy", "kiro", "copilot"] as const) {
    const files = signInFiles({ runtime, access: { kind: "subscription" } } as never);
    assert.ok(!files.some((f) => f.includes(ACCOUNT_PROFILE_DIR) || f.includes(LEGACY_LOGIN_STATE_FILE)), `${runtime}: ${files.join(", ")}`);
  }
});

test("a new account's sign-in: its Chrome ends, confirmed, before its home is moved to the profile's; signed in again, the same profile; one not ended keeps its home", { skip: WINDOWS && "the stand-in login command" }, async () => {
  const dir = scratch("acct-accounts-");
  const fake = join(dir, "fake-login");
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const make = (approved: string) => {
    script(fake, fakeLogin(approved));
  };
  const first = approval(dir);
  make(first.path);
  const accounts = new Accounts({
    data: dir, store, config, machine: null, checkOnStart: false,
    loginCommands: { claude: exe(fake), codex: exe(fake) },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const hub = new ScreenHub();
  const chromes = fakeAccountChromes();
  const browsers = new AccountBrowsers({ dir: join(dir, "browser", "accounts"), screens: hub, chrome: chromes.make });
  const pages = new LoginPages(stationBrowser().browser, (changed) => hub.watch(() => changed()), browsers);
  accounts.logins.attach(pages);
  const viewer = { email: "lin@example.com" } as never;
  const wait = <T>(f: () => T | undefined | false, what: string) => upon((wake) => accounts.logins.changes(wake), f, what);
  accounts.start();
  try {
    const { id } = await accounts.newLogin({ runtime: "codex" }, viewer, "en");
    await wait(() => accounts.logins.get(id)?.state === "needs_approval", "its device code");
    const pendingHome = join(dir, "homes", id);
    await accounts.logins.openPage(id, "en");
    const proc = chromes.procs[0]!;
    assert.equal(proc.profile, join(pendingHome, ACCOUNT_PROFILE_DIR));
    // Its end comes before the move: the home is still where it was as Chrome ends.
    let homeAtEnd: boolean | null = null;
    proc.onEnd = () => (homeAtEnd = existsSync(join(pendingHome, ACCOUNT_PROFILE_DIR)));
    const made = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[0], "the profile made");
    await first.approve();
    const profile = await made;
    assert.equal(homeAtEnd, true, "Chrome ended before its home moved");
    assert.equal(proc.alive, false);
    const target = join(dir, profile.home);
    assert.equal(existsSync(join(target, ACCOUNT_PROFILE_DIR, ACCOUNT_MIGRATED_FILE)), true, "the profile moved with the home");
    assert.equal(existsSync(pendingHome), false);

    // Signed in again: the same profile, in the profile's home.
    const second = approval(dir);
    make(second.path);
    await accounts.startLogin(profile.id, viewer, "en");
    await wait(() => accounts.logins.get(profile.id)?.state === "needs_approval", "its device code again");
    await accounts.logins.openPage(profile.id, "en");
    assert.equal(chromes.procs.at(-1)!.profile, join(target, ACCOUNT_PROFILE_DIR));
    accounts.logins.cancel(profile.id);
    await accounts.logins.pageClosed(profile.id);
    assert.equal(chromes.procs.at(-1)!.alive, false);

    // A new sign-in whose Chrome does not end: dropped, its home stays (never removed under a live Chrome).
    const third = approval(dir);
    make(third.path);
    const stuck = await accounts.newLogin({ runtime: "codex" }, viewer, "en");
    await wait(() => accounts.logins.get(stuck.id)?.state === "needs_approval", "its device code");
    await accounts.logins.openPage(stuck.id, "en");
    chromes.procs.at(-1)!.stuck = true;
    assert.equal(await accounts.dropLogin(stuck.id), true);
    assert.equal(existsSync(join(dir, "homes", stuck.id)), true, "its home kept while its Chrome is there");
    chromes.procs.at(-1)!.stuck = false;
    await accounts.logins.pageClosed(stuck.id);

    // One signed in whose Chrome does not end: no profile made, its home not moved, said why.
    const fourth = approval(dir);
    make(fourth.path);
    const held = await accounts.newLogin({ runtime: "codex" }, viewer, "en");
    await wait(() => accounts.logins.get(held.id)?.state === "needs_approval", "its device code");
    await accounts.logins.openPage(held.id, "en");
    const heldProc = chromes.procs.at(-1)!;
    heldProc.stuck = true;
    const profilesBefore = (config.raw().profiles ?? []).length;
    await fourth.approve();
    const said = await upon((wake) => accounts.onChange(wake), () => accounts.pendingOf(held.id)?.error ?? undefined, "its refusal");
    assert.match(said, /still held|did not end/);
    assert.equal((config.raw().profiles ?? []).length, profilesBefore, "no profile made");
    assert.equal(existsSync(join(dir, "homes", held.id, ACCOUNT_PROFILE_DIR)), true, "its home stays where it was");
    heldProc.stuck = false;
    await accounts.logins.pageClosed(held.id);
  } finally {
    await browsers.closeAll();
    await accounts.close();
    store.close();
  }
});

test("a Chrome that started but opened no page, and whose end is not confirmed, keeps its home: waited for as the login's page ends", async () => {
  const s = setup();
  const home = s.home("alice");
  // (its start fails past the Chrome's start: the state kept before does not parse)
  writeFileSync(join(home, LEGACY_LOGIN_STATE_FILE), "{not json");
  s.chromes.next.push({ stuck: true });
  await assert.rejects(s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1")), /does not parse.*did not end|did not end|still held/);
  assert.equal(existsSync(join(home, LEGACY_LOGIN_STATE_FILE)), true, "the state kept before is kept for a later try");
  assert.equal(existsSync(join(home, ACCOUNT_PROFILE_DIR, ACCOUNT_MIGRATED_FILE)), false, "nothing marked");
  // Whoever moves or removes the home is refused while that Chrome is there, though no page of it opened.
  await assert.rejects(s.pages.closed("profile:alice"), /still held|did not end/);
  s.chromes.procs[0]!.stuck = false;
  await s.pages.closed("profile:alice");
  assert.deepEqual([s.chromes.procs[0]!.alive, s.accounts.list().length], [false, 0]);
});

test("a login's end closes only its own sign-in's page: one of a newer sign-in stays", async () => {
  const s = setup();
  const home = s.home("alice");
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "2"));
  await s.pages.close("profile:alice", "cancelled", "1");
  assert.notEqual(s.pages.screenOf("profile:alice"), null, "the newer one's page stays");
  await s.pages.close("profile:alice", "done", "2");
  assert.equal(s.pages.screenOf("profile:alice"), null);
  assert.equal(s.accounts.list().length, 0);
});

test("an end is confirmed only where it can be: a process not known and a machine that cannot say who holds the profile confirm nothing", async () => {
  const s = setup();
  const home = s.home("alice");
  s.chromes.next.push({ holdersUnknown: true });
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  await assert.rejects(s.pages.close("profile:alice"), /could not be confirmed/);
  s.chromes.procs[0]!.holdersUnknown = false;
  await s.pages.closed("profile:alice");
});

test("the state kept before is never marked moved nor removed while its passkeys cannot join the account's", async () => {
  const s = setup();
  const home = s.home("alice");
  const profile = join(home, ACCOUNT_PROFILE_DIR);
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "{not json");
  writeFileSync(join(home, LEGACY_LOGIN_STATE_FILE), JSON.stringify({ cookies: [], passkeys: [{ credentialId: "Y3JlZA", rpId: "example.com", privateKey: "a2V5", signCount: 3 }] }));
  await assert.rejects(s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1")), /passkeys could not be read/);
  assert.equal(existsSync(join(home, LEGACY_LOGIN_STATE_FILE)), true);
  assert.equal(existsSync(join(profile, ACCOUNT_MIGRATED_FILE)), false);
  await s.pages.closed("profile:alice");
});

test("so many accounts' Chromes at once, however many start together; a station stopping ends the ones starting too", async () => {
  const s = setup({ most: 2 });
  const tried = await Promise.allSettled(["a", "b", "c"].map((n) => s.pages.open(`profile:${n}`, "https://login.example.com/", opts(s.home(n), "1"))));
  assert.deepEqual(tried.map((t) => t.status).sort(), ["fulfilled", "fulfilled", "rejected"]);
  assert.equal(s.accounts.list().length, 2);
  await s.accounts.closeAll();
  const t = setup();
  let go!: () => void;
  t.chromes.next.push({ hold: new Promise<void>((r) => (go = r)) });
  const starting = t.pages.open("profile:a", "https://login.example.com/", opts(t.home("a"), "1"));
  const stopping = t.accounts.closeAll();
  go();
  await starting.catch(() => {});
  await stopping;
  assert.deepEqual([t.accounts.list().length, t.chromes.procs.filter((p) => p.alive).length], [0, 0]);
});

test("every local account with a home of its own has its own profile, a subscription or a service alike; never a machine login nor a borrowed copy", () => {
  for (const p of [
    { id: "a", runtime: "codex", access: { kind: "subscription" }, home: "/data/homes/a" },
    { id: "c", access: { kind: "service", service: "colab" }, home: "/data/homes/c" },
    { id: "o", access: { kind: "opencode-go", login: true }, home: "/data/homes/o" },
    { id: "k", access: { kind: "api-provider", provider: "kimi-code", login: true }, home: "/data/homes/k" },
  ]) assert.equal(ownsBrowserProfile(p), true, p.id);
  assert.equal(ownsBrowserProfile({ id: "m", runtime: "claude", machine: true, access: { kind: "subscription" }, home: "/home/me/.claude" }), false);
  assert.equal(ownsBrowserProfile({ id: "b", access: { kind: "subscription" }, home: "/data/homes/b", share: { borrowed: true } }), false);
  assert.equal(ownsBrowserProfile({ id: "n", access: { kind: "subscription" }, home: "" }), false);
});

test("a Chrome whose start failed with its process left is ended before its home is let go of; one that will not end keeps it", async () => {
  const s = setup();
  const home = s.home("alice");
  s.chromes.next.push({ leftRunning: true, stuck: true });
  await assert.rejects(s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1")), /did not end|still held/);
  assert.equal(s.chromes.procs[0]!.alive, true);
  await assert.rejects(s.pages.closed("profile:alice"), /still held|did not end/, "its home held while it runs");
  s.chromes.procs[0]!.stuck = false;
  await s.pages.closed("profile:alice");
  assert.deepEqual([s.chromes.procs[0]!.alive, s.accounts.list().length], [false, 0]);
});

test("passkeys never written where they were not read; a last keep that failed is no confirmed end, though its process ended", async () => {
  const s = setup();
  const home = s.home("alice");
  const profile = join(home, ACCOUNT_PROFILE_DIR);
  mkdirSync(profile, { recursive: true });
  // A file one row of which is not understood: unreadable, never written over.
  const kept = JSON.stringify({ version: 1, passkeys: [{ credentialId: "T2xk", rpId: "example.com", privateKey: "a2V5", signCount: 1 }, { credentialId: "bad" }] }) + "\n";
  writeFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), kept);
  assert.equal(await readAccountPasskeys(profile), null);
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  await s.pages.close("profile:alice");
  assert.equal(readFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "utf8"), kept, "byte for byte as it was");
  // Read (none there), then its last keep fails: its process ends, its end is refused, and stays so.
  const bob = s.home("bob");
  await s.pages.open("profile:bob", "https://login.example.com/b", opts(bob, "1"));
  mkdirSync(join(bob, ACCOUNT_PROFILE_DIR, ACCOUNT_PASSKEYS_FILE));
  await assert.rejects(s.pages.close("profile:bob"), /passkeys were not kept/);
  const proc = s.chromes.procs.at(-1)!;
  assert.equal(proc.alive, false, "its process ended all the same");
  await assert.rejects(s.pages.closed("profile:bob"), /passkeys were not kept/, "still refused when waited for again");
  // A later sign-in of the home goes on.
  rmSync(join(bob, ACCOUNT_PROFILE_DIR, ACCOUNT_PASSKEYS_FILE), { recursive: true });
  await s.pages.open("profile:bob", "https://login.example.com/b", opts(bob, "2"));
  await s.pages.close("profile:bob");
});

test("the state kept before not wholly understood is never moved, marked nor removed", async () => {
  const s = setup();
  const wrong = [
    JSON.stringify({ cookies: {} }),
    JSON.stringify({ cookies: [], passkeys: [{ credentialId: "Y3JlZA" }] }),
    JSON.stringify([{ name: "a" }]),
    JSON.stringify("x"),
    JSON.stringify({ cookies: [], passkeys: 3 }),
  ];
  for (const [i, text] of wrong.entries()) {
    const home = s.home(`w${i}`);
    writeFileSync(join(home, LEGACY_LOGIN_STATE_FILE), text);
    await assert.rejects(s.pages.open(`profile:w${i}`, "https://login.example.com/a", opts(home, "1")), /kept for a later try/, text);
    assert.equal(readFileSync(join(home, LEGACY_LOGIN_STATE_FILE), "utf8"), text, `kept: ${text}`);
    assert.equal(existsSync(join(home, ACCOUNT_PROFILE_DIR, ACCOUNT_MIGRATED_FILE)), false, `unmarked: ${text}`);
    await s.pages.closed(`profile:w${i}`);
  }
});

test("a station that stops while a sign-in's profile is made starts no Chrome for it", async () => {
  const s = setup();
  // (asked of the account browsers themselves: the stop comes while `accountProfile` is awaited, past the first look)
  const opening = s.accounts.open(s.home("a"), "1", "https://login.example.com/", { workspace: null });
  const stopping = s.accounts.closeAll();
  await assert.rejects(opening, /stopping/);
  await stopping;
  assert.equal(s.chromes.procs.length, 0);
});

test("a last read of its passkeys that failed is no keep: its process ends, its end is refused, the file is as it was", async () => {
  const s = setup();
  const home = s.home("alice");
  const profile = join(home, ACCOUNT_PROFILE_DIR);
  mkdirSync(profile, { recursive: true });
  const kept = JSON.stringify({ version: 1, passkeys: [{ credentialId: "T2xk", rpId: "example.com", privateKey: "a2V5", signCount: 1 }] }) + "\n";
  writeFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), kept);
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  const proc = s.chromes.procs.at(-1)!;
  proc.failCredentials = true;
  await assert.rejects(s.pages.close("profile:alice"), /passkeys were not kept/);
  assert.equal(proc.alive, false, "its process ended all the same");
  await assert.rejects(s.pages.closed("profile:alice"), /passkeys were not kept/);
  assert.equal(readFileSync(join(profile, ACCOUNT_PASSKEYS_FILE), "utf8"), kept, "byte for byte as it was");
});

test("a login's account home is let go of once its end was confirmed, never a newer open's", async () => {
  const s = setup();
  const home = s.home("alice");
  const looked: string[] = [];
  const closedHome = s.accounts.closedHome.bind(s.accounts);
  s.accounts.closedHome = (h: string) => (looked.push(h), closedHome(h));
  await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
  await s.pages.close("profile:alice");
  await s.pages.closed("profile:alice");
  const once = looked.length;
  assert.ok(once >= 1, "its home's Chromes looked for");
  await s.pages.closed("profile:alice");
  assert.equal(looked.length, once, "confirmed once: let go of");
  // An open of it under way keeps the entry its own.
  const opening = s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "2"));
  await opening;
  await s.pages.close("profile:alice");
  await s.pages.closed("profile:alice");
  assert.ok(looked.length > once, "the newer open's home looked for in its turn");
});

/// A stand-in Chrome program: its pid written, then it runs on as `mode` says (never opening its port; or answering
/// DevTools on one it says).
function standInChrome(dir: string, mode: "silent" | "answers" | "leaves"): string {
  const pidFile = join(dir, "pid");
  if (mode === "leaves") {
    // (the program spawned ends at once, leaving what it started running in its group)
    const launcher = join(dir, "chrome");
    writeFileSync(launcher, `#!/bin/sh\nsleep 60 &\necho $! > ${JSON.stringify(pidFile)}\nexit 3\n`, { mode: 0o755 });
    return launcher;
  }
  const program = join(dir, "chrome.mjs");
  const body = mode === "silent"
    ? `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`
    : `import { writeFileSync } from "node:fs";\nimport { createServer } from "node:http";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
      `const profile = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice(16);\n` +
      `const s = createServer((q, r) => { const p = s.address().port; r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:" + p + "/devtools/browser/x", "User-Agent": "Mozilla/5.0 Chrome/1.0" })); });\n` +
      `s.listen(0, "127.0.0.1", () => writeFileSync(profile + "/DevToolsActivePort", s.address().port + "\\n/devtools/browser/x\\n"));\n`;
  writeFileSync(program, body);
  const launcher = join(dir, "chrome");
  writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(program)} "$@"\n`, { mode: 0o755 });
  return launcher;
}

test("a start that fails once its process was spawned ends that process's group, confirmed: its port never opened, its record not written, or what it left behind as it ended", { skip: WINDOWS && "a POSIX stand-in program" }, async () => {
  for (const mode of ["silent", "answers", "leaves"] as const) {
    const dir = scratch();
    const binary = standInChrome(dir, mode);
    // (its record cannot be written: a directory where state.json goes)
    if (mode === "answers") mkdirSync(join(dir, "state.json"));
    const host = chromeHost({ dir, binary, headless: true, startMs: 2_000 });
    const failed = await host.launch().then(() => null, (e: Error) => e);
    assert.ok(failed instanceof Error && !(failed instanceof ChromeLeftRunning), `${mode}: refused, its process ended: ${failed}`);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    assert.ok(pid > 0 && !groupAlive(pid) && !pidAlive(pid), `${mode}: nothing of it runs`);
  }
});

test("a spawn's group is ended once: never looked at or signalled again once found empty, nor where its id is another's", async () => {
  const ops = (o: Partial<GroupOps> & { alive?: boolean[] }) => {
    const seen = { looks: 0, signals: 0 };
    const alive = o.alive ?? [];
    const g: GroupOps = {
      groupOutlivesLeader: o.groupOutlivesLeader ?? true,
      groupAlive: () => (seen.looks++, alive.length > 0 ? alive.shift()! : false),
      pidAlive: o.pidAlive ?? (() => false),
      signalGroup: () => void seen.signals++,
      sleep: async () => {},
    };
    return { g, seen };
  };
  // Its leader ended, its group found empty: the end is that; asked again (an exit 21 tried and failed, then the
  // catch), never looked at nor signalled again.
  const a = ops({ alive: [false] });
  const endA = spawnedEnder(4242, () => true, a.g);
  assert.equal(await endA(), "ended");
  assert.equal(await endA(), "ended");
  assert.deepEqual(a.seen, { looks: 1, signals: 0 });
  // Its leader ended and its pid runs again: of unknown standing, never signalled, its end not confirmed.
  const b = ops({ pidAlive: () => true, alive: [true] });
  const endB = spawnedEnder(4242, () => true, b.g);
  assert.equal(await endB(), "unknown");
  assert.equal(await endB(), "unknown");
  assert.deepEqual(b.seen, { looks: 0, signals: 0 });
  // Where a group does not outlive its leader (Windows): a leader ended is the end.
  const c = ops({ groupOutlivesLeader: false, alive: [true] });
  assert.equal(await spawnedEnder(4242, () => true, c.g)(), "ended");
  assert.deepEqual(c.seen, { looks: 0, signals: 0 });
  // Its leader ended, members of its group left: they are ended, once.
  const d = ops({ alive: [true, true, false] });
  const endD = spawnedEnder(4242, () => true, d.g);
  assert.equal(await endD(), "ended");
  assert.equal(await endD(), "ended");
  assert.equal(d.seen.signals, 1);
  // One that will not end: refused, and not signalled again.
  const e = ops({ alive: Array(100).fill(true) });
  const endE = spawnedEnder(4242, () => false, e.g);
  assert.equal(await endE(), "running");
  assert.equal(await endE(), "running");
  assert.equal(e.seen.signals, 1);
});

test("a start whose spawn's pid runs again (of unknown standing) is never signalled: its home kept until none is said to hold its profile", async () => {
  const s = setup();
  const home = s.home("alice");
  s.chromes.next.push({ leftRunning: true, reused: true });
  await assert.rejects(s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1")), /could not be told ended|could not be confirmed|still held/);
  const proc = s.chromes.procs[0]!;
  // (its profile said held: refused, never signalled)
  await assert.rejects(s.pages.closed("profile:alice"), /still held/);
  proc.holdersUnknown = true;
  await assert.rejects(s.pages.closed("profile:alice"), /could not be confirmed/, "a machine that cannot say confirms nothing");
  proc.holdersUnknown = false;
  proc.alive = false;
  await s.pages.closed("profile:alice");
  assert.equal(s.accounts.list().length, 0);
  assert.ok((proc.kills ?? []).every((r) => r.pid === null), "never asked to end it by its pid");
});

test("closing one account browser at runtime never calls screens.close()", async () => {
  const s = setup();
  let closeCalls = 0;
  let stoppedNotified = 0;
  const origClose = s.hub.close.bind(s.hub);
  s.hub.close = () => {
    closeCalls++;
    origClose();
  };
  const unstop = s.hub.whenStopping(() => stoppedNotified++);
  try {
    const home = s.home("alice");
    const id = await s.pages.open("profile:alice", "https://login.example.com/a", opts(home, "1"));
    assert.ok(s.hub.get(id));
    await s.pages.close("profile:alice");
    assert.equal(s.hub.get(id), undefined);
    assert.equal(closeCalls, 0);
    assert.equal(stoppedNotified, 0);
  } finally {
    unstop();
    await s.accounts.closeAll();
    assert.equal(closeCalls, 0, "AccountBrowsers.closeAll() itself must not call screens.close()");
  }
});
