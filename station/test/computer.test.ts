// The agents' computer tool ("Agents on a screen") on a fake screen source: screenshots and
// how their pixels map to the contract's 0..1, each action's input events, one view per session and screen closed when
// idle, a person driving the screen holding the agent off, a missing grant answered with the person's link, and the
// screenshot as MCP image content. Time is the test's own (FakeTimers).
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { FarviewScreen, inputOf } from "../src/browser/farview-screen.ts";
import { pageKeyOfBrowserUrl } from "../src/browser/url.ts";
import { TabView } from "../src/browser/view.ts";
import { ScreenHub, ScreenRefused } from "../src/screens/hub.ts";
import type { Frame, ScreenAccess, ScreenInput, ScreenSource, ScreenView, ViewOptions } from "../src/screens/source.ts";
import { Computer, FIRST_MS, IDLE_MS, SETTLE_MS, type Timers, clicking, computerTools, dragging, keyPresses, toUnit, typing } from "../src/tools/computer.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";

/// Who is on a screen by name, its views aside.
const named = ({ viewers, controlledBy }: { viewers: string[]; controlledBy: string[] }) => ({ viewers, controlledBy });

class FakeTimers implements Timers {
  now = 0;
  #due: { at: number; f: () => void; live: boolean }[] = [];
  later(ms: number, f: () => void) {
    const t = { at: this.now + ms, f, live: true };
    this.#due.push(t);
    return () => void (t.live = false);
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

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

/// A JPEG-ish picture: what a frame carries is passed through as it is.
const picture = (n: number) => new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9]);

/// A view whose frames the test gives (`show`), recording the input it is sent.
class FakeView implements ScreenView {
  inputs: ScreenInput[] = [];
  closed = false;
  failAt: number | null = null;
  failOnceAt: number | null = null;
  failError: Error = new Error("input transport failed");
  onInput: ((event: ScreenInput, count: number) => void | Promise<void>) | null = null;
  #queue: Frame[] = [];
  #waiter: ((f: Frame | null) => void) | null = null;
  #ts = 0;
  #sized = "";
  show(n: number, size = { width: 640, height: 360 }) {
    const key = `${size.width}x${size.height}`;
    const config = key !== this.#sized ? { config: { codec: "jpeg" as const, ...size } } : {};
    this.#sized = key;
    const frame: Frame = { ...config, key: true, ts: ++this.#ts, data: picture(n) };
    if (this.#waiter) {
      const w = this.#waiter;
      this.#waiter = null;
      w(frame);
    } else this.#queue.push(frame);
  }
  next(): Promise<Frame | null> {
    if (this.closed) return Promise.resolve(null);
    const f = this.#queue.shift();
    if (f) return Promise.resolve(f);
    return new Promise((resolve) => (this.#waiter = resolve));
  }
  keyframe() {}
  async input(event: ScreenInput) {
    if (this.failOnceAt !== null && this.inputs.length === this.failOnceAt) {
      this.failOnceAt = null;
      throw this.failError;
    }
    if (this.failAt !== null && this.inputs.length >= this.failAt) {
      throw this.failError;
    }
    this.inputs.push(event);
    await this.onInput?.(event, this.inputs.length);
  }
  close() {
    this.closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.(null);
  }
  /// The source went away.
  end() {
    this.close();
  }
}

class FakeSource implements ScreenSource {
  readonly kind: "browser" | "desktop";
  readonly id: string;
  views: FakeView[] = [];
  opened: ViewOptions[] = [];
  refuse: Error | null = null;
  granted: ScreenAccess | null = null;
  /// The first picture a view shows as it opens (none: it shows nothing yet).
  first: number | null = 1;
  url = "";
  constructor(id = "browser:T1", kind: "browser" | "desktop" = "browser") {
    this.id = id;
    this.kind = kind;
  }
  title() {
    return "Docs";
  }
  address() {
    return this.url;
  }
  size() {
    return { width: 1280, height: 720 };
  }
  access?(): ScreenAccess;
  async open(options: ViewOptions): Promise<ScreenView> {
    this.opened.push(options);
    if (this.refuse) throw this.refuse;
    const view = new FakeView();
    if (this.first !== null) view.show(this.first);
    this.views.push(view);
    return view;
  }
}

function setup(source = new FakeSource()) {
  const hub = new ScreenHub();
  hub.add(source);
  const timers = new FakeTimers();
  const computer = new Computer({ hub, base: () => "https://still.fail/w/W/s/S", name: (s) => `agent: Chat ${s}`, timers });
  return { hub, timers, computer, source };
}

const text = (r: { content: { type: string; text?: string }[] }) => r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
const pointer = (kind: string, x: number, y: number, buttons: number, button?: "left" | "right" | "middle") =>
  button === undefined ? { t: "pointer", kind, x, y, buttons } : { t: "pointer", kind, x, y, buttons, button };

test("a screenshot: the view's newest frame, its size and its scale to the screen; asked as JPEG within 1280", async () => {
  const { computer, source } = setup();
  const r = await computer.act("s1", { screen: "browser:T1" });
  assert.deepEqual(source.opened, [{ maxWidth: 1280, maxHeight: 1280, codecs: ["jpeg"], agent: true }]);
  assert.deepEqual(r.content[1], { type: "image", data: Buffer.from(picture(1)).toString("base64"), mimeType: "image/jpeg" });
  assert.match(text(r), /browser:T1 "Docs": screenshot 640×360 px \(scale 2: 1 screenshot px = 2 screen px\)\. Give x\/y in this screenshot's pixels\./);
  // A newer frame came (the screen changed): the next screenshot is it.
  source.views[0]!.show(2);
  await flush();
  assert.deepEqual((await computer.act("s1", { screen: "browser:T1", action: "screenshot" })).content[1], { type: "image", data: Buffer.from(picture(2)).toString("base64"), mimeType: "image/jpeg" });
  assert.equal(source.opened.length, 1, "the same view");
});

test("coordinates: screenshot pixels → 0..1 of the frame, at any scale", async () => {
  assert.deepEqual(toUnit({ x: 320, y: 90 }, { width: 640, height: 360 }), { x: 0.5, y: 0.25 });
  assert.deepEqual(toUnit({ x: 640, y: 360 }, { width: 640, height: 360 }), { x: 1, y: 1 });
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 160, y: 270, wait: 0 });
  assert.deepEqual(source.views[0]!.inputs, [pointer("move", 0.25, 0.75, 0), pointer("down", 0.25, 0.75, 1, "left"), pointer("up", 0.25, 0.75, 0, "left")]);
  // The screen's frames got bigger: moving without a fresh screenshot is refused.
  source.views[0]!.show(2, { width: 1280, height: 720 });
  await flush();
  source.views[0]!.inputs = [];
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "move", x: 160, y: 270, screenshot: false }),
    /changed size from 640×360 to 1280×720/,
  );
  assert.deepEqual(source.views[0]!.inputs, []);
  await computer.act("s1", { screen: "browser:T1", action: "screenshot" });
  await computer.act("s1", { screen: "browser:T1", action: "move", x: 160, y: 270, screenshot: false });
  assert.deepEqual(source.views[0]!.inputs, [pointer("move", 0.125, 0.375, 0)]);
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "click", x: 1281, y: 10 }), /outside the screenshot \(1280×720\)/);
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "click", x: "a" }), /needs numbers x and y/);
});

test("each action's input: clicks, double and right clicks, drags, scrolls, keys and combinations, text", async () => {
  const { computer, source } = setup();
  const act = async (args: Record<string, unknown>) => {
    await computer.act("s1", { screen: "browser:T1", screenshot: false, ...args });
    const view = source.views[0]!;
    const got = view.inputs;
    view.inputs = [];
    return got;
  };
  assert.deepEqual(await act({ action: "click", x: 64, y: 36, double: true }), [
    pointer("move", 0.1, 0.1, 0), pointer("down", 0.1, 0.1, 1, "left"), pointer("up", 0.1, 0.1, 0, "left"), pointer("down", 0.1, 0.1, 1, "left"), pointer("up", 0.1, 0.1, 0, "left"),
  ]);
  assert.deepEqual(await act({ action: "click", x: 64, y: 36, button: "right" }), [pointer("move", 0.1, 0.1, 0), pointer("down", 0.1, 0.1, 2, "right"), pointer("up", 0.1, 0.1, 0, "right")]);
  const drag = await act({ action: "drag", from: [0, 0], to: [320, 180] });
  assert.deepEqual(drag.slice(0, 2), [pointer("move", 0, 0, 0), pointer("down", 0, 0, 1, "left")]);
  assert.deepEqual(drag.slice(2, -1).map((e: any) => [e.kind, e.buttons]), Array(8).fill(["move", 1]));
  assert.deepEqual(drag.at(-2), pointer("move", 0.5, 0.5, 1));
  assert.deepEqual(drag.at(-1), pointer("up", 0.5, 0.5, 0, "left"));
  assert.deepEqual(await act({ action: "scroll", x: 320, y: 180, dy: 400 }), [pointer("move", 0.5, 0.5, 0), { t: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 400 }]);
  assert.deepEqual(await act({ action: "key", key: "cmd+c" }), [
    { t: "key", kind: "down", key: "Meta", code: "MetaLeft", mods: 4 },
    { t: "key", kind: "down", key: "c", code: "KeyC", mods: 4 },
    { t: "key", kind: "up", key: "c", code: "KeyC", mods: 4 },
    { t: "key", kind: "up", key: "Meta", code: "MetaLeft", mods: 0 },
  ]);
  assert.deepEqual(await act({ action: "key", key: "Enter" }), [{ t: "key", kind: "down", key: "Enter", code: "Enter", mods: 0 }, { t: "key", kind: "up", key: "Enter", code: "Enter", mods: 0 }]);
  assert.deepEqual(await act({ action: "type", text: "hi\nthere" }), [{ t: "text", text: "hi" }, ...keyPresses("Enter"), { t: "text", text: "there" }]);
  // Combinations as agents write them.
  const keys = (combo: string, mods?: string[]) => keyPresses(combo, mods).map((e) => `${e.kind} ${e.key}/${e.code} ${e.mods}`);
  assert.deepEqual(keys("ctrl+shift+t"), ["down Control/ControlLeft 2", "down Shift/ShiftLeft 10", "down T/KeyT 10", "up T/KeyT 10", "up Shift/ShiftLeft 2", "up Control/ControlLeft 0"]);
  assert.deepEqual(keys("Left", ["alt"]), ["down Alt/AltLeft 1", "down ArrowLeft/ArrowLeft 1", "up ArrowLeft/ArrowLeft 1", "up Alt/AltLeft 0"]);
  assert.deepEqual(keys("cmd++"), ["down Meta/MetaLeft 4", "down Shift/ShiftLeft 12", "down +/Equal 12", "up +/Equal 12", "up Shift/ShiftLeft 4", "up Meta/MetaLeft 0"]);
  assert.deepEqual(keys("F5"), ["down F5/F5 0", "up F5/F5 0"]);
  assert.throws(() => keyPresses("hyper+x"), /no modifier/);
  assert.throws(() => keyPresses("Launch"), /unknown key/);
  assert.deepEqual(typing("a\r\nb"), [{ t: "text", text: "a" }, ...keyPresses("Enter"), { t: "text", text: "b" }]);
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "fly" }), /unknown action fly/);
  await assert.rejects(computer.act("s1", { action: "screenshot" }), /screen is required: .*browser:T1/);
  await assert.rejects(computer.act("s1", { screen: "desktop" }), /no screen desktop on this station \(it has: browser:T1\)/);
});

