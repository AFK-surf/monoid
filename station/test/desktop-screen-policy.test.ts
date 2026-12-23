// Tests for the local `desktopScreen` policy (`all` | `home` | `off`, fail-closed) across config parsing,
// screen listings & `/events`, admin routes, direct `answerScreen` (including `peek: true` and TOCTOU guard),
// live termination on config change, and agent `computer` (pixels + accessibility tree) & `screen` tools.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { Events } from "../src/api/events.ts";
import { screenSeen } from "../src/api/seen.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { memoryMesh } from "./memory-mesh.ts";
import { FrameIn, KIND, SCREEN_TYPE, answerScreen } from "../src/mesh/screens.ts";
import { ALPN, Reader, writeLine } from "../src/mesh/serve.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { tr } from "../src/ops/i18n.ts";
import { ScreenHub } from "../src/screens/hub.ts";
import {
  type DesktopScreenPolicy,
  desktopPolicyOfConfig,
  desktopScreenAllowed,
  desktopScreenPolicy,
  isDesktopScreen,
  sessionDesktopAllowed,
} from "../src/screens/policy.ts";
import type { Frame, ScreenInput, ScreenKind, ScreenSource, ScreenView, ViewOptions } from "../src/screens/source.ts";
import { tellScreens } from "../src/services.ts";
import type { InWorkspace } from "../src/store/rows.ts";
import { Computer, type Timers } from "../src/tools/computer.ts";
import { screenTools } from "../src/tools/screen.ts";

class FakeTimers implements Timers {
  now = 0;
  #due: { at: number; f: () => void; live: boolean }[] = [];
  later(ms: number, f: () => void) {
    const t = { at: this.now + ms, f, live: true };
    this.#due.push(t);
    return () => {
      t.live = false;
    };
  }
  advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = this.#due.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.now = next.at;
      next.live = false;
      next.f();
    }
    this.now = end;
  }
}

class FakeView implements ScreenView {
  closed = false;
  inputs: ScreenInput[] = [];
  #queue: Frame[] = [];
  #waiter: ((f: Frame | null) => void) | null = null;
  #ts = 0;

  pushFrame(data = new Uint8Array([0xff, 0xd8, 1, 0xff, 0xd9])) {
    const frame: Frame = {
      config: { codec: "jpeg", width: 640, height: 360 },
      key: true,
      ts: ++this.#ts,
      data,
    };
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      w(frame);
    } else {
      this.#queue.push(frame);
    }
  }

  next(): Promise<Frame | null> {
    if (this.closed) return Promise.resolve(null);
    const f = this.#queue.shift();
    if (f) return Promise.resolve(f);
    return new Promise((resolve) => {
      this.#waiter = resolve;
    });
  }

  keyframe() {}

  async input(event: ScreenInput) {
    this.inputs.push(event);
  }

  close() {
    this.closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.(null);
  }
}

class FakeSource implements ScreenSource {
  readonly id: string;
  readonly kind: ScreenKind;
  readonly peek: boolean;
  opened: ViewOptions[] = [];
  views: FakeView[] = [];
  uiCalls: string[][] = [];
  onOpen: ((options: ViewOptions, view: FakeView) => Promise<void> | void) | null = null;
  ui?: (args: string[]) => Promise<unknown>;
  discard?: () => Promise<void>;
  reload?: () => Promise<void>;
  openUrl?: (url: string) => Promise<void>;
  dropCurtain?: (owner: object, heir?: () => object | null) => void;
  openedBy?: () => string | undefined;
  workspace?: () => string | null | undefined;

  constructor(id: string, kind: ScreenKind, opts: { peek?: boolean; withUi?: boolean } = {}) {
    this.id = id;
    this.kind = kind;
    this.peek = opts.peek === true;
    if (opts.withUi) {
      this.ui = async (args: string[]) => {
        this.uiCalls.push(args);
        if (args[0] === "list-apps") return { ok: true, data: { apps: [{ name: "Finder", presentation: "foreground" }] } };
        return { ok: true, data: { snapshot_id: "snap1", app: "Finder", window: { id: "1", title: "Home" }, tree: { role: "window", name: "Home", ref: "e1" } } };
      };
    }
  }

  title() {
    return this.id;
  }

  size() {
    return { width: 1280, height: 720 };
  }

  async open(options: ViewOptions): Promise<ScreenView> {
    this.opened.push(options);
    const view = new FakeView();
    this.views.push(view);
    if (this.onOpen) await this.onOpen(options, view);
    return view;
  }
}

async function openMeshView(
  hub: ScreenHub,
  viewer: Viewer,
  lang: "en" | "zh",
  screen: Record<string, unknown>,
  path: string,
  canSee: (v: Viewer, s: ScreenSource) => boolean,
  desktopAllowed: (v: Viewer) => boolean,
) {
  const mesh = memoryMesh();
  const station = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const device = await mesh.bind({ secretKey: randomBytes(32), alpns: [ALPN], relayUrls: [] });
  const accepting = station.accept();
  const conn = await device.connect({ id: station.id() }, ALPN);
  const theirs = (await accepting)!;
  const stream = await conn.openBi();
  await writeLine(stream, {
    method: "POST",
    path,
    headers: { "stillfail-lang": lang, "stillfail-build": "0.1.0" },
    screen,
  });
  const incoming = (await theirs.acceptBi())!;
  const heard = new Reader(incoming);
  const head = await heard.line();
  const served = answerScreen(hub, incoming, heard.carry, head, viewer, () => true, undefined, undefined, canSee, desktopAllowed);
  const client = new Reader(stream);
  const answer = await client.line();
  return { stream, served, answer, frames: new FrameIn(stream, client.carry) };
}

