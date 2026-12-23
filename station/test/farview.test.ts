// A chat's Farview (src/browser/farview.ts) without Farview: the switch read from config.json and whose chats it is for,
// what a host writes once it listens, a view's pictures and input over a frame port served here (pictures only as the
// host says one changed), the `browser` tool giving Farview to the chats it is for and Chrome to the others, and a
// chat's tabs (one profile, a page's new tab opened beside it, taken up by the next station process, gone with the
// chat) over a made-up host program that listens and says what it was started with. Farview's own host is not run.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { groupAlive } from "../src/ops/group.ts";
import type { Frame, ScreenSource, Screens } from "../src/screens/source.ts";
import { RESTARTS_MOST } from "../src/screens/strikes.ts";
import type { BrowserVideoEncoder } from "../src/browser/video-encode.ts";
import { FarviewTabs, HostStart, chatDir, farviewConfig, farviewFor, farviewHowTo, hostFileOf } from "../src/browser/farview.ts";
import { DEFAULT_SIZE, FarviewScreen, FrameLink, inputOf, openTabOf, sizeFor } from "../src/browser/farview-screen.ts";
import { decodeAnswer, encodeAsk } from "../src/browser/farview-agent.ts";
import { browserTools, type ToolBrowsers } from "../src/browser/tool.ts";

test("Farview is where config.json says it is, else the release for this system unless it says false; every chat's browser by its engine, else the chats it lists", () => {
  const releases = { "darwin-arm64": { rev: "0123456789abcdef", sha256: "ab".repeat(32) } };
  const env = { STILLFAIL_NATIVE_CACHE: "/cache" };
  // no release for the system and no directory said: Chrome alone; `false`: Chrome alone, a release or not
  assert.equal(farviewConfig({}, "linux-riscv64", releases, env), null);
  assert.equal(farviewConfig({ browser: { engine: "farview" } }, "linux-riscv64", releases, env), null);
  assert.equal(farviewConfig({ browser: { farview: false } }, "darwin-arm64", releases, env), null);
  assert.equal(farviewConfig({ browser: { farview: false, engine: "farview" } }, "darwin-arm64", releases, env), null);
  // none said: the release, in the cache of native parts, Chrome still the chats' browser unless said
  const got = { dir: "/cache/farview/0123456789ab-darwin-arm64", host: "/cache/farview/0123456789ab-darwin-arm64/bin/host.exe", agent: "/cache/farview/0123456789ab-darwin-arm64/bin/agent.exe" };
  const release = { target: "darwin-arm64", rev: "0123456789abcdef", sha256: "ab".repeat(32) };
  assert.deepEqual(farviewConfig({}, "darwin-arm64", releases, env), { ...got, engine: "chrome", sessions: [], release });
  assert.deepEqual(farviewConfig({ browser: { engine: "farview", sessions: ["chat:a"] } }, "darwin-arm64", releases, env), { ...got, engine: "farview", sessions: ["chat:a"], release });
  // a directory said: it, whatever the release
  const all = { dir: "/opt/fv", host: "/opt/fv/bin/host.exe", agent: "/opt/fv/bin/agent.exe", engine: "farview", sessions: [] };
  assert.deepEqual(farviewConfig({ browser: { engine: "farview", farview: "/opt/fv" } }, "darwin-arm64", releases, env), all);
  assert.deepEqual(farviewConfig({ browser: { engine: "farview", farview: "/opt/fv" } }, "linux-riscv64", releases, env), all);
  const some = farviewConfig({ browser: { farview: "/opt/fv", sessions: ["chat:a", 3, ""] } }, "darwin-arm64", releases, env);
  assert.deepEqual(some, { ...all, engine: "chrome", sessions: ["chat:a"] });
  // every chat's; the listed and those that chose it of the rest; a listed chat's own choice of Chrome is kept too
  assert.equal(farviewFor(farviewConfig({ browser: { engine: "farview", farview: "/opt/fv" } }), "chat:x", undefined), true);
  assert.equal(farviewFor(some, "chat:a", undefined), true);
  assert.equal(farviewFor(some, "chat:b", undefined), false);
  assert.equal(farviewFor(some, "chat:b", "farview"), true);
  assert.equal(farviewFor(some, "chat:b", "chrome"), false);
  // a chat the config gives Farview goes back to Chrome by choosing it: one it lists, and every chat's
  assert.equal(farviewFor(some, "chat:a", "chrome"), false);
  assert.equal(farviewFor(farviewConfig({ browser: { engine: "farview", farview: "/opt/fv" } }), "chat:x", "chrome"), false);
  assert.equal(farviewFor(null, "chat:a", "farview"), false);
});

test("a host's file is taken only with its process and three ports", () => {
  assert.deepEqual(hostFileOf({ pid: 12, port: 4000, agent: 4001, frame: 4002 }), { pid: 12, port: 4000, agent: 4001, frame: 4002 });
  assert.equal(hostFileOf({ pid: 12, port: 4000, agent: 4001 }), null);
  assert.equal(hostFileOf({ pid: 0, port: 4000, agent: 4001, frame: 4002 }), null);
  assert.equal(hostFileOf({ pid: 12, port: 70000, agent: 4001, frame: 4002 }), null);
  assert.equal(hostFileOf("x"), null);
});

test("a chat's directory is named by its session, not as it", () => {
  assert.match(chatDir("chat:c-1/2"), /^[0-9a-f]{24}$/);
  assert.notEqual(chatDir("chat:a"), chatDir("chat:b"));
});

test("a view lays the tab out for its viewer's screen, else within its bounds", () => {
  assert.deepEqual(sizeFor({ maxWidth: 4000, maxHeight: 4000, codecs: ["jpeg"] }), DEFAULT_SIZE);
  assert.deepEqual(sizeFor({ maxWidth: 640, maxHeight: 800, codecs: ["jpeg"] }), { width: 1280, height: 800, scale: 0.5 });
  assert.deepEqual(sizeFor({ maxWidth: 4000, maxHeight: 4000, codecs: ["jpeg"], fit: { width: 412, height: 915, scale: 2.6 } }), { width: 412, height: 915, scale: 2.6 });
});

test("a person's pointer reaches the host in the pictures' pixels, the wheel in CSS pixels", () => {
  const size = { width: 400, height: 800, scale: 2 };
  assert.deepEqual(inputOf({ t: "pointer", kind: "down", x: 0.5, y: 0.25, buttons: 1 }, size), { pointer: { type: "down", x: 400, y: 400, button: 0, buttons: 1 } });
  assert.deepEqual(inputOf({ t: "wheel", x: 0, y: 1, dx: 0, dy: 120 }, size), { wheel: { x: 0, y: 800, dx: 0, dy: 120 } });
  assert.deepEqual(inputOf({ t: "key", kind: "down", key: "Enter", code: "Enter", mods: 8 }, size), { key: { type: "down", key: "Enter", code: "Enter", mods: 8 } });
  assert.deepEqual(inputOf({ t: "text", text: "你好" }, size), { text: "你好" });
  assert.equal(inputOf({ t: "pose", name: "open" }, size), null);
});