test("after an action its screenshot waits for the screen to answer (500 ms, or `wait`); a view's first picture is waited for", async () => {
  const { computer, source, timers } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  const got: { done?: any } = {};
  void computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10 }).then((r) => (got.done = r));
  await flush();
  assert.equal(source.views[0]!.inputs.length, 3, "sent at once");
  assert.equal(Boolean(got.done), false, "the screenshot waits");
  source.views[0]!.show(7);
  timers.advance(SETTLE_MS - 1);
  await flush();
  assert.equal(Boolean(got.done), false);
  timers.advance(1);
  await flush();
  assert.match(text(got.done), /^Clicked at \(10, 10\)\./);
  assert.equal(got.done.content[1].data, Buffer.from(picture(7)).toString("base64"));
  // A screen showing nothing yet: its first picture, when it comes; none in FIRST_MS is said so.
  const blank = new FakeSource("browser:T2");
  blank.first = null;
  const { computer: c2 } = setup(blank);
  let first = null as any;
  void c2.act("s1", { screen: "browser:T2" }).then((r) => (first = r));
  await flush();
  blank.views[0]!.show(3);
  await flush();
  assert.equal(first.content[1].data, Buffer.from(picture(3)).toString("base64"));
  const late = new FakeSource("browser:T3");
  late.first = null;
  const { computer: c3, timers: t3 } = setup(late);
  const failed = assert.rejects(c3.act("s1", { screen: "browser:T3" }), /showed nothing within 10 s/);
  await flush();
  t3.advance(FIRST_MS);
  await failed;
});

test("one view per session and screen, among the screen's people as the agent, closed after a minute unused", async () => {
  const { computer, source, timers, hub } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  timers.advance(IDLE_MS - 1);
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 1, y: 1, wait: 0 });
  assert.equal(source.views.length, 1, "reused, its idle time from the last use");
  timers.advance(1000);
  await computer.act("s2", { screen: "browser:T1" });
  assert.equal(source.views.length, 2, "another session's own");
  assert.deepEqual(named(hub.people("browser:T1")), { viewers: ["agent: Chat s1", "agent: Chat s2"], controlledBy: ["agent: Chat s1", "agent: Chat s2"] });
  assert.deepEqual(computer.open(), ["s1 browser:T1", "s2 browser:T1"]);
  timers.advance(IDLE_MS - 1001);
  assert.deepEqual([source.views[0]!.closed, source.views[1]!.closed], [false, false]);
  timers.advance(1);
  assert.deepEqual([source.views[0]!.closed, source.views[1]!.closed], [true, false]);
  assert.deepEqual(hub.people("browser:T1").controlledBy, ["agent: Chat s2"]);
  // Used again: a new view.
  await computer.act("s1", { screen: "browser:T1" });
  assert.equal(source.views.length, 3);
  // The chat archived: its views close; the station stopping: all do.
  computer.closeSession("s1");
  assert.equal(source.views[2]!.closed, true);
  hub.close();
  assert.equal(source.views[1]!.closed, true);
  assert.deepEqual(named(hub.people("browser:T1")), { viewers: [], controlledBy: [] });
  // A view whose source ended is opened again on the next call.
  await computer.act("s3", { screen: "browser:T1" });
  source.views[3]!.end();
  await flush();
  assert.deepEqual(computer.open(), []);
  await computer.act("s3", { screen: "browser:T1" });
  assert.equal(source.views.length, 5);
});

test("a person driving the screen holds the agent's input off (screenshots go on); watchers and other agents do not", async () => {
  const { computer, source, hub } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  const watching = hub.join("browser:T1", { name: "Vic", control: false, tell: () => {} });
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 1, y: 1, wait: 0 });
  await computer.act("s2", { screen: "browser:T1", action: "click", x: 2, y: 2, wait: 0 });
  const pat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  source.views[0]!.inputs = [];
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "type", text: "x" }), /Pat \(.*opened .*\) is controlling browser:T1 right now, so your input was not sent: do not fight them\. Wait .*Ask them in the chat .*disconnect that view/);
  assert.deepEqual(source.views[0]!.inputs, []);
  const shot = await computer.act("s1", { screen: "browser:T1" });
  assert.match(text(shot), /Also on this screen: Vic, agent: Chat s2, Pat\./);
  pat();
  watching();
  await computer.act("s1", { screen: "browser:T1", action: "type", text: "x", screenshot: false });
  assert.deepEqual(source.views[0]!.inputs, [{ t: "text", text: "x" }]);
});

test("a missing grant: the access message and the screen's link for a person; no Accessibility refuses input only", async () => {
  const desktop = new FakeSource("desktop", "desktop");
  const access: ScreenAccess = { capture: false, control: false, app: "still.fail Helper", path: "/Applications/still.fail Helper.app" };
  desktop.access = () => access;
  desktop.refuse = new ScreenRefused(503, "station.screen.captureOff", { app: access.app, path: access.path }, access);
  const { computer } = setup(desktop);
  await assert.rejects(
    computer.act("s1", { screen: "desktop" }),
    (e: Error) =>
      /This Mac hasn't let still\.fail Helper record its screen or control it yet/.test(e.message) &&
      e.message.includes("https://still.fail/w/W/s/S/screen/desktop") &&
      /chat_post kind=need_human/.test(e.message),
  );
  // Seen but not driven.
  desktop.refuse = null;
  access.capture = true;
  await computer.act("s1", { screen: "desktop" });
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "click", x: 1, y: 1 }), (e: Error) => /hasn't allowed still\.fail Helper to control it yet \(Accessibility\)/.test(e.message) && /input was not sent/.test(e.message) && e.message.includes("/screen/desktop"));
  assert.deepEqual(desktop.views[0]!.inputs, []);
  // A source sending no JPEG (a desktop before its helper did).
  const old = new FakeSource("desktop", "desktop");
  old.refuse = new ScreenRefused(415, "station.screen.codec", { codec: "H.264" });
  await assert.rejects(setup(old).computer.act("s1", { screen: "desktop" }), /sends no JPEG\): update the station/);
});

test("over MCP: the screenshot is image content beside its text; refusals are tool errors", async () => {
  const { computer } = setup();
  const mcp = new McpEndpoint((t) => (t === "tok" ? "s1" : undefined), computerTools(computer));
  const call = async (args: Record<string, unknown>) =>
    ((await mcp.handle("POST", "Bearer tok", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer", arguments: args } }))).body as any).result;
  const shot = await call({ screen: "browser:T1" });
  assert.equal(shot.isError, undefined);
  assert.deepEqual(shot.content.map((c: any) => c.type), ["text", "image"]);
  assert.deepEqual([shot.content[1].mimeType, Buffer.from(shot.content[1].data, "base64")], ["image/jpeg", Buffer.from(picture(1))]);
  const refused = await call({ screen: "nope" });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, "no screen nope on this station (it has: browser:T1)"]);
  // `run`: the text alone.
  assert.match(await computerTools(computer)[0]!.run("s1", { screen: "browser:T1" }), /screenshot 640×360 px[\s\S]*\[image\/jpeg screenshot\]/);
});

/// A desktop whose apps answer as agent-desktop does: its commands recorded, its answers the test's.
class TreeDesktop extends FakeSource {
  commands: string[][] = [];
  answers: unknown[] = [];
  constructor() {
    super("desktop", "desktop");
  }
  async ui(args: string[]): Promise<unknown> {
    this.commands.push(args);
    return this.answers.shift() ?? { ok: true, data: {} };
  }
}

const calculator = (snapshot: string, shown: string) => ({
  ok: true,
  data: {
    app: "Calculator",
    snapshot_id: snapshot,
    window: { id: "w-44", title: "Calculator" },
    complete: true,
    tree: {
      role: "window",
      name: "Calculator",
      children: [
        { role: "group", children: [{ role: "scrollarea", name: "Edit field", ref_id: `@${snapshot}:e1`, children: [{ role: "statictext", name: shown, value: shown }] }] },
        { role: "button", name: "7", ref_id: `@${snapshot}:e2`, available_actions: ["Click"] },
        { role: "button", name: "Zoom", ref_id: `@${snapshot}:e3`, states: ["disabled"] },
      ],
    },
  },
});

test("on the desktop, an app's tree as text, a line an element with its ref; no app: the apps running", async () => {
  const desktop = new TreeDesktop();
  const { computer } = setup(desktop);
  desktop.answers.push({ ok: true, data: { apps: [{ name: "Finder", presentation: "foreground" }, { name: "Dock", presentation: "background" }, { name: "imagent" }, { name: "Calculator", presentation: "foreground" }] } });
  assert.equal(text(await computer.act("s1", { screen: "desktop", action: "tree" })), "Apps running (give one as app with action=tree): Finder, Calculator");
  desktop.answers.push(calculator("s1", "0"));
  const tree = await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
  assert.equal(
    text(tree),
    ['Calculator window w-44 "Calculator". Act on an element by its ref (ref: "e12").', 'window "Calculator"', '  e1 scrollarea "Edit field"', '    statictext "0"', '  e2 button "7"', '  e3 button "Zoom" [disabled]'].join("\n"),
  );
  assert.deepEqual(desktop.commands, [["list-apps"], ["snapshot", "--compact", "--app", "Calculator"]]);
  // Nothing was opened: no picture, no view.
  assert.deepEqual(desktop.opened, []);
  // A part of it, and a big window's outline.
  desktop.answers.push(calculator("s2", "0"), calculator("s3", "0"));
  await computer.act("s1", { screen: "desktop", action: "tree", ref: "e1" });
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator", skeleton: true });
  assert.deepEqual(desktop.commands.slice(2), [
    ["snapshot", "--compact", "--app", "Calculator", "--window-id", "w-44", "--root", "@s1:e1"],
    ["snapshot", "--compact", "--app", "Calculator", "--skeleton"],
  ]);
});

test("an action by ref goes to the latest tree's element and answers with the app's tree again; while a person drives the screen too", async () => {
  const desktop = new TreeDesktop();
  const { computer, hub, timers } = setup(desktop);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "click", ref: "e2" }), /no tree read yet on desktop: call action=tree with app first/);
  desktop.answers.push(calculator("s1", "0"));
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
  const pat = hub.join("desktop", { name: "Pat", control: true, tell: () => {} });
  desktop.answers.push({ ok: true, data: { action: "click" } }, calculator("s2", "7"));
  const clicked = computer.act("s1", { screen: "desktop", action: "click", ref: "e2" });
  await flush();
  // The tree is read again once the app had a moment to answer.
  assert.equal(desktop.commands.length, 2);
  timers.advance(200);
  assert.match(text(await clicked), /^Clicked e2\.\nCalculator window w-44[^\n]*\nwindow "Calculator"\n  e1 scrollarea "Edit field"\n    statictext "7"/);
  assert.deepEqual(desktop.commands.slice(1), [["click", "@s1:e2"], ["snapshot", "--compact", "--app", "Calculator", "--window-id", "w-44"]]);
  pat();
  // The refs now are the new tree's.
  desktop.answers.push({ ok: true, data: {} }, calculator("s3", "7"), { ok: true, data: {} }, calculator("s4", "7"), { ok: true, data: {} }, calculator("s5", "7"), { ok: true, data: {} }, calculator("s6", "7"), { ok: true, data: {} });
  await computer.act("s1", { screen: "desktop", action: "type", ref: "e1", text: "12", wait: 0 });
  await computer.act("s1", { screen: "desktop", action: "set", ref: "e1", text: "", wait: 0 });
  await computer.act("s1", { screen: "desktop", action: "scroll", ref: "e1", dy: 250, wait: 0 });
  await computer.act("s1", { screen: "desktop", action: "click", ref: "e2", button: "right", wait: 0 });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "Enter", mods: ["cmd"], tree: false });
  assert.deepEqual(
    desktop.commands.slice(3).filter((c) => c[0] !== "snapshot"),
    [["type", "@s2:e1", "12"], ["set-value", "@s3:e1", ""], ["scroll", "@s4:e1", "--direction", "down", "--amount", "3"], ["right-click", "@s5:e2"], ["press", "cmd+Enter", "--app", "Calculator"]],
  );
  // Another session's refs are its own.
  await assert.rejects(computer.act("s2", { screen: "desktop", action: "click", ref: "e2" }), /no tree read yet/);
});