async function readEndedState(frames: FrameIn): Promise<string> {
  const seen: unknown[] = [];
  for (;;) {
    const f = await frames.next();
    assert.ok(f, `stream ended before KIND.state with ended (saw ${JSON.stringify(seen)})`);
    if (f.kind === KIND.state) {
      const obj = JSON.parse(f.payload.toString("utf8"));
      seen.push(obj);
      if (typeof obj.ended === "string") return obj.ended;
    }
  }
}

test("desktopScreen policy parsing is backwards-compatible and fail-closed", () => {
  assert.equal(desktopScreenPolicy({}), "all");
  assert.equal(desktopScreenPolicy({ desktopScreen: undefined }), "all");
  assert.equal(desktopScreenPolicy({ desktopScreen: null }), "all");
  assert.equal(desktopScreenPolicy({ desktopScreen: "all" }), "all");
  assert.equal(desktopScreenPolicy({ desktopScreen: "home" }), "home");
  assert.equal(desktopPolicyOfConfig(undefined), "all");

  // Non-object raw values fail closed to "off" (matching Pion).
  for (const nonObj of [undefined, null, [], "foo", 42, true, false]) {
    assert.equal(desktopScreenPolicy(nonObj), "off", `expected non-object ${JSON.stringify(nonObj)} -> "off"`);
  }

  // Fail-closed for "off", booleans, typos, casing, numbers, objects.
  for (const bad of ["off", false, true, "", "ALL", "Home", "none", "disabled", "hoem", 0, 1, {}, []]) {
    assert.equal(desktopScreenPolicy({ desktopScreen: bad }), "off", `expected ${JSON.stringify(bad)} -> "off"`);
  }

  assert.equal(desktopScreenAllowed("all", true), true);
  assert.equal(desktopScreenAllowed("all", false), true);
  assert.equal(desktopScreenAllowed("home", true), true);
  assert.equal(desktopScreenAllowed("home", false), false);
  assert.equal(desktopScreenAllowed("off", true), false);
  assert.equal(desktopScreenAllowed("off", false), false);

  assert.equal(isDesktopScreen({ id: "desktop", kind: "desktop" }), true);
  assert.equal(isDesktopScreen({ id: "desktop", kind: "browser" }), true);
  assert.equal(isDesktopScreen({ id: "main-display", kind: "desktop" }), true);
  assert.equal(isDesktopScreen({ id: "browser:tab1", kind: "browser" }), false);

  const wsMap = new Map<string, string | null>([
    ["sess-null", null],
    ["sess-home", "ws-home"],
    ["sess-joined", "ws-joined"],
    ["sess-empty", ""],
    ["sess-handed", "handed:ws-home"],
  ]);
  const store = { sessionWs: (k: string) => wsMap.get(k) };
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-null", "home"), true);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-home", "home"), true);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-joined", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-empty", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-handed", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-empty", "off"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "sess-empty", "all"), true);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "remote:ws-joined:st1:s1", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "remote:ws-home:st1:s1", "home"), true);
  assert.equal(sessionDesktopAllowed(store, null, "remote:ws-joined:st1:s1", "home"), false);
  // Fail-closed parity with Pion: missing session row with no remote workspace is NOT home.
  assert.equal(sessionDesktopAllowed(store, "ws-home", "unknown-local", "home"), false);
  assert.equal(sessionDesktopAllowed(store, "ws-home", "unknown-local", "all"), true);
});