/// A frame port: every line a connection sends is heard; a picture asked for is answered with `picture`.
async function framePort(picture: Buffer) {
  const heard: any[] = [];
  const sockets: Socket[] = [];
  const waiters: { ok: (m: any) => boolean; resolve: () => void }[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        heard.push(m);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.ok(m)) waiters.splice(i, 1)[0]!.resolve();
        }
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 3, width: 640, height: 450, format: "jpeg", bytes: picture.length } })}\n`);
          // the bytes in two pieces, the line after them in the same write as the second
          s.write(picture.subarray(0, 2));
          s.write(Buffer.concat([picture.subarray(2), Buffer.from(`${JSON.stringify({ page: { url: "https://a.test/", title: "A" } })}\n`)]));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const said = (m: object) => {
    for (const s of sockets) s.write(`${JSON.stringify(m)}\n`);
  };
  const onceHeard = (ok: (m: any) => boolean) =>
    heard.some(ok) ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ ok, resolve }));
  const close = () => {
    for (const s of sockets) s.destroy();
    server.close();
  };
  return { port, heard, said, onceHeard, close, sockets };
}

/// Until `f` holds, turning the loop (what the sockets carry comes in its own time).
async function until(f: () => boolean) {
  for (let i = 0; i < 2000 && !f(); i++) await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(f(), "it did not come");
}

test("a picture's bytes are read whole after the line that says them, and the lines after them heard", async () => {
  const picture = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const port = await framePort(picture);
  const link = new FrameLink(port.port);
  const heard: any[] = [];
  link.heard = (m) => heard.push(m);
  const got = await link.picture();
  assert.deepEqual(got?.data, picture);
  assert.equal(got?.header.seq, 3);
  await until(() => heard.length > 0);
  assert.deepEqual(heard[0], { page: { url: "https://a.test/", title: "A" } });
  link.close();
  assert.equal(await link.picture(), null);
  port.close();
});

test("a view sends its size, a picture first and then only once the host says the tab changed; its input goes to the host", async () => {
  const picture = Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]);
  const port = await framePort(picture);
  const screen = new FarviewScreen({ session: "chat:c-1", port: port.port });
  assert.match(screen.id, /^browser:fv_[0-9a-f]{24}$/);
  // (an app that draws Farview itself reads it by a stream of its own: the list says it can)
  assert.equal(screen.farview, true);
  assert.equal(screen.openedBy(), "chat:c-1");
  const view = await screen.open({ maxWidth: 4000, maxHeight: 4000, codecs: ["jpeg"], fit: { width: 400, height: 800, scale: 2 } });
  try {
    assert.equal(screen.viewing(), 1);
    const first = await view.next();
    assert.deepEqual(first?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.deepEqual(first?.data, picture);
    assert.deepEqual(port.heard[0], { size: { width: 400, height: 800, scale: 2 } });
    await until(() => screen.page().url === "https://a.test/");
    assert.equal(screen.title(), "A");
    assert.equal(screen.site(), "a.test");
    // nothing changed: no picture is asked for until the host says one
    let second: unknown = undefined;
    const asking = view.next().then((f) => (second = f));
    await until(() => port.heard.length >= 2);
    assert.equal(port.heard.filter((m) => m.frame).length, 1);
    assert.equal(second, undefined);
    port.said({ changed: 4 });
    await asking;
    assert.equal(port.heard.filter((m) => m.frame).length, 2);
    assert.equal((second as any).config, undefined);
    await view.input({ t: "pointer", kind: "down", x: 0.5, y: 0.5, buttons: 1 });
    await until(() => port.heard.some((m) => m.pointer?.type === "down"));
    assert.deepEqual(
      port.heard.filter((m) => m.pointer),
      [
        { pointer: { type: "move", x: 400, y: 800, button: 0, buttons: 0 } },
        { pointer: { type: "down", x: 400, y: 800, button: 0, buttons: 1 } },
      ],
    );
    // the host tells the tab's viewport (no scale): the view's pictures, and so its pointer, keep its own 2x
    port.said({ size: { width: 400, height: 800 } });
    await until(() => port.heard.length > 0);
    await new Promise((r) => setImmediate(r));
    await view.input({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0 });
    await until(() => port.heard.some((m) => m.pointer?.type === "up"));
    assert.deepEqual(port.heard.find((m) => m.pointer?.type === "up"), { pointer: { type: "up", x: 400, y: 800, button: 0, buttons: 0 } });
    view.close();
    assert.equal(await view.next(), null);
    assert.equal(screen.viewing(), 0);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("a person's paste goes to the tab as typed, and what they copy there reaches their clipboard", async () => {
  const port = await framePort(Buffer.from([0xff, 0xd8, 9, 0xff, 0xd9]));
  const screen = new FarviewScreen({ session: "chat:c-1", port: port.port });
  try {
    assert.deepEqual(screen.clipboard(), ["text"]);
    const view = await screen.open({ maxWidth: 4000, maxHeight: 4000, codecs: ["jpeg"] });
    // (heard once the server took it: the size the view sends first, then the paste, on one connection in order)
    const pasted = new Promise<void>((resolve) => {
      const look = () => (port.heard.some((m) => m.text === "pasted") ? resolve() : setImmediate(look));
      look();
    });
    await view.setClipboard!({ type: "text", text: "pasted" }, true);
    await pasted;
    const copied = new Promise<unknown>((resolve) => view.watchClipboard!((clip) => resolve(clip)));
    await until(() => port.sockets.length > 0);
    await view.input({ t: "key", kind: "down", key: "c", code: "KeyC", mods: 4 });
    port.said({ copied: "copied words" });
    assert.deepEqual(await copied, { type: "text", text: "copied words" });
    view.close();
  } finally {
    screen.close();
    port.close();
  }
});

test("the browser tool gives Farview to the chats it is for and Chrome to the others, its tabs opened, listed and closed", async () => {
  const chromeStopped: string[] = [];
  const chrome: ToolBrowsers = {
    endpoint: async () => ({ running: true, http: "http://127.0.0.1:9222", ws: "ws://127.0.0.1:9222/devtools/browser/x" }),
    tabs: () => [],
    status: () => ({ running: false }),
    stop: async (s: string) => void chromeStopped.push(s),
  };
  const config = { dir: "/opt/fv", host: "/opt/fv/bin/host.exe", agent: "/opt/fv/bin/agent.exe", engine: "chrome" as const, sessions: ["chat:c-1"] };
  const chosen = new Map<string, string>();
  const started: string[] = [];
  const stopped: string[] = [];
  const tabs = [{ id: "fv_x", title: "A", url: "https://a.test/", attached: false, session: "chat:c-1", agent: 41234 }];
  const farview = {
    active: () => config,
    activeFor: (s: string) => (chosen.get(s) ?? (config.sessions.includes(s) ? "farview" : "chrome")) === "farview",
    choose: async (s: string, e: string) => void chosen.set(s, e),
    endpoint: async (s: string) => (started.push(s), { running: true }),
    agentPort: (_s: string, id?: string) => (id === undefined || id === "" || id === "fv_x" ? 41234 : id === "fv_x_1" ? 41240 : null),
    tabs: () => tabs,
    open: async (s: string, url: string) => {
      const t = { id: "fv_x_1", title: "", url, attached: false, session: s, agent: 41240 };
      tabs.push(t);
      return t;
    },
    closeTab: async (_s: string, id: string) => void tabs.splice(tabs.findIndex((t) => t.id === id), 1),
    status: () => ({ running: true, viewing: 0, tabs: tabs.length }),
    stop: async (s: string) => void stopped.push(s),
  } as unknown as FarviewTabs;
  const [tool] = browserTools(chrome, () => null, farview);
  // a chat the config lists: Farview, each tab with its agent port
  const told = String(await tool!.run("chat:c-1", {}));
  assert.equal(told, farviewHowTo(config, tabs));
  assert.match(told, /\/opt\/fv\/bin\/agent\.exe 127\.0\.0\.1 41234/);
  assert.match(told, /- fv_x "A" https:\/\/a\.test\/ — agent port 41234/);
  assert.deepEqual(started, ["chat:c-1"]);
  const opened = String(await tool!.run("chat:c-1", { action: "open", url: "https://b.test/" }));
  assert.match(opened, /Opened fv_x_1 on https:\/\/b\.test\/.*127\.0\.0\.1 41240/);
  const listed = String(await tool!.run("chat:c-1", { action: "tabs" }));
  assert.match(listed, /fv_x "A" https:\/\/a\.test\/ \(agent port 41234\)/);
  assert.match(listed, /fv_x_1 https:\/\/b\.test\/ \(agent port 41240\)/);
  assert.match(String(await tool!.run("chat:c-1", { action: "status", tab: "fv_x_1" })), /2 tab\(s\), agent port 41240/);
  await tool!.run("chat:c-1", { action: "close", tab: "fv_x_1" });
  assert.equal(tabs.length, 1);
  await tool!.run("chat:c-1", { action: "stop" });
  assert.deepEqual(stopped, ["chat:c-1"]);
  // another chat: Chrome, till its agent chooses Farview (and back)
  assert.match(String(await tool!.run("chat:c-2", {})), /DevTools for this chat: http:\/\/127\.0\.0\.1:9222/);
  await assert.rejects(tool!.run("chat:c-2", { action: "open", url: "https://b.test/" }), /Farview's/);
  assert.match(String(await tool!.run("chat:c-2", { engine: "farview" })), /This chat's browser runs: Farview/);
  assert.equal(chosen.get("chat:c-2"), "farview");
  // (its Chrome closed as it chose Farview, as choosing Chrome ends its Farview)
  assert.deepEqual(chromeStopped, ["chat:c-2"]);
  assert.match(String(await tool!.run("chat:c-2", { engine: "chrome" })), /DevTools for this chat/);
});

/// A made-up Farview host: listens on 127.0.0.1 (its client, agent and frame ports), writes host.json and what it was
/// started with (said.json) where FV_STATE_DIR says, keeps its page there as Farview's does, and on a page of
/// opener.test says to the first frame connection that opens that the page asked for a new tab (once, as a page asks).
/// Its agent port answers a script's value (a page's PublicKeyCredential there, but on a page of old.test: a host from
/// before its authenticator, which a passkeys ask ends), the cookies (none) and the profile's passkeys, each ask written
/// down (asked.txt).
const FAKE_HOST = `#!/usr/bin/env node
const net = require("node:net");
const fs = require("node:fs");
const dir = process.env.FV_STATE_DIR;
const url = process.argv[process.argv.length - 1];
fs.writeFileSync(dir + "/url", url);
const listen = (on) => new Promise((r) => { const s = net.createServer(on); s.listen(0, "127.0.0.1", () => r(s.address().port)); });
(async () => {
  const port = await listen(() => {});
  const old = url.startsWith("https://old.test/");
  const kept = [];
  const of = (rp, d) => d === "" || rp === d || rp.endsWith("." + d);
  const agent = await listen((s) => {
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const body = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + body.length);
        let i = 0;
        const int = () => { let shift = 0, u = 0; for (;;) { const c = body[i++]; u |= (c & 0x7f) << shift; shift += 7; if (c < 0x80) break; } u >>>= 0; return (u >>> 1) ^ -(u & 1); };
        const str = () => { const k = int(); const v = body.subarray(i, i + k).toString("utf8"); i += k; return v; };
        const kind = int();
        const value = (v) => { const b = Buffer.from(v, "utf8"); const out = [66]; let n = b.length * 2; while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); const msg = Buffer.concat([Buffer.from(out), b]); const head = Buffer.alloc(4); head.writeUInt32BE(msg.length); s.write(Buffer.concat([head, msg])); };
        if (kind === 32) { str(); fs.appendFileSync(dir + "/asked.txt", "eval\\n"); value(old ? "false" : "true"); continue; }
        const verb = str(), arg = str();
        fs.appendFileSync(dir + "/asked.txt", (kind === 42 ? "passkeys " : "cookies ") + verb + "\\n");
        if (kind === 42 && old) process.exit(3);
        if (kind === 35) { value(verb === "get" ? "[]" : "ok"); continue; }
        if (verb === "get") value(JSON.stringify(kept.filter((p) => of(p.rpId, arg))));
        else if (verb === "set") { for (const p of JSON.parse(arg)) { const k = kept.findIndex((q) => q.credentialId === p.credentialId); if (k >= 0) kept[k] = p; else kept.push(p); } value("ok"); }
        else { const left = kept.filter((p) => !of(p.rpId, arg)); kept.length = 0; kept.push(...left); value("ok"); }
      }
    });
  });
  let asked = false;
  const frame = await listen((s) => {
    s.on("error", () => {});
    if (url.startsWith("https://opener.test/") && !asked) asked = true, s.write(JSON.stringify({ openTab: "https://opened.test/" }) + "\\n");
    // (a page that opens a window it holds, an OAuth popup's: its id, this tab's and this page's origin)
    if (url.startsWith("https://popup.test/") && !asked) asked = true, s.write(JSON.stringify({ openTab: "https://oauth.test/", window: "w_popup", opener: process.env.FV_TAB_ID, origin: "https://popup.test" }) + "\\n");
    // (a page that closes its tab once it is done, told every connection)
    if (url.startsWith("https://oauth.test/") || url.startsWith("https://closer.test/")) s.write(JSON.stringify({ closeTab: true }) + "\\n");
  });
  fs.writeFileSync(dir + "/ids.json", JSON.stringify({ tab: process.env.FV_TAB_ID, opener: process.env.FV_OPENER_ID, origin: process.env.FV_OPENER_ORIGIN }));
  fs.writeFileSync(dir + "/said.json", JSON.stringify({ url, profile: process.env.FV_PROFILE_DIR, newTabs: process.env.FV_NEW_TABS }));
  fs.writeFileSync(dir + "/host.json", JSON.stringify({ pid: process.pid, port, agent, frame }));
})();
process.on("SIGTERM", () => process.exit(0));
`;

async function fakeFarview() {
  const root = await mkdtemp(join(tmpdir(), "fv-tabs-"));
  await mkdir(join(root, "release", "bin"), { recursive: true });
  await writeFile(join(root, "release", "bin", "host.exe"), FAKE_HOST);
  await chmod(join(root, "release", "bin", "host.exe"), 0o755);
  let raw: any = { browser: { farview: join(root, "release"), sessions: ["chat:listed"] } };
  const shown: ScreenSource[] = [];
  const waits: { ok: () => boolean; done: () => void }[] = [];
  const look = () => {
    for (const w of waits.filter((w) => w.ok())) waits.splice(waits.indexOf(w), 1), w.done();
  };
  const screens = {
    add: (s: ScreenSource) => {
      shown.push(s);
      look();
      return () => {
        shown.splice(shown.indexOf(s), 1);
        look();
      };
    },
  } as unknown as Screens;
  const when = (ok: () => boolean) => (ok() ? Promise.resolve() : new Promise<void>((done) => void waits.push({ ok, done })));
  /// Once `n` screens are shown (a tab a page asked for is started by its host's word, in its own time), or no screen
  /// `id` is (a tab its page closed is closed in its own time).
  const shownAt = (n: number) => when(() => shown.length >= n);
  const unshown = (id: string) => when(() => shown.every((s) => s.id !== id));
  const make = () => new FarviewTabs({ dir: join(root, "data"), config: () => farviewConfig(raw), screens });
  return { root, shown, shownAt, unshown, make, set: (r: any) => (raw = r) };
}

const said = async (dir: string) => JSON.parse(await readFile(join(dir, "said.json"), "utf8"));
const ids = async (dir: string) => JSON.parse(await readFile(join(dir, "ids.json"), "utf8"));
const gone = async (path: string) => stat(path).then(() => false, () => true);

test("a chat's Farview is for it as the config lists it or its agent chose it, the choice kept for the next station process", { skip: process.platform === "win32" && "a made-up host is a script with a #! line" }, async () => {
  const fv = await fakeFarview();
  try {
    const tabs = fv.make();
    assert.equal(tabs.activeFor("chat:listed"), true);
    assert.equal(tabs.activeFor("chat:other"), false);
    await tabs.choose("chat:other", "farview");
    assert.equal(tabs.activeFor("chat:other"), true);
    // (the next station process reads what was chosen as it starts)
    const next = fv.make();
    assert.equal(next.activeFor("chat:other"), false);
    await next.resume();
    assert.equal(next.activeFor("chat:other"), true);
    await next.choose("chat:other", "chrome");
    assert.equal(next.activeFor("chat:other"), false);
    // every chat's where the config says so
    fv.set({ browser: { farview: join(fv.root, "release"), engine: "farview" } });
    assert.equal(next.activeFor("chat:third"), true);
    fv.set({ browser: { farview: false } });
    assert.equal(next.activeFor("chat:listed"), false);
    await assert.rejects(next.choose("chat:listed", "farview"), /not on this station/);
  } finally {
    await rm(fv.root, { recursive: true, force: true });
  }
});

test("a chat the config lists goes back to Chrome by choosing it, its Farview ended", { skip: process.platform === "win32" && "a made-up host is a script with a #! line" }, async () => {
  const fv = await fakeFarview();
  const session = "chat:listed";
  const tabs = fv.make();
  try {
    await tabs.endpoint(session);
    const chat = join(fv.root, "data", chatDir(session));
    const pid = JSON.parse(await readFile(join(chat, "tabs", "0", "host.json"), "utf8")).pid;
    assert.equal(groupAlive(pid), true);
    await tabs.choose(session, "chrome");
    assert.equal(tabs.activeFor(session), false);
    assert.equal(groupAlive(pid), false);
    assert.deepEqual(tabs.tabs(session), []);
    // (and Farview again by choosing it)
    await tabs.choose(session, "farview");
    assert.equal(tabs.activeFor(session), true);
  } finally {
    await tabs.closeOf(session).catch(() => {});
    await rm(fv.root, { recursive: true, force: true });
  }
});

test("a chat's tabs: one profile, each a host and a screen of its own, a page's new tab opened beside it, taken up by the next station process, gone with the chat", { skip: process.platform === "win32" && "a made-up host is a script with a #! line" }, async () => {
  const fv = await fakeFarview();
  const session = "chat:listed";
  const chat = join(fv.root, "data", chatDir(session));
  let tabs = fv.make();
  try {
    // a chat's directory as a station from before kept it: its profile and page moved where they go now
    await mkdir(chat, { recursive: true });
    await writeFile(join(chat, "cookies.txt"), "# cookies\n");
    await writeFile(join(chat, "url"), "https://kept.test/");
    await tabs.endpoint(session);
    const first = await said(join(chat, "tabs", "0"));
    assert.deepEqual(first, { url: "https://kept.test/", profile: join(chat, "profile"), newTabs: "1" });
    assert.equal(await readFile(join(chat, "profile", "cookies.txt"), "utf8"), "# cookies\n");
    assert.equal(await gone(join(chat, "cookies.txt")), true);
    const id = `fv_${chatDir(session)}`;
    assert.deepEqual(tabs.tabs(session).map((t) => t.id), [id]);
    assert.deepEqual(fv.shown.map((s) => s.id), [`browser:${id}`]);
    // the agent's new tab: the same profile, a screen of its own
    const b = await tabs.open(session, "https://b.test/");
    assert.equal(b.id, `${id}_1`);
    assert.deepEqual(await said(join(chat, "tabs", "1")), { url: "https://b.test/", profile: join(chat, "profile"), newTabs: "1" });
    assert.notEqual(b.agent, tabs.agentPort(session));
    assert.equal(tabs.agentPort(session, b.id), b.agent);
    assert.equal(tabs.clientPort(`browser:${b.id}`) !== null, true);
    // a page that asks for a new tab: opened beside it, once (said to every frame connection, heard on the watch's)
    await tabs.open(session, "https://opener.test/");
    await fv.shownAt(4);
    assert.equal(tabs.tabs(session).length, 4);
    const urls = await Promise.all(tabs.tabs(session).map((t) => said(join(chat, "tabs", t.id.split("_")[2] ?? "0")).then((x) => x.url)));
    assert.deepEqual(urls, ["https://kept.test/", "https://b.test/", "https://opener.test/", "https://opened.test/"]);
    assert.equal(fv.shown.length, 4);
    assert.equal(tabs.status(session).tabs, 4);
    // a tab closed: its host ends and its directory goes; the first one stays
    const pid = JSON.parse(await readFile(join(chat, "tabs", "1", "host.json"), "utf8")).pid;
    await tabs.closeTab(session, b.id);
    assert.equal(groupAlive(pid), false);
    assert.equal(await gone(join(chat, "tabs", "1")), true);
    await assert.rejects(tabs.closeTab(session, id), /first tab stays/);
    // the station process ends, the hosts go on; the next one takes every tab up, each a screen again
    const before = tabs.tabs(session).map((t) => [t.id, t.agent]);
    tabs.close();
    assert.equal(fv.shown.length, 0);
    tabs = fv.make();
    await tabs.resume();
    assert.deepEqual(tabs.tabs(session).map((t) => [t.id, t.agent]), before);
    assert.equal(fv.shown.length, 3);
    // the chat archived: every host ends, its directory goes
    const pids = await Promise.all(["0", "2", "3"].map(async (n) => JSON.parse(await readFile(join(chat, "tabs", n, "host.json"), "utf8")).pid));
    await tabs.closeOf(session);
    assert.deepEqual(pids.map((p) => groupAlive(p)), [false, false, false]);
    assert.equal(await gone(chat), true);
    assert.equal(fv.shown.length, 0);
  } finally {
    await tabs.closeOf(session).catch(() => {});
    await rm(fv.root, { recursive: true, force: true });
  }
});

test("a sign-in's passkeys go into a chat's Farview profile and come out with its cookies; a host with no authenticator is asked none", { skip: process.platform === "win32" && "a made-up host is a script with a #! line" }, async () => {
  const fv = await fakeFarview();
  const tabs = fv.make();
  const keys = [
    { credentialId: "Y3JlZC1h", rpId: "github.com", privateKey: "cGs=", userHandle: "dQ==", signCount: 3 },
    { credentialId: "Y3JlZC1i", rpId: "login.example.com", privateKey: "cGs=", signCount: 0 },
  ];
  const ids = (l: { credentialId: string }[]) => l.map((p) => p.credentialId).join(",");
  try {
    for (const [session, old] of [["chat:listed", false], ["chat:old", true]] as const) {
      const tab0 = join(fv.root, "data", chatDir(session), "tabs", "0");
      if (old) {
        await tabs.choose(session, "farview");
        await mkdir(tab0, { recursive: true });
        await writeFile(join(tab0, "url"), "https://old.test/");
      }
      const before = await tabs.passkeys(session);
      await tabs.putPasskeys(session, keys);
      const after = await tabs.passkeys(session);
      const { cookies, passkeys: taken } = await tabs.takeOut(session, ["github.com"]);
      const left = await tabs.passkeys(session);
      const got = `${ids(before)}|${ids(after)}|${cookies.length} ${ids(taken)}|${ids(left)}`;
      const asked = (await readFile(join(tab0, "asked.txt"), "utf8")).trim().split("\n");
      if (!old) {
        assert.equal(got, "|Y3JlZC1h,Y3JlZC1i|0 Y3JlZC1h|Y3JlZC1i");
        assert.deepEqual(asked, ["eval", "passkeys get", "passkeys set", "passkeys get", "cookies get", "passkeys get", "passkeys clear", "passkeys get"]);
      } else {
        // (asked once whether it has one, then nothing of passkeys: its host still runs)
        assert.equal(got, "||0 |");
        assert.deepEqual(asked, ["eval", "cookies get"]);
        assert.equal(tabs.status(session).running, true);
      }
    }
  } finally {
    await tabs.closeOf("chat:listed").catch(() => {});
    await tabs.closeOf("chat:old").catch(() => {});
    await rm(fv.root, { recursive: true, force: true });
  }
});

test("the station's asks of a Farview tab are its wire's messages, and its answers read", () => {
  // (Farview's src/proto: a 4-byte length, the kind, each string its length and UTF-8 bytes, zigzag varints)
  assert.deepEqual([...encodeAsk({ kind: "look" })], [0, 0, 0, 1, 38]);
  assert.deepEqual([...encodeAsk({ kind: "cookies", verb: "get", arg: "é" })], [0, 0, 0, 8, 70, 6, ...Buffer.from("get"), 4, 0xc3, 0xa9]);
  assert.deepEqual([...encodeAsk({ kind: "passkeys", verb: "clear", arg: "a.test" })], [0, 0, 0, 14, 84, 10, ...Buffer.from("clear"), 12, ...Buffer.from("a.test")]);
  const body = (kind: number, ...strs: string[]) => {
    const out = [kind * 2];
    for (const s of strs) out.push(Buffer.byteLength(s) * 2, ...Buffer.from(s));
    return Buffer.from(out);
  };
  assert.deepEqual(decodeAnswer(body(33, "[1]")), { kind: "value", value: "[1]" });
  assert.deepEqual(decodeAnswer(body(20, "https://a.test/", "A", "outline")), { kind: "seen", url: "https://a.test/", title: "A", outline: "outline" });
  assert.deepEqual(decodeAnswer(body(21)), { kind: "taken" });
  assert.equal(decodeAnswer(body(12)), null);
});

test("a page's popup is a tab told its window id, its opener and its origin; a page that closes its tab has it closed, never the chat's first; one closed while no station held it is not taken up", { skip: process.platform === "win32" && "a made-up host is a script with a #! line" }, async () => {
  const fv = await fakeFarview();
  const session = "chat:listed";
  const chat = join(fv.root, "data", chatDir(session));
  let tabs = fv.make();
  try {
    await tabs.endpoint(session);
    const id = `fv_${chatDir(session)}`;
    // each tab's id among the profile's is its screen's; a tab of its own has no opener
    assert.deepEqual(await ids(join(chat, "tabs", "0")), { tab: id });
    const own = await tabs.open(session, "https://b.test/");
    assert.deepEqual(await ids(join(chat, "tabs", "1")), { tab: own.id });
    // a page opens a window it holds: its tab told the window's id, the opener's and the opener's origin, and closed
    // as its page closes it (window.close(), its OAuth done)
    const shown = fv.shown.length;
    await tabs.open(session, "https://popup.test/");
    await fv.shownAt(shown + 2);
    assert.deepEqual(await ids(join(chat, "tabs", "3")), { tab: "w_popup", opener: `${id}_2`, origin: "https://popup.test" });
    await fv.unshown(`browser:${id}_3`);
    assert.deepEqual(tabs.tabs(session).map((t) => t.id), [id, `${id}_1`, `${id}_2`]);
    // a first tab whose page closes it stays
    await tabs.stop(session);
    await writeFile(join(chat, "tabs", "0", "url"), "https://closer.test/");
    await tabs.endpoint(session);
    const after = await tabs.open(session, "https://later.test/");
    assert.deepEqual(tabs.tabs(session).map((t) => t.id), [id, after.id]);
    // a tab its page closed as no station process held it (its host.json says so): ended and gone as the next one
    // starts, never one of its screens again
    const k = after.id.split("_")[2]!;
    const file = JSON.parse(await readFile(join(chat, "tabs", k, "host.json"), "utf8"));
    tabs.close();
    await writeFile(join(chat, "tabs", k, "host.json"), JSON.stringify({ ...file, closed: true }));
    tabs = fv.make();
    await tabs.resume();
    assert.deepEqual(tabs.tabs(session).map((t) => t.id), [id]);
    assert.equal(groupAlive(file.pid), false);
    assert.equal(await gone(join(chat, "tabs", k)), true);
  } finally {
    await tabs.closeOf(session).catch(() => {});
    await rm(fv.root, { recursive: true, force: true });
  }
});

test("a frame port's openTab says a page's new tab and what links it to its opener", () => {
  assert.deepEqual(openTabOf({ openTab: "https://a.test/" }), { url: "https://a.test/", meta: {} });
  assert.deepEqual(openTabOf({ openTab: "https://a.test/", window: "w_1", opener: "fv_x", origin: "https://o.test" }), { url: "https://a.test/", meta: { window: "w_1", opener: "fv_x", origin: "https://o.test" } });
  assert.deepEqual(openTabOf({ openTab: "https://a.test/", window: "", opener: 3 }), { url: "https://a.test/", meta: {} });
  assert.equal(openTabOf({ openTab: "" }), null);
  assert.equal(openTabOf({ page: {} }), null);
});

test("FrameLink joins split lines and binary pictures once without quadratic Buffer.concat copies", async (t) => {
  const sock = Object.assign(new EventEmitter(), { write() {}, destroy() {} });
  const link = new FrameLink(0, sock as unknown as Socket);
  t.after(() => link.close());
  const heard: any[] = [];
  link.heard = (m) => heard.push(m);

  const picture = Buffer.alloc(40_000);
  for (let i = 0; i < picture.length; i += 4) picture.writeUInt32BE(i, i);
  const headLine = Buffer.from(`${JSON.stringify({ frame: { seq: 7, width: 100, height: 100, format: "jpeg", bytes: picture.length } })}\n`);
  const emptyLine = Buffer.from(`${JSON.stringify({ frame: { seq: 8, width: 1, height: 1, format: "jpeg", bytes: 0 } })}\n`);
  const tailEvent = Buffer.from(`${JSON.stringify({ changed: 9 })}\n`);
  const totalBytes = headLine.length + picture.length + emptyLine.length + tailEvent.length;

  const p1 = link.picture();
  const p2 = link.picture();
  const halfLine = Math.floor(headLine.length / 2);
  const finalTail = Buffer.concat([picture.subarray(32_768), emptyLine, tailEvent]);

  const joins = t.mock.method(Buffer, "concat");
  try {
    sock.emit("data", headLine.subarray(0, halfLine));
    sock.emit("data", headLine.subarray(halfLine));
    for (let at = 0; at < 32_768; at += 8192) sock.emit("data", picture.subarray(at, at + 8192));
    sock.emit("data", finalTail);
  } finally {
    joins.mock.restore();
  }
  const joined = joins.mock.calls.reduce((sum, call) => sum + (call.result?.length ?? 0), 0);
  assert.ok(joined <= totalBytes, `joined ${joined} bytes for ${totalBytes} bytes of frame data`);

  const got1 = (await p1)!;
  assert.equal(got1.header.seq, 7);
  assert.deepEqual(got1.data, picture);
  const got2 = (await p2)!;
  assert.equal(got2.header.seq, 8);
  assert.equal(got2.data.length, 0);
  assert.deepEqual(heard, [{ changed: 9 }]);
});

function fakeH264Encoder(o: {
  failPushAt?: number;
  rejectNext?: boolean;
} = {}) {
  const frames: (Frame | null)[] = [];
  const waiters: ((f: Frame | null) => void)[] = [];
  const pushed: Uint8Array[] = [];
  let closed = 0;
  let bitrates: number[] = [];
  let keyframes = 0;
  let ended = false;
  const deliver = (f: Frame | null) => {
    const w = waiters.shift();
    if (w) w(f);
    else frames.push(f);
  };
  const encoder: BrowserVideoEncoder = {
    pushJpeg(data, ts) {
      pushed.push(data);
      if (o.failPushAt !== undefined && pushed.length === o.failPushAt) {
        throw new Error("encoder push failed");
      }
      if (!ended) {
        deliver({
          config: pushed.length === 1 ? { codec: "h264", width: 640, height: 450, description: new Uint8Array([1, 66, 0, 30]) } : undefined,
          key: pushed.length === 1,
          ts,
          data: new Uint8Array([0, 0, 0, 1, 0x65]),
        });
      }
    },
    setBitrate(bps) {
      bitrates.push(bps);
    },
    requestKeyframe() {
      keyframes += 1;
    },
    next() {
      if (o.rejectNext && ended) return Promise.reject(new Error("encoder crashed"));
      if (frames.length > 0) return Promise.resolve(frames.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        waiters.push((f) => {
          if (f === null && o.rejectNext) reject(new Error("encoder crashed"));
          else resolve(f);
        });
      });
    },
    info() {
      return { encoder: "Fake H.264", hardware: false };
    },
    close() {
      closed += 1;
      ended = true;
      for (const w of waiters.splice(0)) w(null);
    },
  };
  const die = () => {
    ended = true;
    for (const w of waiters.splice(0)) w(null);
  };
  return {
    encoder,
    pushed,
    bitrates,
    get keyframes() {
      return keyframes;
    },
    get closed() {
      return closed;
    },
    die,
  };
}

test("FarviewView falls back seamlessly to JPEG when H.264 encoder exits mid-stream", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
  const port = await framePort(picture);
  const fake = fakeH264Encoder();
  const screen = new FarviewScreen({
    session: "chat:c-h264-mid",
    port: port.port,
    createEncoder: async () => fake.encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    assert.deepEqual(view.video?.(), { capture: "Farview", encoder: "Fake H.264", hardware: false });
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");
    assert.equal(screen.viewing(), 1);

    // Encoder exits mid-stream while the host frame port stays alive.
    const nextPending = view.next();
    fake.die();
    const fallback = await nextPending;
    assert.deepEqual(fallback?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.equal(fallback?.key, true);
    assert.deepEqual(fallback?.data, picture);
    assert.equal(screen.viewing(), 1);
    assert.equal(fake.closed, 1);

    // Post-fallback methods reflect JPEG mode and never call the closed encoder.
    assert.deepEqual(view.video?.(), { capture: "Farview" });
    view.rate?.(1_500_000);
    assert.deepEqual(fake.bitrates, []);
    view.bounds?.(640, 400);
    await port.onceHeard((m) => m.size?.scale === 0.5);
    view.keyframe?.();
    assert.equal(fake.keyframes, 0);
    const kfFrame = await view.next();
    assert.equal(kfFrame?.config, undefined);
    assert.deepEqual(kfFrame?.data, picture);
    assert.ok((kfFrame?.ts ?? 0) > (fallback?.ts ?? 0));

    // Subsequent host change delivers another JPEG frame.
    const nextChanged = view.next();
    port.said({ changed: 5 });
    const third = await nextChanged;
    assert.equal(third?.config, undefined);
    assert.deepEqual(third?.data, picture);
  } finally {
    view.close();
    assert.equal(fake.closed, 1);
    screen.close();
    port.close();
  }
});

test("FarviewView falls back to JPEG when H.264 encoder fails before first frame", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0xcc, 0xdd, 0xff, 0xd9]);
  const port = await framePort(picture);
  try {
    // 1) pushJpeg throws on the first frame.
    const fakePush = fakeH264Encoder({ failPushAt: 1 });
    const screen1 = new FarviewScreen({
      session: "chat:c-h264-pre1",
      port: port.port,
      createEncoder: async () => fakePush.encoder,
    });
    const view1 = await screen1.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
    const f1 = await view1.next();
    assert.deepEqual(f1?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.deepEqual(f1?.data, picture);
    assert.equal(fakePush.closed, 1);
    assert.deepEqual(view1.video?.(), { capture: "Farview" });
    view1.close();
    screen1.close();

    // 2) encoder.next() rejects before first frame.
    const fakeReject = fakeH264Encoder({ rejectNext: true });
    fakeReject.die();
    const screen2 = new FarviewScreen({
      session: "chat:c-h264-pre2",
      port: port.port,
      createEncoder: async () => fakeReject.encoder,
    });
    const view2 = await screen2.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
    const f2 = await view2.next();
    assert.deepEqual(f2?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.deepEqual(f2?.data, picture);
    assert.equal(fakeReject.closed, 1);
    view2.close();
    screen2.close();
  } finally {
    port.close();
  }
});

test("FarviewView closes cleanly without fallback when only h264 codec is requested", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0xee, 0xff, 0xd9]);
  const port = await framePort(picture);
  const fake = fakeH264Encoder();
  const screen = new FarviewScreen({
    session: "chat:c-h264-only",
    port: port.port,
    createEncoder: async () => fake.encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264"] });
  try {
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");
    const pending = view.next();
    fake.die();
    assert.equal(await pending, null);
    assert.equal(screen.viewing(), 0);
    assert.equal(fake.closed, 1);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("FarviewView explicit close does not trigger JPEG fallback and closes encoder once", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x11, 0xff, 0xd9]);
  const port = await framePort(picture);
  const fake = fakeH264Encoder();
  const screen = new FarviewScreen({
    session: "chat:c-h264-close",
    port: port.port,
    createEncoder: async () => fake.encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");
    const framesBefore = port.heard.filter((m) => m.frame).length;
    const pending = view.next();
    view.close();
    assert.equal(await pending, null);
    assert.equal(fake.closed, 1);
    assert.equal(screen.viewing(), 0);
    assert.equal(port.heard.filter((m) => m.frame).length, framesBefore);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("FarviewView ends cleanly without JPEG fallback when frame port disconnects while awaiting H.264", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x22, 0xff, 0xd9]);
  const port = await framePort(picture);
  const fake = fakeH264Encoder();
  const screen = new FarviewScreen({
    session: "chat:c-h264-link-end",
    port: port.port,
    createEncoder: async () => fake.encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");
    const framesBefore = port.heard.filter((m) => m.frame).length;
    const pending = view.next();
    port.close();
    assert.equal(await pending, null);
    assert.equal(screen.viewing(), 0);
    assert.equal(fake.closed, 1);
    assert.equal(port.heard.filter((m) => m.frame).length, framesBefore);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("FarviewView handles encoder exit while pumpH264 has an in-flight picture request without hanging or misordering", async () => {
  const pic1 = Buffer.from([0xff, 0xd8, 0x31, 0xff, 0xd9]);
  const pic2 = Buffer.from([0xff, 0xd8, 0x32, 0xff, 0xd9]);
  const pic3 = Buffer.from([0xff, 0xd8, 0x33, 0xff, 0xd9]);
  const held: (() => void)[] = [];
  const sockets: Socket[] = [];
  let frameReqs = 0;
  let onSecondReq: (() => void) | null = null;
  let onThirdReq: (() => void) | null = null;
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (m.frame) {
          frameReqs += 1;
          const n = frameReqs;
          const send = (seq: number, data: Buffer) => {
            s.write(`${JSON.stringify({ frame: { seq, width: 640, height: 450, format: "jpeg", bytes: data.length } })}\n`);
            s.write(data);
          };
          if (n === 1) {
            send(3, pic1);
          } else if (n === 2) {
            held.push(() => send(4, pic2));
            onSecondReq?.();
          } else {
            held.push(() => send(5, pic3));
            onThirdReq?.();
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const fake = fakeH264Encoder();
  const screen = new FarviewScreen({
    session: "chat:c-h264-inflight",
    port,
    createEncoder: async () => fake.encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");

    // Trigger pumpH264 to send frame request #2 and hold it in flight on the server.
    const secondReqArrived = new Promise<void>((r) => {
      if (frameReqs >= 2) r();
      else onSecondReq = r;
    });
    for (const s of sockets) s.write(`${JSON.stringify({ changed: 4 })}\n`);
    await secondReqArrived;
    assert.equal(held.length, 1);

    // While request #2 is in flight, encoder dies and next() falls back to JPEG (sending request #3).
    const thirdReqArrived = new Promise<void>((r) => {
      if (frameReqs >= 3) r();
      else onThirdReq = r;
    });
    const fallbackPromise = view.next();
    fake.die();
    await thirdReqArrived;
    assert.equal(held.length, 2);

    // Release both responses in FIFO order: request #2 completes for exiting pumpH264, request #3 completes for JPEG next().
    held.shift()!();
    held.shift()!();
    const fallback = await fallbackPromise;
    assert.deepEqual(fallback?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.deepEqual(fallback?.data, pic3);
    assert.equal(fake.pushed.length, 1);
    assert.equal(fake.closed, 1);
    assert.deepEqual(view.video?.(), { capture: "Farview" });
  } finally {
    view.close();
    screen.close();
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("FarviewView preserves monotonic timestamps when H.264 encoder advances frame.ts ahead of pushJpeg", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x41, 0xff, 0xd9]);
  const port = await framePort(picture);
  const waiters: ((f: Frame | null) => void)[] = [];
  let closed = 0;
  let highTs = 0;
  const encoder: BrowserVideoEncoder = {
    pushJpeg(_data, ts) {
      // Simulate macOS Helper static IDR incrementing frame.ts far ahead of pumpH264's wall timestamp.
      highTs = ts + 5_000_000;
      const w = waiters.shift();
      const frame: Frame = {
        config: { codec: "h264", width: 640, height: 450, description: new Uint8Array([1, 66, 0, 30]) },
        key: true,
        ts: highTs,
        data: new Uint8Array([0, 0, 0, 1, 0x65]),
      };
      if (w) w(frame);
    },
    setBitrate() {},
    requestKeyframe() {},
    next() {
      return new Promise((resolve) => waiters.push(resolve));
    },
    info() {
      return { encoder: "Fake Helper H.264", hardware: true };
    },
    close() {
      closed += 1;
      for (const w of waiters.splice(0)) w(null);
    },
  };
  const screen = new FarviewScreen({
    session: "chat:c-h264-ts-floor",
    port: port.port,
    createEncoder: async () => encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    const first = await view.next();
    assert.equal(first?.config?.codec, "h264");
    assert.equal(first?.ts, highTs);
    const pending = view.next();
    for (const w of waiters.splice(0)) w(null);
    const fallback = await pending;
    assert.deepEqual(fallback?.config, { codec: "jpeg", width: 640, height: 450 });
    assert.ok((fallback?.ts ?? 0) > (first?.ts ?? 0), `expected fallback ts ${fallback?.ts} > h264 ts ${first?.ts}`);
    assert.equal(closed, 1);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("FarviewView returns null if close() is called synchronously while next() awaits an already-ready H.264 frame", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x51, 0xff, 0xd9]);
  const port = await framePort(picture);
  const readyFrame: Frame = {
    config: { codec: "h264", width: 640, height: 450, description: new Uint8Array([1, 66, 0, 30]) },
    key: true,
    ts: 12345,
    data: new Uint8Array([0, 0, 0, 1, 0x65]),
  };
  const encoder: BrowserVideoEncoder = {
    pushJpeg() {},
    setBitrate() {},
    requestKeyframe() {},
    next() {
      return Promise.resolve(readyFrame);
    },
    info() {
      return { encoder: "Fake Ready H.264", hardware: false };
    },
    close() {},
  };
  const screen = new FarviewScreen({
    session: "chat:c-h264-sync-close",
    port: port.port,
    createEncoder: async () => encoder,
  });
  const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["h264", "jpeg"] });
  try {
    const pending = view.next();
    view.close();
    assert.equal(await pending, null);
  } finally {
    view.close();
    screen.close();
    port.close();
  }
});

test("Farview live host transient frame-link drop sends clean EOF up to RESTARTS_MOST then failed; dead host removes source and sends gone", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x52, 0xff, 0xd9]);
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 1, width: 64, height: 36, format: "jpeg", bytes: picture.length } })}\n`);
          s.write(picture);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  let now = 1_000;
  let alive = true;
  let removed = 0;
  const listed = new Map<string, ScreenSource>();
  const screens: Screens = {
    add(source) {
      listed.set(source.id, source);
      return () => { if (listed.get(source.id) === source) listed.delete(source.id); };
    },
    list: () => [...listed.values()],
    get: (id) => listed.get(id),
    watch: () => () => {},
  };
  let removeScreen = () => {};
  const screen = new FarviewScreen({
    session: "chat:c-fv-strikes",
    port,
    now: () => now,
    createEncoder: async () => null,
    hostAlive: () => alive,
    onHostDead: () => {
      removed++;
      removeScreen();
      screen.close();
    },
  });
  removeScreen = screens.add(screen);
  try {
    const dropView = async (livedMs: number) => {
      now += 10;
      const before = sockets.length;
      const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"] });
      assert.ok(await view.next());
      now += livedMs;
      sockets[before]!.destroy();
      assert.equal(await view.next(), null);
      return { reopen: view.reopen?.(), why: view.why?.() };
    };

    // RESTARTS_MOST = 3: first 3 quick drops reopen cleanly; 4th ends with failed reason.
    assert.equal((await dropView(1_000)).reopen, true);
    assert.equal((await dropView(1_000)).reopen, true);
    assert.equal((await dropView(1_000)).reopen, true);
    const fourth = await dropView(1_000);
    assert.equal(fourth.reopen, false);
    assert.match(fourth.why ?? "", /Farview frame link closed/);

    // Steady >= 30s resets strike counter.
    assert.equal((await dropView(30_000)).reopen, true);
    assert.equal((await dropView(1_000)).reopen, true);

    // Dead host removes the screen from registry (no ghost entry, caller emits gone).
    const beforeDead = sockets.length;
    const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"] });
    assert.ok(await view.next());
    alive = false;
    sockets[beforeDead]!.destroy();
    assert.equal(await view.next(), null);
    assert.equal(removed, 1);
    assert.equal(screens.get(screen.id), undefined);
  } finally {
    removeScreen();
    screen.close();
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("Farview host that exits after its frame socket broke is removed on reconnect (404) and on child exit", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x53, 0xff, 0xd9]);
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 1, width: 64, height: 36, format: "jpeg", bytes: picture.length } })}\n`);
          s.write(picture);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  let alive = true;
  let removed = 0;
  const listed = new Map<string, ScreenSource>();
  const screens: Screens = {
    add(source) {
      listed.set(source.id, source);
      return () => { if (listed.get(source.id) === source) listed.delete(source.id); };
    },
    list: () => [...listed.values()],
    get: (id) => listed.get(id),
    watch: () => () => {},
  };
  let removeScreen = () => {};
  const screen = new FarviewScreen({
    session: "chat:c-fv-late-exit",
    port,
    createEncoder: async () => null,
    hostAlive: () => alive,
    onHostDead: () => {
      removed++;
      removeScreen();
      screen.close();
    },
  });
  removeScreen = screens.add(screen);
  try {
    // 1. Frame socket breaks while hostAlive() is STILL true (process has not exited yet).
    const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"] });
    assert.ok(await view.next());
    sockets[0]!.destroy();
    assert.equal(await view.next(), null);
    assert.equal(removed, 0, "still alive at socket drop moment");
    assert.ok(screens.get(screen.id));

    // 2. Host exits moments later before the client reconnects: open() calls checkDead(), removes tab, throws 404.
    server.close();
    alive = false;
    await assert.rejects(
      () => screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"] }),
      (e: unknown) => (e as { status?: number }).status === 404,
    );
    assert.equal(removed, 1);
    assert.equal(screens.get(screen.id), undefined);

    // 3. HostStart.onExit fires when the spawned child exits.
    const tmpDir = await mkdtemp(join(tmpdir(), "fv-exit-"));
    try {
      const exited = new Promise<void>((resolve) => {
        const hs = new HostStart(process.execPath, ["-e", "process.exit(0)"], tmpDir, process.env);
        hs.onExit(() => {
          void hs.done();
          resolve();
        });
      });
      await exited;
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    removeScreen();
    screen.close();
    for (const s of sockets) s.destroy();
    server.close();
  }
});

test("N4: FarviewScreen peek views use separate CaptureStrikes from regular views", async () => {
  const picture = Buffer.from([0xff, 0xd8, 0x54, 0xff, 0xd9]);
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (m.frame) {
          s.write(`${JSON.stringify({ frame: { seq: 1, width: 64, height: 36, format: "jpeg", bytes: picture.length } })}\n`);
          s.write(picture);
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  let now = 1_000;
  const screen = new FarviewScreen({
    session: "chat:c-fv-peek-strikes",
    port,
    now: () => now,
    createEncoder: async () => null,
    hostAlive: () => true,
  });
  try {
    const dropView = async (peek: boolean) => {
      now += 10;
      const before = sockets.length;
      const view = await screen.open({ maxWidth: 1280, maxHeight: 800, codecs: ["jpeg"], ...(peek ? { peek: true } : {}) });
      assert.ok(await view.next());
      now += 1_000;
      sockets[before]!.destroy();
      assert.equal(await view.next(), null);
      return view.reopen?.();
    };

    for (let i = 0; i < RESTARTS_MOST; i++) assert.equal(await dropView(true), true, `Farview peek quick end #${i + 1} reopens`);
    for (let i = 0; i < RESTARTS_MOST; i++) assert.equal(await dropView(false), true, `Farview regular quick end #${i + 1} must still reopen`);
    assert.equal(await dropView(true), false, "4th Farview peek quick end stops reopening");
    assert.equal(await dropView(false), false, "4th Farview regular quick end stops reopening");
  } finally {
    screen.close();
    for (const s of sockets) s.destroy();
    server.close();
  }
});