test("by ref: agent-desktop's refusal as the agent reads it, whether it may be tried again; a screen without trees says so", async () => {
  const desktop = new TreeDesktop();
  const { computer } = setup(desktop);
  desktop.answers.push(calculator("s1", "0"), { ok: false, error: { code: "STALE_REF", message: "The element is gone", suggestion: "Take a new snapshot and use its refs.", disposition: { delivery: "not_delivered", retry: "safe" } } });
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "click", ref: "e2" }), (e: Error) => e.message === "click: STALE_REF: The element is gone\nTake a new snapshot and use its refs.\nIt was not done; it is safe to try again.");
  desktop.answers.push({ ok: false, error: { code: "AMBIGUOUS_TARGET", message: "2 windows", details: { windows: ["w-1", "w-2"] } } });
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "tree", app: "Finder" }), /tree: AMBIGUOUS_TARGET: 2 windows\nDetails: \{"windows":\["w-1","w-2"\]\}/);
  // Not driven (no Accessibility): the person's link.
  desktop.access = () => ({ capture: true, control: false, app: "still.fail Helper" });
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" }), (e: Error) => /control it yet \(Accessibility\)/.test(e.message) && e.message.includes("/screen/desktop"));
  await assert.rejects(setup().computer.act("s1", { screen: "browser:T1", action: "tree", app: "Calculator" }), /The screen browser:T1 has no accessibility trees: use screenshots/);
});

test("computer hides userTab from screen listing and refuses operating it without leaking its existence", async () => {
  const { computer, hub } = setup();
  const userTab = Object.assign(new FakeSource("browser:u_deadbeef1234"), { userTab: true as const });
  hub.add(userTab);
  const pat = hub.join(userTab.id, { name: "Pat", control: true, tell: () => {} });
  await assert.rejects(
    computer.act("s1", { screen: "" }),
    (e: Error) => e.message.includes("browser:T1") && !e.message.includes("u_deadbeef1234"),
  );
  await assert.rejects(
    computer.act("s1", { screen: userTab.id, action: "click", x: 10, y: 10 }),
    (e: Error) => e.message === "no screen browser:u_deadbeef1234 on this station (it has: browser:T1)" && !e.message.includes("Pat"),
  );
  assert.deepEqual(userTab.opened, []);
  pat();
});

test("byTree allows reads and passive driving, blocks writes when a person has taken control, registers agent activity, and hardens args", async () => {
  const desktop = new TreeDesktop();
  const { computer, hub } = setup(desktop);
  desktop.answers.push(calculator("s1", "0"));
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });

  // While a person explicitly took control (taken = true), tree read still succeeds, but writes are refused.
  const taken = hub.join("desktop", { name: "Pat", device: "dev-1", control: true, taken: true, tell: () => {} });
  desktop.answers.push(calculator("s2", "0"));
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });
  await assert.rejects(
    computer.act("s1", { screen: "desktop", action: "click", ref: "e2", wait: 0 }),
    /Pat .*taken control of desktop right now/,
  );
  await assert.rejects(
    computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "Enter", tree: false }),
    /Pat .*taken control of desktop right now/,
  );
  taken();

  // Re-check after async hub.refresh(): if a person takes control during refresh, the write is refused before ui().
  desktop.access = () => ({ capture: true, control: true });
  const releaseDuringRefresh: (() => void)[] = [];
  const unrefresh = hub.refresher(async () => {
    releaseDuringRefresh.push(hub.join("desktop", { name: "Pat", device: "dev-2", control: true, taken: true, tell: () => {} }));
  });
  const countBefore = desktop.commands.length;
  await assert.rejects(
    computer.act("s1", { screen: "desktop", action: "click", ref: "e2", wait: 0 }),
    /Pat .*taken control of desktop right now/,
  );
  assert.equal(desktop.commands.length, countBefore, "source.ui must not be called when taken during refresh");
  unrefresh();
  for (const r of releaseDuringRefresh) r();

  // During a write action, agent is registered in ScreenHub and released when the action finishes.
  let seenDuringWrite: string[] = [];
  let finishUi!: (v: unknown) => void;
  const origUi = desktop.ui.bind(desktop);
  desktop.ui = async (args) => {
    desktop.commands.push(args);
    seenDuringWrite = hub.people("desktop").controlledBy;
    return new Promise((resolve) => (finishUi = resolve));
  };
  const pending = computer.act("s1", { screen: "desktop", action: "click", ref: "e2", tree: false });
  await flush();
  assert.deepEqual(seenDuringWrite, ["agent: Chat s1"]);
  assert.deepEqual(hub.people("desktop").controlledBy, ["agent: Chat s1"]);
  finishUi({ ok: true, data: {} });
  await pending;
  assert.deepEqual(hub.people("desktop").controlledBy, []);
  desktop.ui = origUi;

  // Argument hardening: reject malformed refs, option-like app/window/key; safely pass leading-dash text, "-" key,
  // base36 snapshot IDs (e.g. s8f3k2p9), and native agent-desktop key names (minus, forwarddelete).
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "click", ref: "@--help", tree: false }), /ref is an element's ref/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "click", ref: "@s2:e1 --evil", tree: false }), /ref is an element's ref/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "tree", app: "--help" }), /invalid app/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator", window: "--all" }), /invalid window/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "--help", tree: false }), /invalid key/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "-v", tree: false }), /invalid key/);
  await assert.rejects(computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "Enter", mods: ["--evil"], tree: false }), /invalid modifier/);

  // Real agent-desktop base36 snapshot ID (e.g. s8f3k2p9) works for both bare and qualified refs.
  desktop.answers.push(calculator("s8f3k2p9", "0"));
  await computer.act("s1", { screen: "desktop", action: "tree", app: "Calculator" });

  desktop.commands = [];
  desktop.answers.push({ ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} }, { ok: true, data: {} });
  await computer.act("s1", { screen: "desktop", action: "click", ref: "e2", tree: false });
  await computer.act("s1", { screen: "desktop", action: "click", ref: "@s8f3k2p9:e1", tree: false });
  await computer.act("s1", { screen: "desktop", action: "type", ref: "e1", text: "--flag -x", tree: false });
  await computer.act("s1", { screen: "desktop", action: "set", ref: "e1", text: "-42", tree: false });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "-", tree: false });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "minus", tree: false });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "forwarddelete", mods: ["cmd"], tree: false });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "cmd+,", tree: false });
  await computer.act("s1", { screen: "desktop", action: "key", app: "Calculator", key: "cmd+.", tree: false });
  assert.deepEqual(desktop.commands, [
    ["click", "@s8f3k2p9:e2"],
    ["click", "@s8f3k2p9:e1"],
    ["type", "@s8f3k2p9:e1", "--", "--flag -x"],
    ["set-value", "@s8f3k2p9:e1", "--", "-42"],
    ["press", "--app", "Calculator", "--", "-"],
    ["press", "minus", "--app", "Calculator"],
    ["press", "cmd+forwarddelete", "--app", "Calculator"],
    ["press", "cmd+,", "--app", "Calculator"],
    ["press", "cmd+.", "--app", "Calculator"],
  ]);
});

test("computer uses each session's workspace base for handover/letGo links and hides other workspaces' screens", async () => {
  const hub = new ScreenHub();
  const tabHome = new FakeSource("browser:T1", "browser");
  const tabJoined = new FakeSource("browser:T2", "browser");
  tabJoined.refuse = new ScreenRefused(403, "station.screen.access");
  hub.add(tabHome);
  hub.add(tabJoined);

  const timers = new FakeTimers();
  const computer = new Computer({
    hub,
    timers,
    name: (s) => `agent: ${s}`,
    base: (s) => (s === "chat:joined" ? "https://app.monoid.build/w/w2/s/s1" : "https://app.still.fail/w/w1/s/s1"),
    visible: (s, src) => (s === "chat:joined" ? src.id === "browser:T2" : src.id === "browser:T1"),
  });

  // Joined session cannot see or operate home workspace's tab, and error listing hides it.
  await assert.rejects(
    computer.act("chat:joined", { screen: "browser:T1" }),
    /no screen browser:T1 on this station \(it has: browser:T2\)/,
  );
  // Handover error uses joined session's workspace base.
  await assert.rejects(
    computer.act("chat:joined", { screen: "browser:T2" }),
    /https:\/\/app\.monoid\.build\/w\/w2\/s\/s1\/screen\/browser%3AT2/,
  );
  // Let-go error uses joined session's workspace base.
  tabJoined.refuse = null;
  const leave = hub.join("browser:T2", { name: "Pat", control: true, device: "d1", tell: () => {} });
  try {
    await assert.rejects(
      computer.act("chat:joined", { screen: "browser:T2", action: "click", x: 10, y: 10 }),
      /the station's page \(https:\/\/app\.monoid\.build\/w\/w2\/s\/s1\)/,
    );
  } finally {
    leave();
    computer.closeAll();
  }
});

test("pageKeyOfBrowserUrl normalizes host/port, strips userinfo/query/hash, handles about:, and rejects opaque/empty", () => {
  assert.equal(pageKeyOfBrowserUrl("https://Example.COM:443/app/page?token=secret#frag"), "https://example.com/app/page");
  assert.equal(pageKeyOfBrowserUrl("http://Example.COM:80"), "http://example.com/");
  assert.equal(pageKeyOfBrowserUrl("https://Example.COM:8443/app?a=1#b"), "https://example.com:8443/app");
  assert.equal(pageKeyOfBrowserUrl("https://alice:hunter2@Example.COM/login?code=123"), "https://example.com/login");
  assert.equal(pageKeyOfBrowserUrl("  ABOUT:BLANK#hash?q=1  "), "about:blank");
  assert.equal(pageKeyOfBrowserUrl("about:srcdoc"), "about:srcdoc");
  assert.equal(pageKeyOfBrowserUrl("data:text/html,hi"), "");
  assert.equal(pageKeyOfBrowserUrl("chrome://settings"), "");
  assert.equal(pageKeyOfBrowserUrl("   "), "");
  assert.equal(pageKeyOfBrowserUrl(""), "");
});