test("ConfigFile fails closed on corrupt and non-object config.json and notifies listeners on corruption/repair", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-corrupt-"));
  try {
    const file = join(dir, "config.json");
    // Initial non-object JSON values fail closed to "off".
    for (const text of ["[]", "false", '"str"', "null", "42"]) {
      writeFileSync(file, text);
      const cfg = new ConfigFile(dir);
      assert.equal(desktopPolicyOfConfig(cfg), "off", `expected ${text} -> "off"`);
    }

    // Initial corrupt syntax throws from ConfigFile (existing contract).
    writeFileSync(file, "{broken");
    assert.throws(() => new ConfigFile(dir));

    // Runtime corruption on disk transitions to invalid -> notifies listeners -> desktopPolicyOfConfig returns "off".
    writeFileSync(file, JSON.stringify({ desktopScreen: "all" }));
    const cfg = new ConfigFile(dir);
    assert.equal(desktopPolicyOfConfig(cfg), "all");
    const seen: DesktopScreenPolicy[] = [];
    cfg.listen(() => seen.push(desktopPolicyOfConfig(cfg)));

    writeFileSync(file, "{broken json");
    assert.equal(desktopPolicyOfConfig(cfg), "off");
    assert.equal(cfg.isInvalid(), true);
    assert.deepEqual(seen, ["off"]);

    // Subsequent corrupt edit does not re-notify unnecessarily.
    writeFileSync(file, "{still broken");
    assert.equal(desktopPolicyOfConfig(cfg), "off");
    assert.deepEqual(seen, ["off"]);

    // Repairing back to valid JSON (even identical to initial text) notifies listeners and restores policy.
    writeFileSync(file, JSON.stringify({ desktopScreen: "all" }));
    assert.equal(desktopPolicyOfConfig(cfg), "all");
    assert.equal(cfg.isInvalid(), false);
    assert.deepEqual(seen, ["off", "all"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /screens, tellScreens, and POST /screens/desktop/* enforce desktopScreen policy with 403", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-policy-"));
  try {
    const config = new ConfigFile(dir);
    const sessionWsMap = new Map<string, string | null>([
      ["sess-home", null],
      ["sess-joined", "ws-b"],
    ]);
    const fakeStore = {
      sessionWs: (k: string) => sessionWsMap.get(k),
      getSession: (k: string) => (sessionWsMap.has(k) ? { key: k } : null),
    } as any;

    const homeViewer: Viewer = { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: "ws-a", home: true, device: "dev-a" };
    const joinedViewer: Viewer = { sub: "u2", email: "b@example.com", name: "Bob", role: "member", workspace: "ws-b", home: false, device: "dev-b" };

    const desktop = new FakeSource("desktop", "desktop", { peek: true });
    desktop.discard = async () => {};
    desktop.reload = async () => {};
    desktop.openUrl = async () => {};
    const tabHome = Object.assign(new FakeSource("browser:tabHome", "browser"), { openedBy: () => "sess-home" });
    const tabJoined = Object.assign(new FakeSource("browser:tabJoined", "browser"), { openedBy: () => "sess-joined" });
    const hub = new ScreenHub();
    hub.add(desktop);
    hub.add(tabHome);
    hub.add(tabJoined);

    const admin = new Admin({ names: new Map(), read: async () => "{}" } as any, { screens: hub, store: fakeStore, config });
    const req = (viewer: Viewer, method: string, path: string, body = "", lang: "en" | "zh" = "en") =>
      admin.handle({ method, path, query: [], search: "", headers: {}, body: Buffer.from(body), viewer, lang });
    const listIds = async (viewer: Viewer) =>
      JSON.parse(((await req(viewer, "GET", "/screens")).body as Buffer).toString()).screens.map((s: any) => s.id);

    const events = new Events({
      readers: { read: async () => '{"rows":[]}' } as any,
      said: () => [],
      subscribe: () => () => {},
      host: async () => ({}),
      jobLog: () => null,
      logNow: async () => null,
      sessionExists: () => false,
      workspaces: () => [
        { workspace: "ws-a", home: true },
        { workspace: "ws-b", home: false },
      ],
    });
    const offTell = tellScreens(events, hub, fakeStore, () => desktopScreenPolicy(config.raw()));
    let lastPolicy = desktopScreenPolicy(config.raw());
    const offCfg = config.listen((raw) => {
      const next = desktopScreenPolicy(raw);
      if (next === lastPolicy) return;
      lastPolicy = next;
      hub.endDisallowedDesktop(next);
      hub.changed();
    });

    const streamHome = (await events.open(homeViewer, "en", false, [], [])).body as AsyncIterableIterator<Buffer>;
    const streamJoined = (await events.open(joinedViewer, "en", false, [], [])).body as AsyncIterableIterator<Buffer>;
    const nextScreens = async (body: AsyncIterableIterator<Buffer>): Promise<string[]> => {
      for (;;) {
        const text = (await body.next()).value!.toString();
        const m = /event: screens\ndata: (.*)\n/.exec(text);
        if (m) return JSON.parse(m[1]!).screens.map((s: any) => s.id);
      }
    };

    try {
      // Default ("all"): both see desktop and their own browser tabs.
      assert.deepEqual(await listIds(homeViewer), ["desktop", "browser:tabHome"]);
      assert.deepEqual(await listIds(joinedViewer), ["desktop", "browser:tabJoined"]);

      // Tighten to "home": home keeps desktop, joined loses desktop immediately via GET & /events.
      config.update((raw) => { raw.desktopScreen = "home"; });
      assert.deepEqual(await listIds(homeViewer), ["desktop", "browser:tabHome"]);
      assert.deepEqual(await listIds(joinedViewer), ["browser:tabJoined"]);
      assert.deepEqual(await nextScreens(streamHome), ["desktop", "browser:tabHome"]);
      assert.deepEqual(await nextScreens(streamJoined), ["browser:tabJoined"]);

      // POST/GET /screens/desktop/* return 403 with localized message (not 404).
      for (const [method, path, body] of [
        ["POST", "/screens/desktop/views/end", ""],
        ["POST", "/screens/desktop/open-url", '{"url":"https://example.com"}'],
        ["POST", "/screens/desktop/close", ""],
        ["POST", "/screens/desktop/reload", ""],
        ["GET", "/screens/desktop/logs", ""],
        ["GET", "/screens/desktop/chrome/0/0", ""],
        ["POST", "/screens/browser", '{"url":"https://example.com","from":"desktop"}'],
      ] as const) {
        const en = await req(joinedViewer, method, path, body, "en");
        assert.equal(en.status, 403, `${method} ${path} should return 403`);
        assert.equal(JSON.parse((en.body as Buffer).toString()).error, tr("en", "station.screen.desktopDisabled"));

        const zh = await req(joinedViewer, method, path, body, "zh");
        assert.equal(zh.status, 403, `${method} ${path} zh should return 403`);
        assert.equal(JSON.parse((zh.body as Buffer).toString()).error, tr("zh", "station.screen.desktopDisabled"));
      }

      // Tighten to "off": both lose desktop while browser tabs remain visible.
      config.update((raw) => { raw.desktopScreen = "off"; });
      assert.deepEqual(await listIds(homeViewer), ["browser:tabHome"]);
      assert.deepEqual(await listIds(joinedViewer), ["browser:tabJoined"]);
      assert.deepEqual(await nextScreens(streamHome), ["browser:tabHome"]);
      assert.deepEqual(await nextScreens(streamJoined), ["browser:tabJoined"]);

      // Non-desktop host-shared sources (simulator & android) stay visible under "off".
      const sim = new FakeSource("simulator:sim1", "simulator");
      const android = new FakeSource("android:emu1", "simulator");
      hub.add(sim);
      await nextScreens(streamHome);
      await nextScreens(streamJoined);
      hub.add(android);
      await nextScreens(streamHome);
      await nextScreens(streamJoined);
      assert.deepEqual(await listIds(homeViewer), ["browser:tabHome", "simulator:sim1", "android:emu1"]);
      assert.deepEqual(await listIds(joinedViewer), ["browser:tabJoined", "simulator:sim1", "android:emu1"]);

      // Admin without deps.store still enforces desktopScreen on GET /screens and POST /screens/desktop/*.
      const storelessAdmin = new Admin({ names: new Map(), read: async () => "{}" } as any, { screens: hub, config });
      const storelessList = await storelessAdmin.handle({
        method: "GET", path: "/screens", query: [], search: "", headers: {}, body: Buffer.alloc(0), viewer: homeViewer, lang: "en",
      });
      const storelessIds = JSON.parse((storelessList.body as Buffer).toString()).screens.map((s: any) => s.id);
      assert.ok(!storelessIds.includes("desktop"));
      assert.ok(storelessIds.includes("simulator:sim1"));
      assert.ok(storelessIds.includes("android:emu1"));
      const storelessPost = await storelessAdmin.handle({
        method: "POST", path: "/screens/desktop/views/end", query: [], search: "", headers: {}, body: Buffer.alloc(0), viewer: homeViewer, lang: "en",
      });
      assert.equal(storelessPost.status, 403);
      assert.equal(JSON.parse((storelessPost.body as Buffer).toString()).error, tr("en", "station.screen.desktopDisabled"));

      const homeBlocked = await req(homeViewer, "POST", "/screens/desktop/views/end", "", "en");
      assert.equal(homeBlocked.status, 403);
      assert.equal(JSON.parse((homeBlocked.body as Buffer).toString()).error, tr("en", "station.screen.desktopDisabled"));

      // screenSeen direct check with explicit policy.
      assert.equal(screenSeen(fakeStore, homeViewer, desktop, "off"), false);
      assert.equal(screenSeen(fakeStore, homeViewer, desktop, "home"), true);
      assert.equal(screenSeen(fakeStore, joinedViewer, desktop, "home"), false);
      assert.equal(screenSeen(fakeStore, joinedViewer, tabJoined, "off"), true);

      // Relax back to "all": desktop reappears immediately via /events.
      config.update((raw) => { raw.desktopScreen = "all"; });
      assert.deepEqual(await nextScreens(streamHome), ["desktop", "browser:tabHome", "simulator:sim1", "android:emu1"]);
      assert.deepEqual(await nextScreens(streamJoined), ["desktop", "browser:tabJoined", "simulator:sim1", "android:emu1"]);
    } finally {
      offCfg();
      offTell();
      await streamHome.return?.(undefined);
      await streamJoined.return?.(undefined);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("answerScreen blocks desktop (normal & peek) with 403, enforces TOCTOU guard, and terminates active views on policy tightening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-stream-"));
  try {
    const config = new ConfigFile(dir);
    const fakeStore = { sessionWs: () => null, getSession: () => null } as any;
    const homeViewer: Viewer = { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: "ws-a", home: true, device: "dev-a" };
    const joinedViewer: Viewer = { sub: "u2", email: "b@example.com", name: "Bob", role: "member", workspace: "ws-b", home: false, device: "dev-b" };

    const desktop = new FakeSource("desktop", "desktop", { peek: true });
    const hub = new ScreenHub();
    hub.add(desktop);

    let lastPolicy = desktopScreenPolicy(config.raw());
    const offCfg = config.listen((raw) => {
      const next = desktopScreenPolicy(raw);
      if (next === lastPolicy) return;
      lastPolicy = next;
      hub.endDisallowedDesktop(next);
    });

    const canSee = (v: Viewer, s: ScreenSource) => screenSeen(fakeStore, v, s, desktopScreenPolicy(config.raw()));
    const desktopAllowed = (v: Viewer) => desktopScreenAllowed(desktopScreenPolicy(config.raw()), v.home !== false);

    try {
      // 1. Pre-open refusal for both normal and peek streams when "off".
      config.update((raw) => { raw.desktopScreen = "off"; });
      const normalBlocked = await openMeshView(hub, homeViewer, "en", { codecs: ["jpeg"], control: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      assert.equal(normalBlocked.answer.status, 403);
      assert.equal(JSON.parse((await normalBlocked.stream.read())!.toString()).error, tr("en", "station.screen.desktopDisabled"));
      await normalBlocked.served;

      const peekBlocked = await openMeshView(hub, joinedViewer, "zh", { codecs: ["jpeg"], peek: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      assert.equal(peekBlocked.answer.status, 403);
      assert.equal(JSON.parse((await peekBlocked.stream.read())!.toString()).error, tr("zh", "station.screen.desktopDisabled"));
      await peekBlocked.served;
      assert.equal(desktop.opened.length, 0);

      // 2. TOCTOU guard: policy flips to "off" while source.open() awaits.
      config.update((raw) => { raw.desktopScreen = "all"; });
      let openStarted!: () => void;
      let releaseOpen!: () => void;
      const started = new Promise<void>((r) => (openStarted = r));
      const gate = new Promise<void>((r) => (releaseOpen = r));
      desktop.onOpen = async () => {
        openStarted();
        await gate;
      };
      const toctouPromise = openMeshView(hub, homeViewer, "en", { codecs: ["jpeg"], control: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      await started;
      config.update((raw) => { raw.desktopScreen = "off"; });
      releaseOpen();
      const toctou = await toctouPromise;
      assert.equal(toctou.answer.status, 403);
      assert.equal(JSON.parse((await toctou.stream.read())!.toString()).error, tr("en", "station.screen.desktopDisabled"));
      assert.equal(desktop.views[0]!.closed, true);
      await toctou.served;

      // 3. Verify pre-open refusal on "home" for joined viewer while home viewer passes TOCTOU-free.
      desktop.onOpen = null;
      config.update((raw) => { raw.desktopScreen = "home"; });
      const joinedBlockedHome = await openMeshView(hub, joinedViewer, "en", { codecs: ["jpeg"], control: false }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      assert.equal(joinedBlockedHome.answer.status, 403);
      assert.equal(JSON.parse((await joinedBlockedHome.stream.read())!.toString()).error, tr("en", "station.screen.desktopDisabled"));
      await joinedBlockedHome.served;

      const homeAllowedHome = await openMeshView(hub, homeViewer, "en", { codecs: ["jpeg"], control: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      assert.equal(homeAllowedHome.answer.status, 200);
      assert.equal(homeAllowedHome.answer.headers["content-type"], SCREEN_TYPE);
      config.update((raw) => { raw.desktopScreen = "off"; });
      assert.equal(await readEndedState(homeAllowedHome.frames), tr("en", "station.screen.desktopDisabled"));
      await homeAllowedHome.served;
    } finally {
      offCfg();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live termination keeps home view open under 'home' and ends it under 'off'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-home-keep-"));
  try {
    const config = new ConfigFile(dir);
    const fakeStore = { sessionWs: () => null, getSession: () => null } as any;
    const homeViewer: Viewer = { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: "ws-a", home: true, device: "dev-a" };
    const joinedViewer: Viewer = { sub: "u2", email: "b@example.com", name: "Bob", role: "member", workspace: "ws-b", home: false, device: "dev-b" };

    const desktop = new FakeSource("desktop", "desktop", { peek: true });
    const hub = new ScreenHub();
    hub.add(desktop);

    let lastPolicy: DesktopScreenPolicy = desktopScreenPolicy(config.raw());
    const offCfg = config.listen((raw) => {
      const next = desktopScreenPolicy(raw);
      if (next === lastPolicy) return;
      lastPolicy = next;
      hub.endDisallowedDesktop(next);
    });

    const canSee = (v: Viewer, s: ScreenSource) => screenSeen(fakeStore, v, s, desktopScreenPolicy(config.raw()));
    const desktopAllowed = (v: Viewer) => desktopScreenAllowed(desktopScreenPolicy(config.raw()), v.home !== false);

    try {
      const homeView = await openMeshView(hub, homeViewer, "en", { codecs: ["jpeg"], control: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      const joinedView = await openMeshView(hub, joinedViewer, "zh", { codecs: ["jpeg"], control: false }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);
      const joinedPeek = await openMeshView(hub, joinedViewer, "en", { codecs: ["jpeg"], peek: true }, "/admin/api/screens/desktop/view", canSee, desktopAllowed);

      const hv = desktop.views[0]!;
      const jv = desktop.views[1]!;
      const jp = desktop.views[2]!;

      assert.equal(homeView.answer.status, 200);
      assert.equal(joinedView.answer.status, 200);
      assert.equal(joinedPeek.answer.status, 200);

      // Tighten to "home": joined normal & peek views end immediately; home view stays alive!
      config.update((raw) => { raw.desktopScreen = "home"; });
      assert.equal(await readEndedState(joinedView.frames), tr("zh", "station.screen.desktopDisabled"));
      assert.equal(await readEndedState(joinedPeek.frames), tr("en", "station.screen.desktopDisabled"));
      await Promise.all([joinedView.served, joinedPeek.served]);
      assert.equal(jv.closed, true);
      assert.equal(jp.closed, true);
      assert.equal(hv.closed, false);

      // Now tighten to "off": home view ends immediately with desktopDisabled (NOT "gone")!
      config.update((raw) => { raw.desktopScreen = "off"; });
      assert.equal(await readEndedState(homeView.frames), tr("en", "station.screen.desktopDisabled"));
      await homeView.served;
      assert.equal(hv.closed, true);
    } finally {
      offCfg();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("answerScreen TOCTOU after mediaDatagrams, writeLine(200) races, and curtain cleanup on endDisallowedDesktop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-race-"));
  try {
    const config = new ConfigFile(dir);
    const fakeStore = { sessionWs: () => null, getSession: () => null } as any;
    const homeViewer: Viewer = { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: "ws-a", home: true, device: "dev-a" };

    let dropCurtainCalls = 0;
    const desktop = new FakeSource("desktop", "desktop");
    desktop.dropCurtain = () => {
      dropCurtainCalls++;
    };
    const hub = new ScreenHub();
    hub.add(desktop);

    let lastPolicy = desktopPolicyOfConfig(config);
    const offCfg = config.listen(() => {
      const next = desktopPolicyOfConfig(config);
      if (next === lastPolicy) return;
      lastPolicy = next;
      hub.endDisallowedDesktop(next);
    });

    const canSee = (v: Viewer, s: ScreenSource) => screenSeen(fakeStore, v, s, desktopPolicyOfConfig(config));
    const desktopAllowed = (v: Viewer) => desktopScreenAllowed(desktopPolicyOfConfig(config), v.home !== false);

    const makeMockStream = (opts: { onMediaDatagrams?: () => Promise<boolean>; onWriteLine?: () => Promise<void> }) => {
      const written: Buffer[] = [];
      let finished = false;
      let resolveStop!: () => void;
      const stopped = new Promise<void>((r) => (resolveStop = r));
      const stream = {
        mediaDatagrams: async (_token: number) => (opts.onMediaDatagrams ? opts.onMediaDatagrams() : false),
        write: async (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          if (opts.onWriteLine && text.includes('"status":200')) await opts.onWriteLine();
          written.push(Buffer.from(chunk));
        },
        read: async () => null,
        finish: async () => {
          finished = true;
          resolveStop();
        },
        stopped: () => stopped,
      };
      return { stream: stream as any, written, isFinished: () => finished };
    };

    try {
      // 1. TOCTOU during stream.mediaDatagrams -> closes view and returns 403.
      const dg = makeMockStream({
        onMediaDatagrams: async () => {
          config.update((raw) => { raw.desktopScreen = "off"; });
          return true;
        },
      });
      await answerScreen(
        hub,
        dg.stream,
        Buffer.alloc(0),
        { method: "POST", path: "/admin/api/screens/desktop/view", headers: { "stillfail-lang": "en" }, screen: { codecs: ["jpeg"], control: true, datagrams: 1234 } },
        homeViewer,
        () => true,
        undefined,
        undefined,
        canSee,
        desktopAllowed,
      );
      const dgHead = JSON.parse(dg.written[0]!.toString("utf8").trim());
      assert.equal(dgHead.status, 403);
      assert.equal(JSON.parse(dg.written[1]!.toString("utf8")).error, tr("en", "station.screen.desktopDisabled"));
      assert.equal(desktop.views[0]!.closed, true);
      assert.equal(dg.isFinished(), true);

      // 2. endDesktopDisabled() fires during writeLine(200) which succeeds -> no `opening` state leaked, only `ended`, curtain dropped.
      config.update((raw) => { raw.desktopScreen = "all"; });
      dropCurtainCalls = 0;
      const wlOk = makeMockStream({
        onWriteLine: async () => {
          config.update((raw) => { raw.desktopScreen = "off"; });
        },
      });
      await answerScreen(
        hub,
        wlOk.stream,
        Buffer.alloc(0),
        { method: "POST", path: "/admin/api/screens/desktop/view", headers: { "stillfail-lang": "en" }, screen: { codecs: ["jpeg"], control: true } },
        homeViewer,
        () => true,
        undefined,
        undefined,
        canSee,
        desktopAllowed,
      );
      // Verify no `opening` state (title/control) was written and the final frame is `{ ended: desktopDisabled }`.
      const states = wlOk.written.slice(1).map((buf) => JSON.parse(buf.subarray(5).toString("utf8")));
      assert.ok(states.every((s) => !("title" in s) && !("control" in s)), `unexpected opening state in ${JSON.stringify(states)}`);
      assert.deepEqual(states.at(-1), { ended: tr("en", "station.screen.desktopDisabled") });
      assert.equal(dropCurtainCalls, 1);
      assert.equal(hub.people("desktop").views.length, 0);
      assert.equal(desktop.views[1]!.closed, true);
      assert.equal(wlOk.isFinished(), true);

      // 3. endDesktopDisabled() fires during writeLine(200) which throws -> unlist() resolves without hanging and cleans up.
      config.update((raw) => { raw.desktopScreen = "all"; });
      dropCurtainCalls = 0;
      const wlFail = makeMockStream({
        onWriteLine: async () => {
          config.update((raw) => { raw.desktopScreen = "off"; });
          throw new Error("stream write failed");
        },
      });
      await answerScreen(
        hub,
        wlFail.stream,
        Buffer.alloc(0),
        { method: "POST", path: "/admin/api/screens/desktop/view", headers: { "stillfail-lang": "en" }, screen: { codecs: ["jpeg"], control: true } },
        homeViewer,
        () => true,
        undefined,
        undefined,
        canSee,
        desktopAllowed,
      );
      assert.equal(dropCurtainCalls, 1);
      assert.equal(hub.people("desktop").views.length, 0);
      assert.equal(desktop.views[2]!.closed, true);
    } finally {
      offCfg();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent computer (pixels & tree) and screen tools enforce desktopScreen policy including empty ws and live tightening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-agent-"));
  try {
    const config = new ConfigFile(dir);
    const home = "ws-home";
    const sessionWsMap = new Map<string, string | null>([
      ["sess-home", null],
      ["sess-joined", "ws-joined"],
      ["sess-empty", ""],
    ]);
    const store = { sessionWs: (k: string) => sessionWsMap.get(k) };

    const desktop = new FakeSource("desktop", "desktop", { withUi: true });
    const tab = new FakeSource("browser:tab1", "browser");
    const hub = new ScreenHub();
    hub.add(desktop);
    hub.add(tab);

    const desktopAllowed = (session: string) => sessionDesktopAllowed(store, home, session, desktopScreenPolicy(config.raw()));
    const visible = (session: string, source: ScreenSource): boolean => {
      const policy = desktopScreenPolicy(config.raw());
      if (isDesktopScreen(source)) return sessionDesktopAllowed(store, home, session, policy);
      const at = store.sessionWs(session);
      if (at === "") return !source.openedBy?.() && source.workspace?.() === undefined;
      const viewer: InWorkspace =
        at === null || at === undefined || at === home ? { workspace: home, home: true } : { workspace: at, home: false };
      return screenSeen(store as any, viewer, source, policy);
    };

    const timers = new FakeTimers();
    const computer = new Computer({
      hub,
      base: () => null,
      name: (s) => `agent: ${s}`,
      visible,
      desktopAllowed,
      timers,
    });
    const [screenTool] = screenTools(hub, () => null, (s) => `agent: ${s}`, visible, desktopAllowed);

    let lastPolicy = desktopScreenPolicy(config.raw());
    const offCfg = config.listen((raw) => {
      const next = desktopScreenPolicy(raw);
      if (next === lastPolicy) return;
      lastPolicy = next;
      computer.closeDisallowedDesktop((session) => sessionDesktopAllowed(store, home, session, next));
    });

    try {
      // Open active agent desktop views for both home and joined sessions under "all".
      desktop.onOpen = (_o, v) => v.pushFrame();
      await computer.act("sess-home", { action: "screenshot", screen: "desktop" });
      await computer.act("sess-joined", { action: "screenshot", screen: "desktop" });
      assert.deepEqual(computer.open().sort(), ["sess-home desktop", "sess-joined desktop"]);

      // Also populate accessibility tree cache for joined session.
      await computer.act("sess-joined", { action: "tree", screen: "desktop", app: "Finder" });
      assert.equal(desktop.uiCalls.length, 1);
      desktop.uiCalls.length = 0;

      // Tighten to "home": joined agent desktop view is closed immediately; home stays open!
      const joinedView = desktop.views[1]!;
      const homeView = desktop.views[0]!;
      config.update((raw) => { raw.desktopScreen = "home"; });
      assert.deepEqual(computer.open(), ["sess-home desktop"]);
      assert.equal(joinedView.closed, true);
      assert.equal(homeView.closed, false);

      // Joined session blocked on pixel screenshot, action=tree, set, ref, key with app, and screen tool.
      for (const args of [
        { action: "screenshot", screen: "desktop" },
        { action: "tree", screen: "desktop" },
        { action: "tree", screen: "desktop", app: "Finder" },
        { action: "set", screen: "desktop", ref: "e1", text: "hi" },
        { action: "click", screen: "desktop", ref: "e1" },
        { action: "key", screen: "desktop", app: "Finder", key: "Enter" },
      ]) {
        await assert.rejects(() => computer.act("sess-joined", args), { message: tr("en", "station.screen.desktopDisabled") });
      }
      assert.equal(desktop.uiCalls.length, 0);

      // Empty workspace session (`at === ""`) is also blocked under "home" (not bypassed by short-circuit!).
      await assert.rejects(() => computer.act("sess-empty", { action: "screenshot", screen: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      await assert.rejects(() => computer.act("sess-empty", { action: "tree", screen: "desktop", app: "Finder" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      const emptyList = await screenTool!.run("sess-empty", { action: "list" });
      assert.ok(!emptyList.includes('"desktop"'));
      assert.ok(emptyList.includes('"browser:tab1"'));

      // `screen` tool omits desktop from list and refuses id:"desktop" actions for joined session.
      const joinedList = await screenTool!.run("sess-joined", { action: "list" });
      assert.ok(!joinedList.includes('"desktop"'));
      assert.ok(joinedList.includes('"browser:tab1"'));
      await assert.rejects(() => screenTool!.run("sess-joined", { action: "list", id: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      await assert.rejects(() => screenTool!.run("sess-joined", { action: "take_control", id: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });

      // Home session still sees desktop and can operate it under "home".
      const homeList = await screenTool!.run("sess-home", { action: "list" });
      assert.ok(homeList.includes('"desktop"'));
      await computer.act("sess-home", { action: "tree", screen: "desktop", app: "Finder" });
      assert.equal(desktop.uiCalls.length, 1);

      // Tighten to "off": home agent desktop view closes immediately too.
      config.update((raw) => { raw.desktopScreen = "off"; });
      assert.deepEqual(computer.open(), []);
      await assert.rejects(() => computer.act("sess-home", { action: "screenshot", screen: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      await assert.rejects(() => computer.act("sess-home", { action: "tree", screen: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });

      // Browser tab remains usable for both sessions under "off".
      tab.onOpen = (_o, v) => v.pushFrame();
      await computer.act("sess-home", { action: "screenshot", screen: "browser:tab1" });
      await computer.act("sess-joined", { action: "screenshot", screen: "browser:tab1" });

      // TOCTOU inside Computer.#openView: policy flips while hub.openAs awaits.
      config.update((raw) => { raw.desktopScreen = "all"; });
      let openStarted!: () => void;
      let releaseOpen!: () => void;
      const started = new Promise<void>((r) => (openStarted = r));
      const gate = new Promise<void>((r) => (releaseOpen = r));
      desktop.onOpen = async (_o, v) => {
        v.pushFrame();
        openStarted();
        await gate;
      };
      const pending = computer.act("sess-home", { action: "screenshot", screen: "desktop" });
      await started;
      config.update((raw) => { raw.desktopScreen = "off"; });
      releaseOpen();
      await assert.rejects(() => pending, { message: tr("en", "station.screen.desktopDisabled") });
      assert.equal(desktop.views.at(-1)!.closed, true);

      // Mid-call TOCTOU during action: "wait" sleep.
      config.update((raw) => { raw.desktopScreen = "all"; });
      desktop.onOpen = (_o, v) => v.pushFrame();
      const waitCall = computer.act("sess-home", { action: "wait", screen: "desktop", ms: 500 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      config.update((raw) => { raw.desktopScreen = "off"; });
      timers.advance(500);
      await assert.rejects(() => waitCall, { message: tr("en", "station.screen.desktopDisabled") });

      // Mid-call TOCTOU during SETTLE_MS sleep after click action.
      config.update((raw) => { raw.desktopScreen = "all"; });
      await computer.act("sess-home", { action: "screenshot", screen: "desktop" });
      const clickCall = computer.act("sess-home", { action: "click", screen: "desktop", x: 100, y: 100, wait: 300 });
      for (let i = 0; i < 10; i++) await Promise.resolve();
      config.update((raw) => { raw.desktopScreen = "off"; });
      timers.advance(300);
      await assert.rejects(() => clickCall, { message: tr("en", "station.screen.desktopDisabled") });

      // Verify closeDisallowedDesktop clears #pixelObs even when uncertain.
      config.update((raw) => { raw.desktopScreen = "all"; });
      desktop.onOpen = (_o, v) => v.pushFrame();
      await computer.act("sess-joined", { action: "screenshot", screen: "desktop" });
      const uncertainView = desktop.views.at(-1)!;
      const origInput = uncertainView.input.bind(uncertainView);
      let failOnce = true;
      uncertainView.input = async (ev) => {
        if (failOnce && ev.t === "pointer" && ev.kind === "down") {
          failOnce = false;
          throw new Error("boom");
        }
        return origInput(ev);
      };
      await assert.rejects(
        () => computer.act("sess-joined", { action: "click", screen: "desktop", x: 100, y: 100, screenshot: false }),
        /interrupted/,
      );
      config.update((raw) => { raw.desktopScreen = "home"; });
      assert.equal(uncertainView.closed, true);
      config.update((raw) => { raw.desktopScreen = "all"; });
      // If #pixelObs had not been cleared, click would throw "previous input ... was interrupted mid-action".
      await computer.act("sess-joined", { action: "click", screen: "desktop", x: 100, y: 100, screenshot: false });

      // screen tool when src === undefined && id === "desktop".
      const emptyHub = new ScreenHub();
      const [emptyScreenTool] = screenTools(emptyHub, () => null, (s) => `agent: ${s}`, visible, desktopAllowed);
      config.update((raw) => { raw.desktopScreen = "off"; });
      await assert.rejects(() => emptyScreenTool!.run("sess-home", { action: "list", id: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      await assert.rejects(() => emptyScreenTool!.run("sess-home", { action: "take_control", id: "desktop" }), {
        message: tr("en", "station.screen.desktopDisabled"),
      });
      config.update((raw) => { raw.desktopScreen = "all"; });
      await assert.rejects(() => emptyScreenTool!.run("sess-home", { action: "list", id: "desktop" }), /no screen desktop/);

      computer.closeAll();
    } finally {
      offCfg();
      computer.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