test("pixel preflight: resize refuses coordinate actions (click/move/drag/scroll) but allows type/key", async () => {
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  source.views[0]!.show(2, { width: 1280, height: 720 });
  await flush();
  source.views[0]!.inputs = [];

  for (const args of [
    { action: "click", x: 10, y: 10 },
    { action: "move", x: 10, y: 10 },
    { action: "drag", from: [10, 10], to: [20, 20] },
    { action: "scroll", x: 10, y: 10, dy: 100 },
  ]) {
    await assert.rejects(
      computer.act("s1", { screen: "browser:T1", screenshot: false, ...args }),
      /The screen browser:T1 changed size from 640×360 to 1280×720 after your last screenshot/,
    );
  }
  assert.deepEqual(source.views[0]!.inputs, []);

  // Keyboard actions are coordinate-independent and still succeed without re-screenshotting.
  await computer.act("s1", { screen: "browser:T1", action: "type", text: "ok", screenshot: false });
  await computer.act("s1", { screen: "browser:T1", action: "key", key: "Enter", screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);
});

test("pixel preflight: browser navigation refuses path/origin change without leaking query secrets, allows query/hash-only change", async () => {
  const source = new FakeSource("browser:T1", "browser");
  source.url = "https://example.com/inbox?session=topsecret#row1";
  const hub = new ScreenHub();
  hub.add(source);
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers: new FakeTimers() });
  await computer.act("s1", { screen: "browser:T1" });

  // Query/hash-only change is allowed.
  source.url = "https://example.com/inbox?session=othersecret#row2";
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);

  // Path change is refused without leaking query secrets.
  source.views[0]!.inputs = [];
  source.url = "https://example.com/settings?api_key=leakme#sec";
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    (e: Error) =>
      e.message.includes("The page on browser:T1 navigated from https://example.com/inbox to https://example.com/settings after your last screenshot") &&
      !e.message.includes("topsecret") &&
      !e.message.includes("leakme"),
  );
  assert.deepEqual(source.views[0]!.inputs, []);

  // Fresh screenshot after a frame arrives for /settings unblocks.
  source.views[0]!.show(2);
  await flush();
  await computer.act("s1", { screen: "browser:T1" });
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);
});

test("pixel preflight: post-screenshot human control refuses until fresh screenshot; watch-only never trips", async () => {
  const { computer, source, hub } = setup();
  await computer.act("s1", { screen: "browser:T1" });

  // Watch-only human joining and leaving does not trip preflight.
  const vic = hub.join("browser:T1", { name: "Vic", control: false, tell: () => {} });
  vic();
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);

  // Controlling human joins and leaves: next click and type are refused until fresh screenshot.
  source.views[0]!.inputs = [];
  const pat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  pat();
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /Pat controlled browser:T1 after your last screenshot, so your input was not sent: take a screenshot to check the current screen first\./,
  );
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "type", text: "hi", screenshot: false }),
    /Pat controlled browser:T1 after your last screenshot/,
  );
  assert.deepEqual(source.views[0]!.inputs, []);

  // Fresh screenshot clears the human-control mismatch.
  await computer.act("s1", { screen: "browser:T1" });
  await computer.act("s1", { screen: "browser:T1", action: "type", text: "hi", screenshot: false });
  assert.deepEqual(source.views[0]!.inputs, [{ t: "text", text: "hi" }]);
});

test("pixel preflight: screenshot=false does not overwrite observation", async () => {
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  // Resize while taking a keyboard action with screenshot=false: observation must stay 640x360.
  source.views[0]!.show(2, { width: 1280, height: 720 });
  await flush();
  await computer.act("s1", { screen: "browser:T1", action: "key", key: "Enter", screenshot: false });
  // Subsequent click must still see the old 640x360 observation and refuse.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /changed size from 640×360 to 1280×720/,
  );
});

test("partial-send disposition: sent==0 preserves error and allows retry; sent>0 closes view, marks uncertain, and unblocks after screenshot", async () => {
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1" });

  // Fail on event 0 (sent === 0): original error preserved, view stays open, retry succeeds without screenshot.
  source.views[0]!.failAt = 0;
  source.views[0]!.failError = new Error("transient send failure");
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /transient send failure/,
  );
  assert.equal(source.views[0]!.closed, false);
  source.views[0]!.failAt = null;
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);

  // Fail on event 2 (sent === 2 > 0): view closes, throws interrupted-after-sending, blind retry refused, fresh screenshot unblocks.
  source.views[0]!.inputs = [];
  source.views[0]!.failAt = 2;
  source.views[0]!.failError = new Error("socket reset");
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /Input on browser:T1 was interrupted after sending 2 of 3 events \(socket reset\): take a screenshot to check the screen before retrying\./,
  );
  assert.equal(source.views[0]!.closed, true);

  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /Your previous input on browser:T1 was interrupted mid-action, so your new input was not sent: take a screenshot to check the screen before retrying\./,
  );
  // Fresh screenshot drains the unconfirmed pointer-up on the open view, reopens a fresh post-release view, and clears uncertain.
  await computer.act("s1", { screen: "browser:T1" });
  const drainedView = source.views.at(-2)!;
  assert.equal(drainedView.inputs.length, 1);
  assert.equal(drainedView.inputs[0]!.t, "pointer");
  assert.equal((drainedView.inputs[0] as { kind: string }).kind, "up");
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views.at(-1)!.inputs.length, 3);
});

test("pixel preflight: fail-open with no prior screenshot and cleanup on closeSession, closeAll, and idle close", async () => {
  const { computer, source, timers, hub } = setup();
  // First action without prior screenshot succeeds (fail-open).
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source.views[0]!.inputs.length, 3);

  // Record observation, then expire view by idle: next action is fail-open again even after Pat controlled.
  await computer.act("s1", { screen: "browser:T1" });
  const pat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  pat();
  timers.advance(IDLE_MS);
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // closeSession clears uncertain marker even when view is already closed.
  source.views.at(-1)!.inputs = [];
  source.views.at(-1)!.failAt = 1;
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }), /interrupted after sending 1 of 3/);
  computer.closeSession("s1");
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // closeAll clears uncertain marker too.
  source.views.at(-1)!.inputs = [];
  source.views.at(-1)!.failAt = 1;
  await assert.rejects(computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }), /interrupted after sending 1 of 3/);
  computer.closeAll();
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
});

test("mid-action human takeover between events aborts remaining events, releases holds, and marks uncertain (with prior shot & fail-open)", async () => {
  // Case 1: with prior screenshot, Pat takes over after event 0 (move) before event 1 (down).
  const { computer, source, hub } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  let leavePat: (() => void) | null = null;
  source.views[0]!.onInput = (_ev, count) => {
    if (count === 1) leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /Input on browser:T1 was interrupted after sending 1 of 3 events \(Pat .* is controlling browser:T1/,
  );
  assert.equal(source.views[0]!.inputs.length, 1);
  assert.equal(source.views[0]!.closed, true);
  leavePat!();
  // Blind retry refused until fresh screenshot.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted mid-action/,
  );

  // Case 2: fail-open first call without prior screenshot; Pat takes over & immediately leaves after pointer down -> releases held pointer and marks uncertain.
  const s2 = setup();
  let patJoined = false;
  s2.source.views.length = 0;
  const origOpen = s2.source.open.bind(s2.source);
  s2.source.open = async (opts) => {
    const v = (await origOpen(opts)) as FakeView;
    v.onInput = (_ev, count) => {
      if (count === 2 && !patJoined) {
        patJoined = true;
        const leave = s2.hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
        leave();
      }
    };
    return v;
  };
  await assert.rejects(
    s2.computer.act("s1", { screen: "browser:T1", action: "drag", from: [10, 10], to: [100, 100], screenshot: false }),
    /Input on browser:T1 was interrupted after sending 2 of \d+ events \(Pat controlled browser:T1/,
  );
  const sent = s2.source.views[0]!.inputs;
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.t, "pointer");
  assert.equal((sent[2] as { kind: string }).kind, "up");
  assert.equal(s2.source.views[0]!.closed, true);
  await assert.rejects(
    s2.computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted mid-action/,
  );
});

test("stale cached JPEG navigation: screenshot waits for frame received on target page in both event orders", async () => {
  const source = new FakeSource("browser:T1", "browser");
  source.url = "https://example.com/a";
  const { computer, timers } = setup(source);
  await computer.act("s1", { screen: "browser:T1" });

  // Order A: URL changes /a -> /b before any new frame arrives.
  source.url = "https://example.com/b";
  const pendingA = computer.act("s1", { screen: "browser:T1" });
  await flush();
  timers.advance(FIRST_MS);
  await assert.rejects(pendingA, /has not shown a frame for https:\/\/example\.com\/b/);
  // Observation was NOT updated to /b, so click is still refused.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /navigated from https:\/\/example\.com\/a to https:\/\/example\.com\/b/,
  );
  // Once a frame arrives on /b, screenshot succeeds and unblocks.
  source.views[0]!.show(2);
  await flush();
  await computer.act("s1", { screen: "browser:T1" });
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // Order B: frame arrives while URL is still /b, then URL changes /b -> /c -> screenshot must NOT accept /b frame.
  source.views[0]!.show(3);
  await flush();
  source.url = "https://example.com/c";
  const pendingB = computer.act("s1", { screen: "browser:T1" });
  await flush();
  timers.advance(FIRST_MS);
  await assert.rejects(pendingB, /has not shown a frame for https:\/\/example\.com\/c/);
  // Delivering a frame while on /c unblocks.
  const pendingB2 = computer.act("s1", { screen: "browser:T1" });
  await flush();
  source.views[0]!.show(4);
  await pendingB2;
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // Redirect while waiting: screenshot starts on /d, redirects to /e, frame arrives on /e -> returns immediately without waiting FIRST_MS.
  source.url = "https://example.com/d";
  const pendingRedirect = computer.act("s1", { screen: "browser:T1" });
  await flush();
  source.url = "https://example.com/e";
  source.views[0]!.show(5);
  await pendingRedirect;
  // Observation is now /e, so click on /e succeeds immediately.
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
});

test("held-input release: transient mid-drag and mid-combo failure releases before close; dead transport drains on next live view", async () => {
  // Transient one-shot failure mid-drag (after move + down = 2 events).
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  let closedAtRelease = true;
  source.views[0]!.failOnceAt = 2;
  source.views[0]!.onInput = (ev) => {
    if (ev.t === "pointer" && ev.kind === "up") closedAtRelease = source.views[0]!.closed;
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "drag", from: [10, 10], to: [100, 100], screenshot: false }),
    /interrupted after sending 2 of \d+ events/,
  );
  assert.equal(closedAtRelease, false, "pointer up must be sent BEFORE view close");
  assert.equal(source.views[0]!.closed, true);
  assert.equal(source.views[0]!.inputs.length, 3);
  assert.deepEqual(source.views[0]!.inputs[2], { t: "pointer", kind: "up", x: source.views[0]!.inputs[1]!.t === "pointer" ? source.views[0]!.inputs[1]!.x : 0, y: source.views[0]!.inputs[1]!.t === "pointer" ? source.views[0]!.inputs[1]!.y : 0, buttons: 0, button: "left" });

  // Fresh screenshot, then transient one-shot failure mid-combo key (Control+a: fail after Control down).
  await computer.act("s1", { screen: "browser:T1" });
  const v2 = source.views.at(-1)!;
  let closedAtKeyUp = true;
  v2.failOnceAt = 1;
  v2.onInput = (ev) => {
    if (ev.t === "key" && ev.kind === "up") closedAtKeyUp = v2.closed;
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "key", key: "Control+a", screenshot: false }),
    /interrupted after sending 1 of 4 events/,
  );
  assert.equal(closedAtKeyUp, false, "key up must be sent BEFORE view close");
  assert.equal(v2.closed, true);
  assert.equal(v2.inputs.length, 2);
  assert.equal(v2.inputs[1]!.t, "key");
  assert.equal((v2.inputs[1] as { kind: string }).kind, "up");

  // Dead transport: permanent failure after Control down -> release fails too, retained and drained on next live view.
  await computer.act("s1", { screen: "browser:T1" });
  const v3 = source.views.at(-1)!;
  v3.failAt = 1;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "key", key: "Control+a", screenshot: false }),
    /interrupted after sending 1 of 4 events/,
  );
  assert.equal(v3.inputs.length, 1);
  // Fresh screenshot drains Control key-up on v4, reopens v5 for post-release frame, then click sends 3 events on v5!
  await computer.act("s1", { screen: "browser:T1" });
  const v4 = source.views.at(-2)!;
  const v5 = source.views.at(-1)!;
  assert.equal(v4.inputs.length, 1);
  assert.equal(v4.inputs[0]!.t, "key");
  assert.equal((v4.inputs[0] as { kind: string; key: string }).kind, "up");
  assert.equal((v4.inputs[0] as { kind: string; key: string }).key, "Control");
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(v5.inputs.length, 3);
});

test("uncertain survives idle eviction without opening dangling view; follow-up screenshot failure reports completed input", async () => {
  const { computer, source, timers } = setup();
  await computer.act("s1", { screen: "browser:T1" });

  // Trigger uncertain via partial-send, then advance past IDLE_MS.
  source.views[0]!.failAt = 1;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 1 of 3/,
  );
  timers.advance(IDLE_MS * 2);
  const openedBefore = source.opened.length;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted mid-action/,
  );
  assert.equal(source.opened.length, openedBefore, "blind retry must not open a dangling view");

  // Fresh screenshot unblocks.
  await computer.act("s1", { screen: "browser:T1" });

  // Completed click whose follow-up screenshot fails (view closes during settle AFTER up succeeded): reports completed input + marks uncertain.
  const v2 = source.views.at(-1)!;
  v2.onInput = (_ev, count) => {
    if (count === 3) setImmediate(() => v2.end());
  };
  const clickShot = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: true });
  await flush();
  timers.advance(SETTLE_MS);
  await assert.rejects(
    clickShot,
    /Clicked at \(10, 10\)\. However, taking the follow-up screenshot on browser:T1 failed \(.*\): do not blindly retry this action; take a screenshot to check the screen first\./,
  );
  // Blind retry refused without opening a view.
  const openedBefore2 = source.opened.length;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted mid-action/,
  );
  assert.equal(source.opened.length, openedBefore2, "blind retry after follow-up failure must not open a view");
});

test("concurrent closeSession and closeAll during in-flight failing input do not leave stale uncertain marker", async () => {
  // Case 1: closeSession during in-flight partial-send failure.
  const { computer, source } = setup();
  await computer.act("s1", { screen: "browser:T1" });
  source.views[0]!.failAt = 1;
  source.views[0]!.onInput = () => {
    setImmediate(() => computer.closeSession("s1"));
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 1 of 3/,
  );
  await flush();
  // Reopened session s1 must NOT be blocked by a stale uncertain marker.
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // Case 2: closeAll during in-flight partial-send failure.
  const v2 = source.views.at(-1)!;
  v2.inputs = [];
  v2.failAt = 1;
  v2.onInput = () => {
    setImmediate(() => computer.closeAll());
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 1 of 3/,
  );
  await flush();
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
});

test("fail-open first call: human takeover during first-frame wait sends 0 events and refuses", async () => {
  const source = new FakeSource("browser:T1", "browser");
  source.first = null;
  const { computer, hub } = setup(source);
  const pending = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  await flush();
  const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  leavePat();
  source.views[0]!.show(1);
  await assert.rejects(pending, /Pat controlled browser:T1 while preparing your input, so your input was not sent/);
  assert.deepEqual(source.views[0]!.inputs, []);
});

test("blocking source.open() during closeSession / closeAll closes stale view and sends 0 events", async () => {
  for (const mode of ["closeSession", "closeAll"] as const) {
    const source = new FakeSource("browser:T1", "browser");
    let resolveOpen!: (v: ScreenView) => void;
    const staleView = new FakeView();
    staleView.show(1);
    source.open = () => new Promise<ScreenView>((r) => { resolveOpen = r; });
    const hub = new ScreenHub();
  hub.add(source);
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers: new FakeTimers() });
    const pending = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
    await flush();
    if (mode === "closeSession") computer.closeSession("s1");
    else computer.closeAll();
    resolveOpen(staleView);
    await assert.rejects(pending, /went away/);
    assert.equal(staleView.closed, true);
    assert.deepEqual(staleView.inputs, []);
    assert.deepEqual(computer.open(), []);
  }
});

test("TabView + stub CDP preserves right-button identity on recovery release and rejects ended-view silent no-op", async () => {
  class StubCdp implements Cdp {
    sent: { method: string; params: any; sessionId?: string }[] = [];
    failOnMoveCount = -1;
    #moves = 0;
    #listeners = new Set<(e: CdpEvent) => void>();
    #end!: () => void;
    closed = new Promise<void>((r) => (this.#end = r));
    gone = false;
    async send(method: string, params: any = {}, sessionId?: string) {
      if (this.gone) throw new Error("cdp closed");
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
        this.#moves++;
        if (this.failOnMoveCount > 0 && this.#moves >= this.failOnMoveCount) {
          this.close();
          throw new Error("cdp disconnected mid-drag");
        }
      }
      this.sent.push({ method, params, sessionId });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 640, clientHeight: 360 } };
      return {};
    }
    on(listener: (e: CdpEvent) => void) {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    }
    emit(method: string, params: any, sessionId?: string) {
      for (const l of [...this.#listeners]) l({ method, params, sessionId });
    }
    close() {
      if (this.gone) return;
      this.gone = true;
      this.#end();
    }
  }

  const cdps: StubCdp[] = [];
  const source: ScreenSource = {
    id: "browser:T1",
    kind: "browser",
    title: () => "Tab",
    size: () => ({ width: 640, height: 360 }),
    address: () => "https://example.com/",
    async open(options) {
      const cdp = new StubCdp();
      if (cdps.length === 0) cdp.failOnMoveCount = 2; // move(start) -> ok, down(right) -> ok, next move -> disconnect!
      cdps.push(cdp);
      const tv = new TabView({ cdp, session: "S1", targetId: "T1", now: () => 0 });
      await tv.start(options, { width: 640, height: 360 });
      cdp.emit("Page.screencastFrame", {
        data: Buffer.from(picture(cdps.length)).toString("base64"),
        sessionId: 1,
        metadata: { deviceWidth: 640, deviceHeight: 360, pageScaleFactor: 1 },
      }, "S1");
      return tv;
    },
  };
  const hub = new ScreenHub();
  hub.add(source);
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers: new FakeTimers() });
  await computer.act("s1", { screen: "browser:T1" });

  // Right-button drag disconnects mid-drag after mousePressed(right); TabView.#ended becomes true,
  // so the release attempt MUST NOT be treated as confirmed and must be retained for recovery.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "drag", from: [10, 10], to: [100, 100], button: "right", screenshot: false }),
    /interrupted after sending 2 of \d+ events/,
  );
  // Wait microtask for cdp.closed -> TabView.#end().
  await flush();
  assert.equal(cdps[0]!.sent.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased"), false);

  // Recovery screenshot opens a fresh TabView and drains mouseReleased with button: "right"!
  await computer.act("s1", { screen: "browser:T1" });
  const releases = cdps[1]!.sent.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased");
  assert.equal(releases.length, 1);
  assert.equal(releases[0]!.params.button, "right");

  // Also verify Farview inputOf maps button literals accurately.
  assert.equal((inputOf({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, button: "right" }, { width: 100, height: 100, scale: 1 }) as any).pointer.button, 2);
  assert.equal((inputOf({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, button: "middle" }, { width: 100, height: 100, scale: 1 }) as any).pointer.button, 1);
  assert.equal((inputOf({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, button: "left" }, { width: 100, height: 100, scale: 1 }) as any).pointer.button, 0);
});

test("pending release drain order: screenshot drains before capture (navigating), read-only when human driving, OOB skips drain, write action marks uncertain, concurrent calls drain once", async () => {
  // 1. Pending up triggers navigation /a -> /b: screenshot drains up FIRST, then waits for /b frame.
  const source = new FakeSource("browser:T1", "browser");
  source.url = "https://example.com/a";
  const { computer, hub } = setup(source);
  await computer.act("s1", { screen: "browser:T1" });
  source.views[0]!.failAt = 2; // move + down succeed, up fails -> retained pending pointer up
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );

  // While human controls screen, screenshot is strictly read-only (must NOT drain pending up).
  const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  await computer.act("s1", { screen: "browser:T1" });
  assert.deepEqual(source.views.at(-1)!.inputs, [], "screenshot must stay read-only while human controls screen");
  leavePat();

  // Out-of-bounds write action must NOT drain pending up!
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 9999, y: 10, screenshot: false }),
    /outside the screenshot/,
  );
  assert.deepEqual(source.views.at(-1)!.inputs, [], "OOB coordinates must not trigger pending release");

  // Valid write action encountering pending release drains it, marks uncertain, and refuses WITHOUT sending new click events.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /Released stuck input on browser:T1.*take a screenshot to check the screen before retrying/,
  );
  assert.equal(source.views.at(-1)!.inputs.length, 1);
  assert.equal(source.views.at(-1)!.inputs[0]!.t, "pointer");
  assert.equal((source.views.at(-1)!.inputs[0] as { kind: string }).kind, "up");
  // Now uncertain -> blind retry refused without sending anything.
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted mid-action/,
  );
  await computer.act("s1", { screen: "browser:T1" });

  // 2. Pending up triggering /a -> /b navigation during recovery screenshot:
  source.views.at(-1)!.inputs = [];
  source.views.at(-1)!.failAt = 2;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );
  const origOpen = source.open.bind(source);
  source.open = async (opts) => {
    const v = (await origOpen(opts)) as FakeView;
    v.onInput = (ev) => {
      if (ev.t === "pointer" && ev.kind === "up") {
        source.url = "https://example.com/b";
        setImmediate(() => v.show(9));
      }
    };
    return v;
  };
  await computer.act("s1", { screen: "browser:T1" });
  // Observation must now be /b (click on /b succeeds immediately).
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });

  // 3. Concurrent two screenshot calls with pending release only emit ONE up (never up, up).
  source.open = origOpen;
  source.views.at(-1)!.inputs = [];
  source.views.at(-1)!.failAt = 2;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );
  const viewsBefore = source.views.length;
  const [shot1, shot2] = await Promise.all([
    computer.act("s1", { screen: "browser:T1" }),
    computer.act("s1", { screen: "browser:T1" }),
  ]);
  const drainedUps = source.views.slice(viewsBefore).flatMap((v) => v.inputs).filter((e) => e.t === "pointer" && e.kind === "up");
  assert.equal(drainedUps.length, 1, "concurrent calls must drain pending release exactly once");
  assert.equal(shot1.content[1]?.type, "image");
  assert.equal(shot2.content[1]?.type, "image");
});

test("closeAll during failing key combo does not leak up to next view; source removal cleans pendingReleases and hub humanControl", async () => {
  const source = new FakeSource("browser:T1", "browser");
  const hub = new ScreenHub();
  const removeSource = hub.add(source);
  const timers = new FakeTimers();
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });

  await computer.act("s1", { screen: "browser:T1" });
  source.views[0]!.failAt = 1;
  source.views[0]!.onInput = () => {
    computer.closeAll();
  };
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "key", key: "Control+a", screenshot: false }),
    /interrupted after sending 1 of 4/,
  );
  // Next view must NOT receive a leaked Control key-up!
  await computer.act("s1", { screen: "browser:T1" });
  assert.deepEqual(source.views.at(-1)!.inputs, []);

  // Source removal cleans both hub.humanControlState and computer pendingReleases.
  const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  leavePat();
  assert.equal(hub.humanControlState("browser:T1").gen, 1);
  source.views.at(-1)!.failAt = 1;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "key", key: "Control+a", screenshot: false }),
    /Pat controlled/,
  );
  await computer.act("s1", { screen: "browser:T1" });
  source.views.at(-1)!.failAt = 1;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "key", key: "Control+a", screenshot: false }),
    /interrupted after sending 1 of 4/,
  );
  removeSource();
  assert.deepEqual(hub.humanControlState("browser:T1"), { gen: 0, by: "" });
  const source2 = new FakeSource("browser:T1", "browser");
  hub.add(source2);
  await computer.act("s1", { screen: "browser:T1" });
  assert.deepEqual(source2.views[0]!.inputs, []);

  // Closing many idle sessions does not break or leak session tracking.
  for (let i = 0; i < 500; i++) computer.closeSession(`idle-${i}`);
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source2.views[0]!.inputs.length, 3);
});

test("TabView via ScreenHub.openAs: disconnect right after mousePressed(right) refuses silent no-op, retains right up, and recovery screenshot reopens fresh post-release view (same URL)", async () => {
  class SilentCloseCdp implements Cdp {
    readonly sent: { method: string; params: any }[] = [];
    readonly #listeners = new Set<(e: CdpEvent) => void>();
    #end!: () => void;
    readonly closed = new Promise<void>((r) => { this.#end = r; });
    closeAfterMousePressed = false;
    gone = false;
    async send(method: string, params: any = {}) {
      if (this.gone) throw new Error("cdp closed");
      this.sent.push({ method, params });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 640, clientHeight: 360 } };
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed" && this.closeAfterMousePressed) {
        // Close immediately AFTER mousePressed succeeds (so TabView.#ended becomes true before mouseReleased, hitting TabView.input's silent return!).
        this.close();
      }
      return {};
    }
    on(listener: (e: CdpEvent) => void) {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    }
    emit(method: string, params: any, sessionId?: string) {
      for (const l of [...this.#listeners]) l({ method, params, sessionId });
    }
    close() {
      if (this.gone) return;
      this.gone = true;
      this.#end();
    }
  }

  const cdps: SilentCloseCdp[] = [];
  const source: ScreenSource = {
    id: "browser:T1",
    kind: "browser",
    title: () => "Tab",
    size: () => ({ width: 640, height: 360 }),
    address: () => "https://example.com/same",
    async open(options) {
      const cdp = new SilentCloseCdp();
      if (cdps.length === 0) cdp.closeAfterMousePressed = true;
      const frameId = cdps.length + 1;
      cdps.push(cdp);
      const tv = new TabView({ cdp, session: "S1", targetId: "T1", now: () => 0 });
      await tv.start(options, { width: 640, height: 360 });
      cdp.emit("Page.screencastFrame", {
        data: Buffer.from(picture(frameId)).toString("base64"),
        sessionId: frameId,
        metadata: { deviceWidth: 640, deviceHeight: 360, pageScaleFactor: 1 },
      }, "S1");
      return tv;
    },
  };
  const hub = new ScreenHub();
  hub.add(source);
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers: new FakeTimers() });

  // Initial screenshot opens cdps[0] (picture(1)).
  const s0 = await computer.act("s1", { screen: "browser:T1" });
  assert.deepEqual(s0.content[1], { type: "image", data: Buffer.from(picture(1)).toString("base64"), mimeType: "image/jpeg" });

  // Right-click: mousePressed succeeds, then CDP closes immediately -> must NOT silently succeed as "Clicked (right)"!
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, button: "right", screenshot: false }),
    /interrupted after sending 2 of 3 events/,
  );
  assert.equal(cdps[0]!.sent.some((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased"), false);

  // Recovery screenshot opens cdps[1] to drain mouseReleased(right), then closes cdps[1] and opens cdps[2] for the post-release frame (picture(3)) even though URL stayed https://example.com/same!
  const s1 = await computer.act("s1", { screen: "browser:T1" });
  const releases = cdps[1]!.sent.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased");
  assert.equal(releases.length, 1);
  assert.equal(releases[0]!.params.button, "right");
  assert.equal(cdps.length, 3, "recovery screenshot must reopen a fresh post-release view");
  assert.deepEqual(s1.content[1], { type: "image", data: Buffer.from(picture(3)).toString("base64"), mimeType: "image/jpeg" });
});

test("TabView via ScreenHub.openAs: CDP close right after Input.insertText or mouseReleased succeeds with screenshot:false and marks uncertain without duplicate on screenshot:true", async () => {
  class CloseAfterCdp implements Cdp {
    readonly sent: { method: string; params: any }[] = [];
    readonly #listeners = new Set<(e: CdpEvent) => void>();
    #end!: () => void;
    readonly closed = new Promise<void>((r) => { this.#end = r; });
    closeAfterMethod: string | null = null;
    closeAfterMouseType: string | null = null;
    gone = false;
    async send(method: string, params: any = {}) {
      if (this.gone) throw new Error("cdp closed");
      this.sent.push({ method, params });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { clientWidth: 640, clientHeight: 360 } };
      if (this.closeAfterMethod === method && (this.closeAfterMouseType === null || params.type === this.closeAfterMouseType)) {
        this.close();
      }
      return {};
    }
    on(listener: (e: CdpEvent) => void) {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    }
    emit(method: string, params: any, sessionId?: string) {
      for (const l of [...this.#listeners]) l({ method, params, sessionId });
    }
    close() {
      if (this.gone) return;
      this.gone = true;
      this.#end();
    }
  }

  const runCase = async (closeAfterMethod: string, closeAfterMouseType: string | null) => {
    const cdps: CloseAfterCdp[] = [];
    const source: ScreenSource = {
      id: "browser:T1",
      kind: "browser",
      title: () => "Tab",
      size: () => ({ width: 640, height: 360 }),
      address: () => "https://example.com/same",
      async open(options) {
        const cdp = new CloseAfterCdp();
        const idx = cdps.length;
        if (idx === 0 || idx === 1) {
          cdp.closeAfterMethod = closeAfterMethod;
          cdp.closeAfterMouseType = closeAfterMouseType;
        }
        cdps.push(cdp);
        const tv = new TabView({ cdp, session: "S1", targetId: "T1", now: () => 0 });
        await tv.start(options, { width: 640, height: 360 });
        cdp.emit("Page.screencastFrame", {
          data: Buffer.from(picture(idx + 1)).toString("base64"),
          sessionId: idx + 1,
          metadata: { deviceWidth: 640, deviceHeight: 360, pageScaleFactor: 1 },
        }, "S1");
        return tv;
      },
    };
    const hub = new ScreenHub();
    hub.add(source);
    const timers = new FakeTimers();
    const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });
    return { cdps, timers, computer };
  };

  // (a) Input.insertText closes CDP right after succeeding:
  {
    const { cdps, timers, computer } = await runCase("Input.insertText", null);
    await computer.act("s1", { screen: "browser:T1" });
    // screenshot: false -> succeeds, insertText sent once.
    const r = await computer.act("s1", { screen: "browser:T1", action: "type", text: "abc", screenshot: false });
    assert.match(text(r), /Typed "abc"\./);
    assert.equal(cdps[0]!.sent.filter((m) => m.method === "Input.insertText").length, 1);

    // screenshot: true -> follow-up screenshot fails, reports completed input + marks uncertain, blind retry refused (abc never sent twice), fresh screenshot unblocks.
    await computer.act("s1", { screen: "browser:T1" });
    const p = computer.act("s1", { screen: "browser:T1", action: "type", text: "abc", screenshot: true });
    await flush();
    timers.advance(SETTLE_MS);
    await assert.rejects(p, /Typed "abc"\. However, taking the follow-up screenshot on browser:T1 failed .*: do not blindly retry/);
    assert.equal(cdps[1]!.sent.filter((m) => m.method === "Input.insertText").length, 1);
    await assert.rejects(
      computer.act("s1", { screen: "browser:T1", action: "type", text: "abc", screenshot: false }),
      /interrupted mid-action/,
    );
    assert.equal(cdps.length, 2, "blind retry must not open a new connection");
    await computer.act("s1", { screen: "browser:T1" });
    assert.equal(cdps[2]!.sent.filter((m) => m.method === "Input.insertText").length, 0);
  }

  // (b) mouseReleased (right click) closes CDP right after succeeding:
  {
    const { cdps, timers, computer } = await runCase("Input.dispatchMouseEvent", "mouseReleased");
    await computer.act("s1", { screen: "browser:T1" });
    // screenshot: false -> succeeds, 0 pending releases, 0 duplicate mouseReleased on next connection.
    const r = await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, button: "right", screenshot: false });
    assert.match(text(r), /Clicked \(right\)/);
    await computer.act("s1", { screen: "browser:T1" });
    assert.equal(cdps[1]!.sent.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased").length, 0);

    // screenshot: true -> follow-up screenshot fails & marks uncertain, recovery screenshot emits 0 duplicate mouseReleased.
    const p = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, button: "right", screenshot: true });
    await flush();
    timers.advance(SETTLE_MS);
    await assert.rejects(p, /Clicked \(right\).*However, taking the follow-up screenshot on browser:T1 failed .*: do not blindly retry/);
    await assert.rejects(
      computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, button: "right", screenshot: false }),
      /interrupted mid-action/,
    );
    await computer.act("s1", { screen: "browser:T1" });
    assert.equal(cdps[2]!.sent.filter((m) => m.method === "Input.dispatchMouseEvent" && m.params.type === "mouseReleased").length, 0);
  }
});

test("unwrapped FarviewScreen + FarviewView: button mapping, closed-link rejection, and follow-up screenshot uncertain recovery", async () => {
  // (a) inputOf button indices (left=0, middle=1, right=2) on clicking/dragging/recovery up.
  const sz = { width: 100, height: 100, scale: 1 };
  for (const [btn, expected] of [["left", 0], ["middle", 1], ["right", 2]] as const) {
    const clickEvs = clicking({ x: 0.5, y: 0.5 }, btn, false);
    assert.equal((inputOf(clickEvs[1]!, sz) as any).pointer.button, expected, `click down ${btn}`);
    assert.equal((inputOf(clickEvs[2]!, sz) as any).pointer.button, expected, `click up ${btn}`);
    const dragEvs = dragging({ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }, btn);
    assert.equal((inputOf(dragEvs[1]!, sz) as any).pointer.button, expected, `drag down ${btn}`);
    assert.equal((inputOf(dragEvs.at(-1)!, sz) as any).pointer.button, expected, `drag up ${btn}`);
    assert.equal((inputOf({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, button: btn }, sz) as any).pointer.button, expected, `recovery up ${btn}`);
  }

  // Shared loopback Farview mock server (100% unwrapped production FarviewScreen & FarviewView).
  let destroyOnDownConn = -1;
  let hangAfterDownConn = -1;
  let destroyImmediatelyConn = -1;
  let freshFrameAfterInputConn = -1;
  let onServerUp: (() => void) | null = null;
  let onHungFrameReq: (() => void) | null = null;
  const received: any[][] = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    const connIdx = received.length;
    const msgs: any[] = [];
    received.push(msgs);
    if (connIdx === destroyImmediatelyConn) {
      socket.destroy();
      return;
    }
    let sawDown = false;
    let frameCount = 0;
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        msgs.push(msg);
        if (msg.frame) {
          frameCount++;
          if (sawDown && connIdx === hangAfterDownConn) {
            const cb = onHungFrameReq;
            onHungFrameReq = null;
            cb?.();
            continue;
          }
          const picId = connIdx === freshFrameAfterInputConn && frameCount >= 2 ? 99 : connIdx + 1;
          const data = Buffer.from(picture(picId));
          socket.write(`${JSON.stringify({ frame: { seq: frameCount, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`);
          socket.write(data);
        } else if (msg.pointer?.type === "down") {
          sawDown = true;
          if (connIdx === destroyOnDownConn) {
            socket.destroy();
          }
        } else if (msg.pointer?.type === "up" && onServerUp !== null) {
          const cb = onServerUp;
          onServerUp = null;
          cb();
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const screen = new FarviewScreen({ session: "s-fv", port });
  const hub = new ScreenHub();
  hub.add(screen);
  const timers = new FakeTimers();
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });
  try {
    // (a2) Wire verification: unwrapped FarviewScreen sends button=2 on both down and up for right-click.
    await computer.act("s-fv", { screen: screen.id });
    const upReceived = new Promise<void>((r) => { onServerUp = r; });
    await computer.act("s-fv", { screen: screen.id, action: "click", x: 10, y: 10, button: "right", screenshot: false });
    await upReceived;
    const downMsg = received[0]!.find((m) => m.pointer?.type === "down");
    const upMsg = received[0]!.find((m) => m.pointer?.type === "up");
    assert.equal(downMsg?.pointer?.button, 2, "unwrapped Farview right-click down sends button=2");
    assert.equal(upMsg?.pointer?.button, 2, "unwrapped Farview right-click up sends button=2");

    // (b) Real unwrapped FarviewView: after peer closes TCP socket (next() === null, isEnded() === true), input() rejects with /closed/.
    destroyImmediatelyConn = received.length;
    const rawView = await screen.open({ maxWidth: 640, maxHeight: 360, codecs: ["jpeg"] });
    assert.equal(await rawView.next(), null);
    assert.equal(rawView.isEnded?.(), true);
    await assert.rejects(
      rawView.input({ t: "pointer", kind: "up", x: 0.5, y: 0.5, buttons: 0, button: "right" }),
      /closed/,
    );
    destroyImmediatelyConn = -1;

    // (c1) 100% unwrapped FarviewScreen + Computer (screenshot: true, wait: 0): peer destroys socket on pointer down.
    computer.closeAll();
    destroyOnDownConn = received.length;
    await computer.act("s-fv", { screen: screen.id });
    await assert.rejects(
      computer.act("s-fv", { screen: screen.id, action: "drag", from: [10, 10], to: [100, 100], button: "right", screenshot: true, wait: 0 }),
      /Dragged from \(10, 10\) to \(100, 100\)\. However, taking the follow-up screenshot on .* failed .*: do not blindly retry/,
    );
    const connsBeforeRetry = received.length;
    await assert.rejects(
      computer.act("s-fv", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted mid-action/,
    );
    assert.equal(received.length, connsBeforeRetry, "blind retry must not open a new connection");
    destroyOnDownConn = -1;
    await computer.act("s-fv", { screen: screen.id });
    assert.equal(received.length, connsBeforeRetry + 1, "fresh screenshot opens recovery connection");

    // (c2) 100% unwrapped FarviewScreen + Computer (screenshot: true, wait: 0): peer hangs without closing on pointer down.
    computer.closeAll();
    hangAfterDownConn = received.length;
    const preDragShot = await computer.act("s-fv", { screen: screen.id });
    const hungFrameAsked = new Promise<void>((r) => { onHungFrameReq = r; });
    const hangPromise = computer.act("s-fv", { screen: screen.id, action: "drag", from: [10, 10], to: [100, 100], button: "right", screenshot: true, wait: 0 });
    await hungFrameAsked;
    await flush();
    timers.advance(10_000);
    await assert.rejects(
      hangPromise,
      /Dragged from \(10, 10\) to \(100, 100\)\. However, taking the follow-up screenshot on .* showed nothing within 10 s.*do not blindly retry/,
    );
    assert.equal(computer.open().length, 0, "hung view must be closed on freshFrame timeout");
    await assert.rejects(
      computer.act("s-fv", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted mid-action/,
    );
    hangAfterDownConn = -1;
    const connsBeforeRecovery = received.length;
    const recoveredShot = await computer.act("s-fv", { screen: screen.id });
    assert.equal(received.length, connsBeforeRecovery + 1, "recovery screenshot after timeout opens a new connection");
    assert.notDeepEqual(recoveredShot.content[1], preDragShot.content[1], "recovery screenshot must return fresh frame from new connection, not cached pre-drag frame");

    // (c3) 100% unwrapped FarviewScreen + Computer (screenshot: true, wait: 0): live peer returns fresh frame 2 after input (distinct from cached frame 1).
    computer.closeAll();
    freshFrameAfterInputConn = received.length;
    const shot1 = await computer.act("s-fv", { screen: screen.id });
    const shot2 = await computer.act("s-fv", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: true, wait: 0 });
    assert.notDeepEqual(shot2.content[1], shot1.content[1], "post-action screenshot must not return cached pre-action frame");
    assert.deepEqual(shot2.content[1], { type: "image", data: Buffer.from(picture(99)).toString("base64"), mimeType: "image/jpeg" });
    freshFrameAfterInputConn = -1;

    // (c4) 100% unwrapped FarviewScreen + Computer: click(screenshot: false) while peer hangs on down, followed by screenshot -> freshIfDirty triggers freshFrame, times out, and closes hung view.
    computer.closeAll();
    hangAfterDownConn = received.length;
    await computer.act("s-fv", { screen: screen.id });
    await computer.act("s-fv", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false });
    const hungAfterNoShot = new Promise<void>((r) => { onHungFrameReq = r; });
    const shotAfterClick = computer.act("s-fv", { screen: screen.id });
    await hungAfterNoShot;
    await flush();
    timers.advance(10_000);
    await assert.rejects(shotAfterClick, /showed nothing within 10 s/);
    assert.equal(computer.open().length, 0, "hung view closed after freshIfDirty screenshot timeout");
    hangAfterDownConn = -1;
  } finally {
    computer.closeAll();
    screen.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("concurrent clicks after Pat leaves with pending up navigating /a -> /b both refuse with 0 click events on /b", async () => {
  const source = new FakeSource("browser:T1", "browser");
  source.url = "https://example.com/a";
  const { computer, hub } = setup(source);
  await computer.act("s1", { screen: "browser:T1" });
  // Create a pending pointer-up on /a.
  source.views[0]!.failAt = 2;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );
  // Pat controls screen while screenshot runs (so screenshot stays read-only and does NOT drain pending up), then Pat leaves.
  const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  await computer.act("s1", { screen: "browser:T1" });
  leavePat();

  // When the pending up is drained, it navigates /a -> /b.
  const origOpen = source.open.bind(source);
  const attachNav = (v: FakeView) => {
    v.onInput = (ev) => {
      if (ev.t === "pointer" && ev.kind === "up") source.url = "https://example.com/b";
    };
  };
  attachNav(source.views.at(-1)!);
  source.open = async (opts) => {
    const v = (await origOpen(opts)) as FakeView;
    attachNav(v);
    return v;
  };
  const beforeCount = source.views.length;
  const viewsAtStart = source.views.at(-1)!;
  viewsAtStart.inputs = [];

  // Two concurrent clicks: BOTH must refuse and emit 0 click-down events on /b!
  const [r1, r2] = await Promise.allSettled([
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    computer.act("s1", { screen: "browser:T1", action: "click", x: 20, y: 20, screenshot: false }),
  ]);
  assert.equal(r1.status, "rejected", "first concurrent click must refuse");
  assert.equal(r2.status, "rejected", "second concurrent click must refuse");
  const allSent = [viewsAtStart, ...source.views.slice(beforeCount)].flatMap((v) => v.inputs);
  assert.equal(allSent.filter((e) => e.t === "pointer" && e.kind === "down").length, 0, "0 click events may be sent on /b");
  assert.equal(allSent.filter((e) => e.t === "pointer" && e.kind === "up").length, 1, "pending up drained exactly once");
});

test("in-flight #openView during concurrent recovery drain: Session B screenshot discards pre-release frame and returns post-release frame; Session B click refuses with 0 events", async () => {
  const runCrossSession = async (modeB: "screenshot" | "click") => {
    const source = new FakeSource("browser:T1", "browser");
    source.url = "https://example.com/same";
    const { computer } = setup(source);

    // Session A seeds a pending pointer-up on browser:T1.
    await computer.act("sA", { screen: "browser:T1" });
    source.views[0]!.failAt = 2;
    await assert.rejects(
      computer.act("sA", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted after sending 2 of 3/,
    );

    // Pause Session B's source.open with pre-release frame 2 while Session A drains pending up and opens post-release frame 3.
    let releaseBOpen!: () => void;
    const bOpenGate = new Promise<void>((r) => { releaseBOpen = r; });
    let bOpenStarted!: () => void;
    const bOpenEntered = new Promise<void>((r) => { bOpenStarted = r; });
    let releasedUp = false;
    let pausedB = false;
    const origOpen = source.open.bind(source);
    source.open = async (opts) => {
      if (!pausedB) {
        pausedB = true;
        bOpenStarted();
        const staleView = new FakeView();
        staleView.show(2); // pre-release frame 2
        source.views.push(staleView);
        await bOpenGate;
        return staleView;
      }
      const v = (await origOpen(opts)) as FakeView;
      v.show(releasedUp ? 3 : 2);
      v.onInput = (ev) => {
        if (ev.t === "pointer" && ev.kind === "up") releasedUp = true;
      };
      return v;
    };

    const pB = modeB === "screenshot"
      ? computer.act("sB", { screen: "browser:T1" })
      : computer.act("sB", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
    await bOpenEntered;

    // Session A runs recovery screenshot: drains up (setting releasedUp = true), reopens fresh post-release view (frame 3).
    const rA = await computer.act("sA", { screen: "browser:T1" });
    assert.deepEqual(rA.content[1], { type: "image", data: Buffer.from(picture(3)).toString("base64"), mimeType: "image/jpeg" });

    // Now let Session B's paused pre-release open resolve.
    releaseBOpen();
    if (modeB === "screenshot") {
      const rB = await pB;
      assert.deepEqual(rB.content[1], { type: "image", data: Buffer.from(picture(3)).toString("base64"), mimeType: "image/jpeg" }, "Session B must discard pre-release frame 2 and return post-release frame 3");
    } else {
      await assert.rejects(pB, /Released stuck input on browser:T1/);
      const clickDowns = source.views.slice(1).flatMap((v) => v.inputs).filter((e) => e.t === "pointer" && e.kind === "down");
      assert.equal(clickDowns.length, 0, "Session B click must send 0 click events");
    }
  };

  await runCrossSession("screenshot");
  await runCrossSession("click");
});

test("immediate end-of-stream (next() null or rejecting) refuses after exactly 1 source.open", async () => {
  for (const mode of ["null", "reject"] as const) {
    let opens = 0;
    const source: ScreenSource = {
      id: "browser:eof",
      kind: "browser",
      title: () => "EOF",
      size: () => ({ width: 640, height: 360 }),
      open: async () => {
        opens++;
        return {
          next: () => (mode === "null" ? Promise.resolve(null) : Promise.reject(new Error("stream broke"))),
          keyframe: () => {},
          input: async () => {},
          close: () => {},
        };
      },
    };
    const hub = new ScreenHub();
    hub.add(source);
    const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers: new FakeTimers() });
    await assert.rejects(computer.act("s1", { screen: "browser:eof" }), /went away/);
    assert.equal(opens, 1, `source.open must be called exactly once when next() returns ${mode}`);
  }
});

test("direct same-ID hub.add(source2) clears humanControlState, #recoveryEpoch, and #pendingReleases", async () => {
  const source1 = new FakeSource("browser:T1", "browser");
  const { computer, hub } = setup(source1);
  // Seed human control, recovery epoch, and pending release on source1.
  const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
  leavePat();
  assert.deepEqual(hub.humanControlState("browser:T1"), { gen: 1, by: "Pat" });

  await computer.act("s1", { screen: "browser:T1" });
  source1.views[0]!.failAt = 2;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );
  // Drain once to bump #recoveryEpoch for browser:T1, then seed another pending release.
  await computer.act("s1", { screen: "browser:T1" });
  source1.views.at(-1)!.failAt = 2;
  await assert.rejects(
    computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
    /interrupted after sending 2 of 3/,
  );

  // Directly replace source1 under the same ID without removing source1 first.
  const source2 = new FakeSource("browser:T1", "browser");
  hub.add(source2);
  assert.deepEqual(hub.humanControlState("browser:T1"), { gen: 0, by: "" }, "humanControlState cleared on direct replacement");

  // Recovery screenshot on source2 must NOT emit source1's stale pending up.
  await computer.act("s1", { screen: "browser:T1" });
  assert.equal(source2.views.length, 1, "single clean open on source2 (no recovery reopen)");
  assert.equal(source2.views[0]!.inputs.length, 0, "stale pending releases from source1 must not be sent to source2");
  await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
  assert.equal(source2.views[0]!.inputs.filter((e) => e.t === "pointer" && e.kind === "down").length, 1);
});

test("same-ID source replacement aborts pending first click and mid-action click on source1 without polluting source2", async () => {
  // (a) Pending first click (first = null), Pat takes control & leaves, hub.add(source2), then deliver source1 frame -> 0 events on source1/source2, source1 view closed.
  {
    const source1 = new FakeSource("browser:T1", "browser");
    source1.first = null;
    const { computer, hub } = setup(source1);
    const pendingClick = computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
    await flush();
    const leavePat = hub.join("browser:T1", { name: "Pat", control: true, tell: () => {} });
    leavePat();
    const source2 = new FakeSource("browser:T1", "browser");
    hub.add(source2);
    source1.views[0]!.show(1);
    await assert.rejects(pendingClick, /went away/);
    assert.equal(source1.views[0]!.inputs.length, 0, "0 events sent to replaced source1");
    assert.equal(source1.views[0]!.closed, true, "replaced source1 view closed");
    assert.equal(source2.views.length, 0, "0 events sent to source2");
  }

  // (b) Mid-action replacement right after move (event 1 of 3) on source1 -> down/up never sent to source1, source2 has no stale pendingReleases or pixelObs.
  {
    const source1 = new FakeSource("browser:T1", "browser");
    const { computer, hub } = setup(source1);
    await computer.act("s1", { screen: "browser:T1" });
    const source2 = new FakeSource("browser:T1", "browser");
    source1.views[0]!.onInput = (ev) => {
      if (ev.t === "pointer" && ev.kind === "move") hub.add(source2);
    };
    await assert.rejects(
      computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted after sending 1 of 3|went away/,
    );
    assert.equal(source1.views[0]!.inputs.filter((e) => e.t === "pointer" && (e.kind === "down" || e.kind === "up")).length, 0, "down/up must never be sent to replaced source1");
    assert.equal(source1.views[0]!.closed, true, "source1 view closed on replacement");
    // source2 must have no stale uncertain obs or pending releases: direct click (fail-open) works cleanly.
    await computer.act("s1", { screen: "browser:T1", action: "click", x: 10, y: 10, screenshot: false });
    assert.equal(source2.views.length, 1);
    assert.equal(source2.views[0]!.inputs.filter((e) => e.t === "pointer" && e.kind === "down").length, 1);
  }
});

test("unwrapped Farview: batched frame2(/a) + page(/b) + changed(3) binds frame2 to /a and fetches frame3(/b) or refuses on timeout", async () => {
  const runCase = async (replyFrame3: boolean) => {
    let frameReqs = 0;
    let onFrame3Req: (() => void) | null = null;
    const server = createServer((socket) => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.frame) {
            frameReqs++;
            if (frameReqs === 1) {
              const data = Buffer.from(picture(1));
              socket.write(Buffer.concat([
                Buffer.from(`${JSON.stringify({ page: { url: "https://example.com/a", title: "A" } })}\n`),
                Buffer.from(`${JSON.stringify({ frame: { seq: 1, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
                data,
              ]));
            } else if (frameReqs === 2) {
              // Single TCP write: frame 2 (page A) + page B + changed: 3.
              const data = Buffer.from(picture(2));
              socket.write(Buffer.concat([
                Buffer.from(`${JSON.stringify({ frame: { seq: 2, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
                data,
                Buffer.from(`${JSON.stringify({ page: { url: "https://example.com/b", title: "B" } })}\n`),
                Buffer.from(`${JSON.stringify({ changed: 3 })}\n`),
              ]));
            } else if (frameReqs === 3) {
              const cb = onFrame3Req;
              onFrame3Req = null;
              cb?.();
              if (replyFrame3) {
                const data = Buffer.from(picture(3));
                socket.write(Buffer.concat([
                  Buffer.from(`${JSON.stringify({ frame: { seq: 3, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
                  data,
                ]));
              }
            }
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const screen = new FarviewScreen({ session: "s-batch", port });
    const hub = new ScreenHub();
    hub.add(screen);
    const timers = new FakeTimers();
    const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });
    try {
      await computer.act("s-batch", { screen: screen.id });
      const frame3Asked = new Promise<void>((r) => { onFrame3Req = r; });
      const clickPromise = computer.act("s-batch", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: true, wait: 0 });
      await frame3Asked;
      assert.equal(frameReqs, 3, "frame request #3 must be issued after changed: 3");
      if (replyFrame3) {
        const res = await clickPromise;
        assert.deepEqual(res.content[1], { type: "image", data: Buffer.from(picture(3)).toString("base64"), mimeType: "image/jpeg" }, "must return JPEG 3 for /b, not JPEG 2 from /a");
        // Next click on /b passes preflight!
        await computer.act("s-batch", { screen: screen.id, action: "click", x: 20, y: 20, screenshot: false });
      } else {
        await flush();
        timers.advance(10_000);
        await assert.rejects(
          clickPromise,
          /has not shown a frame for https:\/\/example\.com\/b/,
        );
        await assert.rejects(
          computer.act("s-batch", { screen: screen.id, action: "click", x: 20, y: 20, screenshot: false }),
          /interrupted mid-action/,
        );
      }
    } finally {
      computer.closeAll();
      screen.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  };

  await runCase(true);
  await runCase(false);
});

test("unwrapped Farview: empty (bytes: 0) screenshots are rejected without clearing uncertain until a non-empty JPEG arrives", async () => {
  let emptyMode = false;
  let seq = 0;
  const server = createServer((socket) => {
    socket.on("error", () => {});
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.frame) {
          seq++;
          if (emptyMode) {
            socket.write(`${JSON.stringify({ frame: { seq, width: 640, height: 360, format: "jpeg", bytes: 0 } })}\n`);
          } else {
            const data = Buffer.from(picture(seq));
            socket.write(Buffer.concat([
              Buffer.from(`${JSON.stringify({ frame: { seq, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
              data,
            ]));
          }
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const screen = new FarviewScreen({ session: "s-empty", port });
  const hub = new ScreenHub();
  hub.add(screen);
  const timers = new FakeTimers();
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });
  try {
    await computer.act("s-empty", { screen: screen.id });
    emptyMode = true;
    await assert.rejects(
      computer.act("s-empty", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: true, wait: 0 }),
      /Clicked .* However, taking the follow-up screenshot .* returned an empty screenshot.*do not blindly retry/,
    );
    await assert.rejects(
      computer.act("s-empty", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted mid-action/,
    );
    // Recovery screenshot also receiving bytes: 0 must refuse WITHOUT clearing uncertain!
    await assert.rejects(
      computer.act("s-empty", { screen: screen.id }),
      /returned an empty screenshot/,
    );
    await assert.rejects(
      computer.act("s-empty", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false }),
      /interrupted mid-action/,
    );
    // Once server returns a non-empty JPEG, recovery screenshot succeeds and unblocks next click.
    emptyMode = false;
    await computer.act("s-empty", { screen: screen.id });
    await computer.act("s-empty", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: false });
  } finally {
    computer.closeAll();
    screen.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("unwrapped Farview: split-frame with watch socket announcing /b mid-frame2(/a) still binds frame2 to /a and returns frame3(/b)", async () => {
  let watchSock: import("node:net").Socket | null = null;
  let watchConnected!: () => void;
  const watchReady = new Promise<void>((r) => { watchConnected = r; });
  let frameReqs = 0;
  let onFrame2HalfWritten!: () => void;
  const frame2HalfWritten = new Promise<void>((r) => { onFrame2HalfWritten = r; });
  let viewSock: import("node:net").Socket | null = null;
  const jpeg2 = Buffer.from(picture(2));
  const half = Math.max(1, Math.floor(jpeg2.length / 2));
  let connCount = 0;

  const server = createServer((socket) => {
    socket.on("error", () => {});
    const idx = connCount++;
    if (idx === 0) {
      watchSock = socket;
      watchConnected();
      return;
    }
    viewSock = socket;
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.frame) {
          frameReqs++;
          if (frameReqs === 1) {
            const data = Buffer.from(picture(1));
            socket.write(Buffer.concat([
              Buffer.from(`${JSON.stringify({ page: { url: "https://example.com/a", title: "A" } })}\n`),
              Buffer.from(`${JSON.stringify({ frame: { seq: 1, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
              data,
            ]));
          } else if (frameReqs === 2) {
            // Write frame 2 header + first half of JPEG 2 bytes only.
            socket.write(Buffer.concat([
              Buffer.from(`${JSON.stringify({ frame: { seq: 2, width: 640, height: 360, format: "jpeg", bytes: jpeg2.length } })}\n`),
              jpeg2.subarray(0, half),
            ]), () => onFrame2HalfWritten());
          } else if (frameReqs === 3) {
            const data = Buffer.from(picture(3));
            socket.write(Buffer.concat([
              Buffer.from(`${JSON.stringify({ frame: { seq: 3, width: 640, height: 360, format: "jpeg", bytes: data.length } })}\n`),
              data,
            ]));
          }
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const screen = new FarviewScreen({ session: "s-split", port });
  const hub = new ScreenHub();
  hub.add(screen);
  const timers = new FakeTimers();
  const computer = new Computer({ hub, name: (s) => `agent: ${s}`, base: () => "https://still.fail/w/W/s/S", timers });
  try {
    screen.watch();
    await watchReady;
    await computer.act("s-split", { screen: screen.id });

    let onPageB!: () => void;
    const sawPageB = new Promise<void>((r) => { onPageB = r; });
    screen.changed = () => {
      if (screen.address() === "https://example.com/b") onPageB();
    };

    const clickPromise = computer.act("s-split", { screen: screen.id, action: "click", x: 10, y: 10, screenshot: true, wait: 0 });
    await frame2HalfWritten;

    // Watch socket announces navigation to /b while view socket is mid-frame2.
    watchSock!.write(`${JSON.stringify({ page: { url: "https://example.com/b", title: "B" } })}\n`);
    await sawPageB;

    // Now finish frame 2's second half + view-socket page(/b) + changed: 3.
    viewSock!.write(Buffer.concat([
      jpeg2.subarray(half),
      Buffer.from(`${JSON.stringify({ page: { url: "https://example.com/b", title: "B" } })}\n`),
      Buffer.from(`${JSON.stringify({ changed: 3 })}\n`),
    ]));

    const res = await clickPromise;
    assert.equal(frameReqs, 3, "frame 3 must be requested after split frame 2");
    assert.deepEqual(res.content[1], { type: "image", data: Buffer.from(picture(3)).toString("base64"), mimeType: "image/jpeg" }, "must return JPEG 3 for /b, not JPEG 2 from /a");
    // Subsequent click on /b passes preflight.
    await computer.act("s-split", { screen: screen.id, action: "click", x: 20, y: 20, screenshot: false });
  } finally {
    computer.closeAll();
    screen.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
