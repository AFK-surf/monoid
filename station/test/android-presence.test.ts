// A device's presence on adb (AndroidScreens): what is kept of a device that is away for the moment, and for how long, what the
// first look at the list waits for, and what keeps its tracking going. Nothing here waits on the wall: the clock, `adb
// track-devices` and the looks at devices are made by the tests, and promises settle by being awaited.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Events as EventStreams } from "../src/api/events.ts";
import type { Viewer } from "../src/mesh/credential.ts";
import { ScreenHub, ScreenRefused } from "../src/screens/hub.ts";
import { type Adb, AndroidScreen, AndroidScreens, type AndroidSeen, FIRST_LOOK_MOST, FOLLOWED_FOR, FOLLOW_AGAIN, GONE_AFTER, type ScreenLink, TOLD_MOST, androidSeen } from "../src/screens/android.ts";
import { WAITING_TOLD, waitingOf } from "../src/screens/android-waiting.ts";
import { type ScreenSource, type Screens, makeScreens } from "../src/screens/source.ts";
import { wall } from "../src/ops/fibers.ts";
import { tellScreens } from "../src/services.ts";

/// A clock moved by hand: deadlines due as it is advanced run in order, each as its time came.
class Clock {
  now_ = 1_000_000;
  #due: { at: number; f: () => void; on: boolean }[] = [];
  now = () => this.now_;
  after = (ms: number, f: () => void) => {
    const d = { at: this.now_ + ms, f, on: true };
    this.#due.push(d);
    return () => void (d.on = false);
  };
  /// How many deadlines are set and not called off.
  pending = () => this.#due.filter((d) => d.on).length;
  async advance(ms: number) {
    const to = this.now_ + ms;
    for (;;) {
      const next = this.#due.filter((d) => d.on && d.at <= to).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      next.on = false;
      this.now_ = next.at;
      next.f();
      await flush();
    }
    this.now_ = to;
    await flush();
  }
}

/// Every promise there is to settle, settled (the fakes here answer at once).
async function flush() {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

/// Whether `p` has settled by now.
async function done(p: Promise<unknown>): Promise<boolean> {
  let ended = false;
  void p.then(() => (ended = true));
  await flush();
  return ended;
}

/// An `adb track-devices` that says what a test says; kills like a process (`close` follows).
function child() {
  const c = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; killed: boolean; kill(): void };
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => {
    c.killed = true;
    queueMicrotask(() => c.emit("close", 0));
  };
  return c;
}

/// One list as adb says it: `<length><lines>`.
const list = (...devices: (string | [string, string])[]) => {
  const lines = devices.map((d) => (typeof d === "string" ? `${d}\tdevice product:x\n` : `${d[0]}\t${d[1]}\n`)).join("");
  return lines.length.toString(16).padStart(4, "0") + lines;
};

const size = { width: 1000, height: 2000 };
const emulator = "emulator-5554";
const id = "android:emulator-5554";

function setup(o: { hub?: ScreenHub; adb?: () => string | null; ids?: Record<string, string>; push?: (serial: string, signal?: AbortSignal) => Promise<void>; before?: (serial: string) => Promise<void>; kill?: (serial: string) => Promise<void>; seen?: AndroidSeen } = {}) {
  const clock = new Clock();
  const children: ReturnType<typeof child>[] = [];
  const inner = o.hub ?? makeScreens();
  const events: string[] = [];
  const changes: number[] = [];
  // (what the hub does as a screen goes: its removal, told before the views are)
  const screens: Screens & { changed(): void } = {
    get: (screen) => inner.get(screen),
    list: () => inner.list(),
    watch: (listener) => inner.watch(listener),
    changed: () => inner.changed(),
    add: (source: ScreenSource) => {
      const remove = inner.add(source);
      return () => (events.push(`removed ${source.id}`), remove());
    },
  };
  inner.watch(() => changes.push(clock.now()));
  const calls: string[][] = [];
  const looks: string[] = [];
  const made: AndroidScreen[] = [];
  const stub = (serial: string): Adb => ({
    run: async (args, limits) => {
      calls.push([serial, ...args]);
      if (args[0] === "emu") {
        events.push("emu kill");
        await o.kill?.(serial);
      }
      if (args[0] === "push") await o.push?.(serial, limits?.signal);
      return args[0] === "forward" ? String(port) : "";
    },
    shell: () => fakeProgram(),
  });
  let port = 0;
  const androids = new AndroidScreens({
    screens,
    adb: o.adb ?? (() => "adb"),
    file: "/scrcpy-server",
    ...(o.seen ? { seen: o.seen } : {}),
    timer: clock,
    stopping: () => (events.push("stopping"), o.hub?.close()),
    follow: () => {
      const c = child();
      children.push(c);
      return c as never;
    },
    look: async (_path: string, serial: string, link: (id: string) => ScreenLink) => {
      looks.push(serial);
      // (the device the serial is as it is asked, whatever it is by the answer)
      const screenId = o.ids?.[serial] ?? `android:${serial}`;
      await o.before?.(serial);
      const screen = new AndroidScreen({ id: screenId, title: `title ${serial}`, size, panels: [], adb: stub(serial), ...link(screenId), emulator: { since: 1 } });
      const gone = screen.gone.bind(screen);
      screen.gone = () => (events.push(`gone ${screenId}`), gone());
      made.push(screen);
      return screen;
    },
  });
  const say = (c: ReturnType<typeof child>, ...devices: (string | [string, string])[]) => c.stdout.emit("data", list(...devices));
  return { clock, children, screens, androids, events, changes, calls, looks, made, say, listen: (p: number) => (port = p) };
}

/// What scrcpy's program is to a view: a process that says nothing and ends when it is killed.
function fakeProgram() {
  const c = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.kill = () => {};
  return c as never;
}

test("no adb on the machine: the list and a view's opening wait for nothing", async () => {
  const t = setup({ adb: () => null });
  assert.equal(await done(t.androids.refresh()), true);
  assert.equal(await done(t.androids.ready(id)), true);
  assert.deepEqual(t.screens.list(), []);
  assert.equal(t.children.length, 0);
  t.androids.close();
});

test("a cold start: the list waits for the first list of devices, then has them", async () => {
  const t = setup();
  const refreshed = t.androids.refresh();
  assert.equal(await done(refreshed), false);
  await t.clock.advance(1_000);
  t.say(t.children[0]!, emulator);
  assert.equal(await done(refreshed), true);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  t.androids.close();
});

test("a cold start with adb silent: the list waits exactly FIRST_LOOK_MOST", async () => {
  const t = setup();
  const refreshed = t.androids.refresh();
  await t.clock.advance(FIRST_LOOK_MOST - 1);
  assert.equal(await done(refreshed), false);
  await t.clock.advance(1);
  assert.equal(await done(refreshed), true);
  assert.deepEqual(t.screens.list(), []);
  t.androids.close();
});

test("lines adb says that are no list are dropped; the lists after them are read", async () => {
  const t = setup();
  t.androids.start();
  const c = t.children[0]!;
  c.stdout.emit("data", "* daemon not running; starting now at tcp:5037\n* daemon started successfully\n");
  c.stdout.emit("data", "0015emulator-5554\tdevice\n");
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  // (`0a* ` is no length of 10)
  c.stdout.emit("data", "0a* a stray line\n");
  t.say(c, emulator, "R5CT10ABCDE");
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), [id, "android:R5CT10ABCDE"]);
  t.androids.close();
});

for (const [name, away] of [["gone from adb's list", (t: ReturnType<typeof setup>) => t.say(t.children[0]!)], ["offline", (t: ReturnType<typeof setup>) => t.say(t.children[0]!, [emulator, "offline"])]] as const) {
  test(`a device ${name} for a moment keeps its screen, its source and its views`, async () => {
    const t = setup();
    t.androids.start();
    t.say(t.children[0]!, emulator);
    await flush();
    const source = t.screens.get(id)!;
    away(t);
    await t.clock.advance(GONE_AFTER - 1);
    assert.equal(t.screens.get(id), source);
    assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
    t.say(t.children[0]!, emulator);
    // (not back until its look says it is the same device)
    await flush();
    await t.clock.advance(GONE_AFTER * 3);
    assert.equal(t.screens.get(id), source);
    assert.deepEqual(t.events, []);
    t.androids.close();
  });
}

test("a device away for its whole grace is let go of at its end: out of the list first, then its views told", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await t.clock.advance(GONE_AFTER - 1);
  assert.deepEqual(t.events, []);
  await t.clock.advance(1);
  assert.equal(t.screens.get(id), undefined);
  assert.deepEqual(t.events, [`removed ${id}`, `gone ${id}`]);
  t.androids.close();
});

test("adb's tracking ending is no device gone: it is started again, and the devices are as they were", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)!;
  t.children[0]!.emit("close", 1);
  await t.clock.advance(FOLLOW_AGAIN);
  assert.equal(t.children.length, 2);
  assert.equal(t.screens.get(id), source);
  // (its new run says nothing at first, then the device)
  t.children[1]!.stdout.emit("data", "0000");
  await flush();
  assert.equal(t.screens.get(id), source);
  t.say(t.children[1]!, emulator);
  await flush();
  await t.clock.advance(GONE_AFTER * 2);
  assert.equal(t.screens.get(id), source);
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("adb's tracking that does not come back: the devices are let go of when their grace is over, with no word of adb", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.children[0]!.emit("close", 1);
  await t.clock.advance(GONE_AFTER - 1);
  assert.notEqual(t.screens.get(id), undefined);
  await t.clock.advance(1);
  assert.equal(t.screens.get(id), undefined);
  t.androids.close();
});

test("a phone back under a new serial (Wi-Fi's port changed) is the same screen, its commands going to the new serial", async () => {
  const t = setup({ ids: { "192.168.1.20:5555": "android:SER", "192.168.1.20:41234": "android:SER" } });
  t.androids.start();
  t.say(t.children[0]!, "192.168.1.20:5555");
  await flush();
  const source = t.screens.get("android:SER")!;
  t.say(t.children[0]!);
  await t.clock.advance(1_000);
  t.say(t.children[0]!, "192.168.1.20:41234");
  await flush();
  assert.equal(t.screens.get("android:SER"), source);
  assert.deepEqual(t.screens.list().length, 1);
  await (source as AndroidScreen).volume();
  assert.equal(t.calls.at(-1)![0], "192.168.1.20:41234");
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("a phone on USB and Wi-Fi is one screen; the USB cable out, the screen stays on the Wi-Fi serial", async () => {
  const t = setup({ ids: { USB: "android:SER", "192.168.1.20:5555": "android:SER" } });
  t.androids.start();
  t.say(t.children[0]!, "USB", "192.168.1.20:5555");
  await flush();
  const source = t.screens.get("android:SER")!;
  assert.equal(t.screens.list().length, 1);
  t.say(t.children[0]!, "192.168.1.20:5555");
  await flush();
  assert.equal(t.screens.get("android:SER"), source);
  await (source as AndroidScreen).volume();
  assert.equal(t.calls.at(-1)![0], "192.168.1.20:5555");
  await t.clock.advance(GONE_AFTER * 2);
  assert.equal(t.screens.get("android:SER"), source);
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("an emulator closed through its screen leaves the list at once", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)! as AndroidScreen;
  await source.discard!();
  assert.equal(t.screens.get(id), undefined);
  // (out of the list and its views told it is gone before the emulator is killed: its capture ending with it is no end to open again)
  assert.deepEqual(t.events, [`removed ${id}`, `gone ${id}`, "emu kill"]);
  t.androids.close();
});

test("following stops for a machine that never had a device, and starts again as it is asked", async () => {
  const t = setup();
  void t.androids.refresh();
  await flush();
  assert.equal(t.children.length, 1);
  await t.clock.advance(FOLLOWED_FOR);
  assert.equal(t.children[0]!.killed, true);
  await t.clock.advance(FOLLOW_AGAIN * 4);
  assert.equal(t.children.length, 1);
  void t.androids.refresh();
  await flush();
  assert.equal(t.children.length, 2);
  t.androids.close();
});

test("a device listed by the process before: following is never let go of, so a phone plugged in long after is listed", async () => {
  let kept = 0;
  // Never one before: let go of after a while, and a device plugged in then is not heard of.
  const fresh = setup({ seen: { before: false, keep: () => void kept++ } });
  fresh.androids.told();
  await fresh.clock.advance(FOLLOWED_FOR);
  assert.equal(fresh.children[0]!.killed, true);
  assert.equal(kept, 0);
  // Asked again, one is listed: said once to the process after.
  void fresh.androids.refresh();
  fresh.say(fresh.children[1]!, emulator);
  await flush();
  fresh.say(fresh.children[1]!, emulator, "R5CT1");
  await flush();
  assert.equal(kept, 1);
  fresh.androids.close();
  // The process after (the station updated, the phone unplugged meanwhile): it follows as members are told, for good.
  const t = setup({ seen: { before: true, keep: () => void kept++ } });
  t.androids.told();
  t.say(t.children[0]!);
  await t.clock.advance(FOLLOWED_FOR * 3);
  assert.equal(t.children[0]!.killed, false);
  t.say(t.children[0]!, "R5CT1");
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), ["android:R5CT1"]);
  assert.equal(kept, 1);
  t.androids.close();
});

test("that a device was listed is kept in the station's data", async () => {
  const data = mkdtempSync(join(tmpdir(), "android-seen-"));
  try {
    const first = androidSeen(data);
    assert.equal(first.before, false);
    await first.keep();
    assert.equal(androidSeen(data).before, true);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("the screens told to members begin the following where there is none, and never prolong one", async () => {
  const t = setup();
  // Never asked for: who is told the list asks no more, so the following begins with it, and a device is a change to tell.
  assert.equal(t.androids.told(), undefined);
  assert.equal(t.children.length, 1);
  t.androids.told();
  assert.equal(t.children.length, 1);
  // Told again as it goes on: it ends when it would have.
  await t.clock.advance(FOLLOWED_FOR - 1);
  t.androids.told();
  await t.clock.advance(1);
  assert.equal(t.children[0]!.killed, true);
  // At rest: begun again, and a device it then has is told.
  t.androids.told();
  assert.equal(t.children.length, 2);
  const before = t.changes.length;
  t.say(t.children[1]!, emulator);
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  assert.ok(t.changes.length > before);
  // Its tracking ended, to be started again in a while: it goes on, not begun beside that.
  t.children[1]!.emit("close", 1);
  t.androids.told();
  assert.equal(t.children.length, 2);
  await t.clock.advance(FOLLOW_AGAIN);
  assert.equal(t.children.length, 3);
  t.androids.close();
  t.androids.told();
  assert.equal(t.children.length, 3);
});

/// The devices followed once, none there, and let go of as nobody asked for them: `track-devices` was told to end and has
/// not yet (`ends`: it does).
async function ending() {
  const t = setup();
  t.androids.told();
  t.say(t.children[0]!);
  t.children[0]!.kill = () => {};
  await t.clock.advance(FOLLOWED_FOR);
  return { ...t, ends: async () => (t.children[0]!.emit("close", 0), await flush()) };
}

test("the screens told as the following is just ending: another begins at once, which the end of the one before does nothing to", async () => {
  const t = await ending();
  t.androids.told();
  assert.equal(t.children.length, 2);
  const first = t.androids.first(new AbortController().signal);
  assert.notEqual(first, null);
  await t.ends();
  // (still waited for, and followed: not begun again)
  assert.equal(await done(first!), false);
  await t.clock.advance(FOLLOW_AGAIN - 1);
  assert.equal(t.children.length, 2);
  t.say(t.children[1]!, emulator);
  assert.equal(await done(first!), true);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  // Nor a word of the one before.
  t.say(t.children[0]!);
  await t.clock.advance(FOLLOW_AGAIN + GONE_AFTER);
  assert.deepEqual([t.children.length, t.events], [2, []]);
  t.androids.close();
});

for (const [name, ask] of [["the list is asked for", (t: ReturnType<typeof setup>) => t.androids.refresh()], ["a view opens", (t: ReturnType<typeof setup>) => t.androids.ready(id)]] as const) {
  for (const late of [false, true]) {
    test(`${name} as the following is just ending: it waits for the first look of another, the end of the one before told ${late ? "after" : "before"} it`, async () => {
      const t = await ending();
      const asked = ask(t);
      assert.equal(t.children.length, 2);
      if (!late) await t.ends();
      assert.equal(await done(asked), false);
      t.say(t.children[1]!, emulator);
      assert.equal(await done(asked), true);
      const source = t.screens.get(id);
      assert.notEqual(source, undefined);
      if (late) await t.ends();
      // (the device is still on adb: it is asked by its serial)
      assert.notEqual(await (source as AndroidScreen).setVolume(1).catch((e: Error) => e.message), "the device is not on adb for the moment");
      await t.clock.advance(GONE_AFTER);
      assert.equal(t.children.length, 2);
      assert.equal(t.screens.get(id), source);
      t.androids.close();
    });
  }
}

test("adb gone from the machine for a moment (updated): what was followed is followed again once it is there, with nobody asking", async () => {
  let adb: string | null = "adb";
  const t = setup({ adb: () => adb });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id);
  adb = null;
  t.children[0]!.emit("close", 1);
  await t.clock.advance(FOLLOW_AGAIN);
  assert.equal(t.children.length, 1);
  // (asked meanwhile: the same)
  assert.equal(await done(t.androids.refresh()), true);
  adb = "adb";
  await t.clock.advance(FOLLOW_AGAIN);
  assert.equal(t.children.length, 2);
  t.say(t.children[1]!, emulator);
  await flush();
  await t.clock.advance(GONE_AFTER);
  assert.equal(t.screens.get(id), source);
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("the screens told with no adb on the machine: nothing is followed, nobody is told of a change, and no deadline is set or moved", async () => {
  const t = setup({ adb: () => null });
  for (let i = 0; i < 3; i++) t.androids.told();
  await flush();
  assert.deepEqual([t.children.length, t.changes.length, t.clock.pending()], [0, 0, 0]);
  // Asked for once: that ask's rest comes when it would have, whatever is told meanwhile.
  await t.androids.refresh();
  await t.clock.advance(FOLLOWED_FOR - 1);
  t.androids.told();
  assert.equal(t.clock.pending(), 1);
  await t.clock.advance(1);
  assert.equal(t.clock.pending(), 0);
  t.androids.close();
});

/// The station's screens as it tells them (`tellScreens`), the devices on adb among them, to one who follows it: `lists` the
/// ids of each list told, in order.
async function telling(o: Omit<NonNullable<Parameters<typeof setup>[0]>, "hub"> = {}) {
  const hub = new ScreenHub();
  const t = setup({ ...o, hub });
  hub.teller(t.androids);
  const viewer: Viewer = { sub: "u", email: "a@example.com", name: "A", role: "member", workspace: "ws", home: true, device: "d" };
  const streams = new EventStreams({
    readers: { read: async () => '{"rows":[]}' } as never,
    said: () => [], subscribe: () => () => {}, host: async () => ({}) as never, jobLog: () => null, logNow: async () => null, sessionExists: () => false,
    workspaces: () => [{ workspace: "ws", home: true }],
    resumed: () => hub.told(),
  });
  const lists: string[][] = [];
  /// Follows the station (from `since`): what it is told goes to `lists`; `ids` and `names` of all it is told.
  const follow = async (since?: string) => {
    const body = (await streams.open(viewer, "en", false, [], [], ...(since === undefined ? [] : [since]))).body as AsyncIterableIterator<Buffer>;
    const ids: string[] = [], names: string[] = [];
    void (async () => {
      for await (const chunk of body) {
        for (const block of chunk.toString().split("\n\n")) {
          const at = /^id: (.+)$/m.exec(block)?.[1], name = /^event: (.+)$/m.exec(block)?.[1];
          if (at !== undefined) ids.push(at);
          if (name !== undefined) names.push(name);
          if (name === "screens") lists.push(JSON.parse(/^data: (.*)$/m.exec(block)![1]!).screens.map((s: { id: string }) => s.id));
        }
      }
    })();
    await flush();
    return { ids, names, leave: () => body.return!() };
  };
  const off = tellScreens(streams, hub, { sessionWs: () => null, getSession: () => null } as never);
  const one = await follow();
  /// Another screen of the station's comes: a change of the hub's that is not adb's. Its return lets go of it.
  const tab = (name: string) => hub.add({ id: name, kind: "browser", title: () => name, size: () => size, access: () => ({ capture: true, control: true }), open: async () => { throw new Error("not opened here"); } } as unknown as ScreenSource);
  return { ...t, hub, streams, lists, follow, one, off, tab, end: async () => (off(), t.androids.close(), await one.leave()) };
}

test("the station's screens change before adb's first list is there: told once, after it, as they are then", async () => {
  const t = await telling();
  // (nothing asked for the list: the change itself begins the following)
  const gone = t.tab("one");
  t.tab("two");
  await t.clock.advance(1_000);
  gone();
  t.hub.join("two", { name: "A", control: false, tell: () => {} });
  await flush();
  assert.equal(t.children.length, 1);
  assert.deepEqual(t.lists, []);
  t.say(t.children[0]!, emulator);
  await flush();
  assert.deepEqual(t.lists, [["two", id]]);
  // Nothing of what was waited for is told after, and what changes from now on is told at once.
  await t.clock.advance(FIRST_LOOK_MOST);
  assert.equal(t.lists.length, 1);
  t.tab("three");
  await flush();
  assert.deepEqual(t.lists[1], ["two", id, "three"]);
  await t.end();
});

test("the station's screens change and adb gives no list: told as they are five seconds after its following began", async () => {
  const t = await telling();
  void t.androids.refresh();
  await t.clock.advance(3_000);
  t.tab("one");
  await t.clock.advance(FIRST_LOOK_MOST - 3_001);
  t.tab("two");
  await flush();
  assert.deepEqual(t.lists, []);
  await t.clock.advance(1);
  assert.deepEqual(t.lists, [["one", "two"]]);
  // It is waited for no more, and a list that comes after all is a change.
  t.tab("three");
  await flush();
  assert.deepEqual(t.lists[1], ["one", "two", "three"]);
  t.say(t.children[0]!, emulator);
  await flush();
  assert.deepEqual(t.lists.slice(2), [["one", "two", "three", id]]);
  await t.end();
});

test("the station's screens wait for the looks at adb's first list too, one that fails counted, not for a look after", async () => {
  const looked: Record<string, (error?: Error) => void> = {};
  const t = await telling({ before: (serial) => new Promise((resolve, reject) => (looked[serial] = (error) => (error ? reject(error) : resolve()))) });
  t.tab("one");
  t.say(t.children[0]!, emulator, "PHONE");
  await flush();
  looked[emulator]!();
  await flush();
  assert.deepEqual(t.lists, []);
  looked.PHONE!(new Error("still booting"));
  await flush();
  assert.deepEqual(t.lists, [["one", id]]);
  // (looked at again, and another plugged in: neither holds up what is told)
  t.say(t.children[0]!, emulator, "PHONE", "OTHER");
  await flush();
  t.tab("two");
  await flush();
  assert.deepEqual(t.lists[1], ["one", id, "two"]);
  await t.end();
});

test("the station's screens are told at once where there is no first list to wait for", async () => {
  // No adb.
  const none = await telling({ adb: () => null });
  none.tab("one");
  assert.equal(none.clock.pending(), 0);
  await flush();
  assert.deepEqual(none.lists, [["one"]]);
  await none.end();
  // Its tracking ended with no list: begun again in a while, no sooner than what is waited for at most.
  const ended = await telling();
  ended.tab("one");
  ended.children[0]!.emit("close", 1);
  await flush();
  assert.deepEqual(ended.lists, [["one"]]);
  ended.tab("two");
  await flush();
  assert.deepEqual(ended.lists[1], ["one", "two"]);
  await ended.end();
  // A device known already, away as adb's tracking is begun again: it is in the list all along.
  const away = await telling();
  away.tab("one");
  away.say(away.children[0]!, emulator);
  await flush();
  away.children[0]!.emit("close", 1);
  await away.clock.advance(FOLLOW_AGAIN);
  assert.equal(away.children.length, 2);
  away.tab("two");
  await flush();
  assert.deepEqual(away.lists, [["one", id], ["one", id, "two"]]);
  await away.end();
});

test("the station's screens told, waited for or not, prolong no following", async () => {
  const t = await telling();
  t.tab("one");
  t.tab("two");
  t.say(t.children[0]!);
  await t.clock.advance(FOLLOWED_FOR - 1);
  t.tab("three");
  await flush();
  assert.equal(t.lists.length, 2);
  assert.equal(t.children[0]!.killed, false);
  await t.clock.advance(1);
  assert.equal(t.children[0]!.killed, true);
  await t.end();
});

test("the station stops: the wait for adb's first list ends, no deadline is left, and no list is told after", async () => {
  // As it waits, one of the devices found already.
  const t = await telling({ before: (serial) => (serial === emulator ? Promise.resolve() : new Promise(() => {})) });
  t.tab("one");
  t.say(t.children[0]!, emulator, "PHONE");
  await flush();
  assert.ok(t.screens.get(id));
  t.androids.close();
  assert.equal(t.clock.pending(), 0);
  t.tab("two");
  await t.clock.advance(FIRST_LOOK_MOST);
  assert.deepEqual(t.lists, []);
  await t.end();
  // With its list told: the devices let go of as it stops are not told gone.
  const told = await telling();
  told.tab("one");
  told.say(told.children[0]!, emulator);
  await flush();
  told.androids.close();
  await flush();
  assert.deepEqual(told.lists, [["one", id]]);
  await told.end();
  // Its telling ended on its own (the events' part goes): the same.
  const off = await telling();
  off.tab("one");
  const pending = off.clock.pending();
  off.off();
  assert.equal(off.clock.pending(), pending - 1);
  off.say(off.children[0]!, emulator);
  await flush();
  assert.deepEqual(off.lists, []);
  await off.end();
});

test("a stream that goes on from what it was told begins the following, and waits for nothing", async () => {
  const t = await telling();
  await t.one.leave();
  assert.equal(t.children.length, 0);
  const back = await t.follow(t.one.ids.at(-1)!);
  assert.ok(back.names.includes("replay-end"));
  assert.equal(t.children.length, 1);
  // (the following's own rest alone)
  assert.equal(t.clock.pending(), 1);
  t.say(t.children[0]!, emulator);
  await flush();
  assert.deepEqual(t.lists, [[id]]);
  await back.leave();
  await t.end();
});

test("following goes on for good once a device was listed, whatever the screens are asked for after", async () => {
  const t = setup();
  void t.androids.refresh();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await t.clock.advance(GONE_AFTER);
  assert.equal(t.screens.get(id), undefined);
  for (let i = 0; i < 3; i++) await t.clock.advance(FOLLOWED_FOR);
  assert.equal(t.children[0]!.killed, false);
  assert.equal(t.children.length, 1);
  const before = t.changes.length;
  t.say(t.children[0]!, "R5CT10ABCDE");
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), ["android:R5CT10ABCDE"]);
  assert.ok(t.changes.length > before);
  t.androids.close();
});

test("a device away as the time to rest comes is listed still: following goes on and it comes back", async () => {
  const t = setup();
  void t.androids.refresh();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)!;
  await t.clock.advance(FOLLOWED_FOR - 5_000);
  t.say(t.children[0]!);
  await t.clock.advance(5_000);
  assert.equal(t.children[0]!.killed, false);
  t.say(t.children[0]!, emulator);
  await flush();
  assert.equal(t.screens.get(id), source);
  t.androids.close();
});

test("a view's opening waits for a device away for the moment: back, it opens on the same source", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)!;
  t.say(t.children[0]!);
  await flush();
  const ready = t.androids.ready(id);
  assert.equal(await done(ready), false);
  await t.clock.advance(3_000);
  t.say(t.children[0]!, emulator);
  assert.equal(await done(ready), true);
  assert.equal(t.screens.get(id), source);
  t.androids.close();
});

test("a view's opening waits for a device away until its grace is over, then finds it is not there", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await flush();
  const ready = t.androids.ready(id);
  await t.clock.advance(GONE_AFTER - 1);
  assert.equal(await done(ready), false);
  await t.clock.advance(1);
  assert.equal(await done(ready), true);
  assert.equal(t.screens.get(id), undefined);
  t.androids.close();
});

/// A listening port that says a byte to each connection, as scrcpy's tunnel does.
async function tunnel() {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => (sockets.push(s), s.on("error", () => {}), s.write(Buffer.from([0]))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as net.AddressInfo).port, close: () => (sockets.forEach((s) => s.destroy()), server.close()) };
}

const OPEN = { maxWidth: 1000, maxHeight: 1000, codecs: ["h264" as const] };

test("a view that failed to open as its device left adb is opened once more when it is back", async () => {
  const wire = await tunnel();
  let pushes = 0;
  let t: ReturnType<typeof setup>;
  t = setup({
    push: async () => {
      // (the tracking tells the device is gone as the push breaks)
      if (++pushes === 1) {
        t.say(t.children[0]!);
        throw new Error("closed");
      }
    },
  });
  t.listen(wire.port);
  try {
    t.androids.start();
    t.say(t.children[0]!, emulator);
    await flush();
    const opening = t.screens.get(id)!.open(OPEN);
    assert.equal(await done(opening), false);
    t.say(t.children[0]!, emulator);
    const view = await opening;
    assert.equal(pushes, 2);
    view.close();
  } finally {
    wire.close();
    t.androids.close();
  }
});

test("a view that failed to open a moment before adb tells that its device left is opened once more when it is back", async () => {
  const wire = await tunnel();
  let pushes = 0;
  const t = setup({ push: async () => void (++pushes === 1 && (await Promise.reject(new Error("closed")))) });
  t.listen(wire.port);
  try {
    t.androids.start();
    t.say(t.children[0]!, emulator);
    await flush();
    const opening = t.screens.get(id)!.open(OPEN);
    void opening.catch(() => {});
    await flush();
    await t.clock.advance(TOLD_MOST - 1);
    // (another device's coming says nothing of this one)
    t.say(t.children[0]!, emulator, "PHONE");
    assert.equal(await done(opening.catch(() => {})), false);
    t.say(t.children[0]!, "PHONE");
    await t.clock.advance(3_000);
    assert.equal(pushes, 1);
    t.say(t.children[0]!, emulator, "PHONE");
    const view = await opening;
    assert.equal(pushes, 2);
    view.close();
    // Left and back within that moment: at once.
    pushes = 0;
    const again = t.screens.get(id)!.open(OPEN);
    void again.catch(() => {});
    await flush();
    t.say(t.children[0]!, "PHONE");
    t.say(t.children[0]!, emulator, "PHONE");
    (await again).close();
    assert.equal(pushes, 2);
  } finally {
    wire.close();
    t.androids.close();
  }
});

test("a view that failed to open waits for word of its device no longer than its client and its one deadline", async () => {
  const t = setup({ push: async () => void (await Promise.reject(new Error("no space"))) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const refused = (e: unknown) => e instanceof ScreenRefused && e.status === 503 && e.message.includes("no space");
  const pending = t.clock.pending();
  const client = new AbortController();
  const left = assert.rejects(t.screens.get(id)!.open({ ...OPEN, signal: client.signal }), refused);
  assert.equal(await done(left), false);
  client.abort();
  assert.equal(await done(left), true);
  // (a deadline far off on the wall, so that only this clock's 40 ms of it are over)
  const by = wall.now() + 3_600_000;
  t.clock.now_ = by - 40;
  const late = assert.rejects(t.screens.get(id)!.open({ ...OPEN, by }), refused);
  await flush();
  await t.clock.advance(39);
  assert.equal(await done(late), false);
  await t.clock.advance(1);
  assert.equal(await done(late), true);
  assert.equal(t.clock.pending(), pending);
  t.androids.close();
});

test("a view that failed to open with its device on adb is refused as ever", async () => {
  let pushes = 0;
  const t = setup({
    push: async () => {
      pushes++;
      throw new Error("no space");
    },
  });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const refused = assert.rejects(t.screens.get(id)!.open(OPEN), (e: unknown) => e instanceof ScreenRefused && e.status === 503 && e.message.includes("no space"));
  await flush();
  await t.clock.advance(TOLD_MOST - 1);
  assert.equal(await done(refused), false);
  await t.clock.advance(1);
  await refused;
  assert.equal(pushes, 1);
  t.androids.close();
});

/// A promise settled from outside: a look or a command that answers when the test says.
function gate() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

test("a serial an away device had is another device's now: it is a new screen, and the one away keeps its grace and is not woken", async () => {
  const ids: Record<string, string> = { [emulator]: "android:A" };
  const asked = gate();
  let hold = false;
  const t = setup({ ids, before: async () => void (hold && (await asked.wait)) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const a = t.screens.get("android:A")!;
  t.say(t.children[0]!);
  await flush();
  // (the serial is back, now of another device whose look has not answered yet: A is not back for it)
  ids[emulator] = "android:B";
  hold = true;
  t.say(t.children[0]!, emulator);
  const ready = t.androids.ready("android:A");
  assert.equal(await done(ready), false);
  assert.equal(t.screens.get("android:B"), undefined);
  asked.open();
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id).sort(), ["android:A", "android:B"]);
  assert.equal(t.screens.get("android:A"), a);
  assert.equal(await done(ready), false);
  assert.deepEqual(t.events, []);
  // (A keeps what grace it had, and goes at its end alone)
  await t.clock.advance(GONE_AFTER);
  assert.equal(await done(ready), true);
  assert.equal(t.screens.get("android:A"), undefined);
  assert.notEqual(t.screens.get("android:B"), undefined);
  assert.deepEqual(t.events, ["removed android:A", "gone android:A"]);
  t.androids.close();
});

test("an away device whose serial is listed again is back only once its look says it is the same one", async () => {
  const asked = gate();
  let hold = false;
  const t = setup({ before: async () => void (hold && (await asked.wait)) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)!;
  t.say(t.children[0]!);
  await flush();
  hold = true;
  t.say(t.children[0]!, emulator);
  const ready = t.androids.ready(id);
  assert.equal(await done(ready), false);
  asked.open();
  assert.equal(await done(ready), true);
  assert.equal(t.screens.get(id), source);
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("adb's tracking ending with a device not booted yet: its look is not tried again after, nothing is listed from it", async () => {
  const t = setup({ before: async () => void (await Promise.reject(new Error("still booting"))) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  assert.deepEqual(t.looks, [emulator]);
  t.children[0]!.emit("close", 1);
  await flush();
  // (its look again was due in 3 s; the tracking is started again at FOLLOW_AGAIN, 5 s)
  await t.clock.advance(FOLLOW_AGAIN - 1);
  assert.deepEqual(t.looks, [emulator]);
  assert.deepEqual(t.screens.list(), []);
  assert.deepEqual(t.events, []);
  t.androids.close();
});

test("a device not booted yet is looked at again, and not after it left the list", async () => {
  let booted = false;
  const t = setup({ before: async () => void (booted || (await Promise.reject(new Error("still booting")))) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  await t.clock.advance(3_000);
  assert.deepEqual(t.looks, [emulator, emulator]);
  booted = true;
  await t.clock.advance(3_000);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  t.androids.close();
  // (and one gone from the list is no more tried)
  const u = setup({ before: async () => void (await Promise.reject(new Error("still booting"))) });
  u.androids.start();
  u.say(u.children[0]!, emulator);
  await flush();
  u.say(u.children[0]!);
  await u.clock.advance(30_000);
  assert.deepEqual(u.looks, [emulator]);
  u.androids.close();
});

test("a look that answers after its device was found on another serial changes nothing", async () => {
  const ids: Record<string, string> = { USB: "android:SER", WIFI: "android:SER", LATE: "android:SER" };
  const late = gate();
  const t = setup({ ids, before: async (serial) => void (serial === "LATE" && (await late.wait)) });
  t.androids.start();
  t.say(t.children[0]!, "USB");
  await flush();
  const source = t.screens.get("android:SER")!;
  // away; its serial LATE is looked at (and not answered); then it is found on WIFI, LATE gone from the list
  t.say(t.children[0]!);
  await flush();
  t.say(t.children[0]!, "LATE");
  await flush();
  t.say(t.children[0]!, "WIFI");
  await flush();
  await (source as AndroidScreen).volume();
  assert.equal(t.calls.at(-1)![0], "WIFI");
  late.open();
  await flush();
  await (source as AndroidScreen).volume();
  assert.equal(t.calls.at(-1)![0], "WIFI");
  assert.equal(t.screens.list().length, 1);
  t.androids.close();
});

test("a look that answers after the tracking ended revives nothing and settles no later round", async () => {
  const late = gate();
  let first = true;
  const t = setup({ before: async () => void (first && ((first = false), await late.wait)) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.children[0]!.emit("close", 1);
  await t.clock.advance(FOLLOW_AGAIN);
  assert.equal(t.children.length, 2);
  // (a new run: its first list is not looked at yet when the old look answers)
  const refreshed = t.androids.refresh();
  late.open();
  await flush();
  assert.deepEqual(t.screens.list(), []);
  assert.equal(await done(refreshed), false);
  t.say(t.children[1]!, emulator);
  assert.equal(await done(refreshed), true);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  t.androids.close();
});

test("a view's opening stops waiting when its client is gone", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await flush();
  const gone = new AbortController();
  const ready = t.androids.ready(id, { signal: gone.signal });
  assert.equal(await done(ready), false);
  gone.abort();
  assert.equal(await done(ready), true);
  // (and one asked after it is gone waits for nothing)
  assert.equal(await done(t.androids.ready(id, { signal: gone.signal })), true);
  assert.notEqual(t.screens.get(id), undefined);
  t.androids.close();
});

test("a view's opening stops waiting at its one deadline, whatever its grace is", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await flush();
  const ready = t.androids.ready(id, { by: t.clock.now() + 4_000 });
  await t.clock.advance(3_999);
  assert.equal(await done(ready), false);
  await t.clock.advance(1);
  assert.equal(await done(ready), true);
  assert.notEqual(t.screens.get(id), undefined);
  t.androids.close();
});

test("a device that does not answer holds up no other: a phone back under another serial is bound, its view opened", async () => {
  const never = gate();
  const ids: Record<string, string> = { SLOW: "android:SLOW", USB: "android:SER", WIFI: "android:SER" };
  const t = setup({ ids, before: async (serial) => void (serial === "SLOW" && (await never.wait)) });
  t.androids.start();
  t.say(t.children[0]!, "USB");
  await flush();
  const source = t.screens.get("android:SER")!;
  t.say(t.children[0]!, "USB", "SLOW");
  await flush();
  const refreshed = t.androids.refresh();
  assert.equal(await done(refreshed), false);
  // (the phone's USB serial left the list, its Wi-Fi one came with the slow one still not answering)
  t.say(t.children[0]!, "SLOW", "WIFI");
  const ready = t.androids.ready("android:SER");
  assert.equal(await done(ready), true);
  assert.equal(t.screens.get("android:SER"), source);
  await t.clock.advance(FIRST_LOOK_MOST);
  assert.equal(await done(refreshed), true);
  never.open();
  t.androids.close();
});

test("the station stopping tells its views first, then lets the screens go", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.androids.close();
  assert.deepEqual(t.events, ["stopping", `removed ${id}`, `gone ${id}`]);
});

test("adb's tracking: a line over the kept words, cut in chunks, is dropped to its end; a list after it is read", async () => {
  const t = setup();
  t.androids.start();
  const c = t.children[0]!;
  c.stdout.emit("data", "x".repeat(5000));
  c.stdout.emit("data", "0015not a list but the same line");
  c.stdout.emit("data", "\n0015emulator-5554\tdevice\n");
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  t.androids.close();
});

test("a view's rotate goes through the device's adb of now, whatever serial it opened on", async () => {
  const wire = await tunnel();
  const ids: Record<string, string> = { USB: "android:SER", WIFI: "android:SER" };
  const t = setup({ ids });
  t.listen(wire.port);
  try {
    t.androids.start();
    t.say(t.children[0]!, "USB");
    await flush();
    const source = t.screens.get("android:SER")! as AndroidScreen;
    const view = await source.open(OPEN);
    t.say(t.children[0]!);
    await flush();
    t.say(t.children[0]!, "WIFI");
    await flush();
    await view.input?.({ t: "device", name: "rotate" });
    assert.equal(t.calls.at(-1)![0], "WIFI");
    assert.match(t.calls.at(-1)![2]!, /user-rotation/);
    view.close();
  } finally {
    wire.close();
    t.androids.close();
  }
});

test("a device that does not answer holds up no other's look again: each serial is tried again by itself", async () => {
  const never = gate();
  let booted = false;
  const t = setup({
    before: async (serial) => {
      if (serial === "SLOW") await never.wait;
      else if (!booted) throw new Error("still booting");
    },
  });
  t.androids.start();
  t.say(t.children[0]!, "SLOW", emulator);
  await flush();
  assert.deepEqual(t.looks, ["SLOW", emulator]);
  booted = true;
  await t.clock.advance(3_000);
  assert.deepEqual(t.looks, ["SLOW", emulator, emulator]);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  never.open();
  t.androids.close();
});

test("another list does not cut a serial's wait to be looked at again, nor adds a look to one that goes on", async () => {
  const never = gate();
  const t = setup({ before: async (serial) => void (serial === "SLOW" ? await never.wait : serial === emulator && (await Promise.reject(new Error("still booting")))) });
  t.androids.start();
  t.say(t.children[0]!, "SLOW", emulator);
  await flush();
  await t.clock.advance(1_000);
  t.say(t.children[0]!, "SLOW", emulator, "PHONE");
  await flush();
  assert.deepEqual(t.looks, ["SLOW", emulator, "PHONE"]);
  await t.clock.advance(1_999);
  assert.deepEqual(t.looks, ["SLOW", emulator, "PHONE"]);
  await t.clock.advance(1);
  assert.deepEqual(t.looks, ["SLOW", emulator, "PHONE", emulator]);
  never.open();
  t.androids.close();
});

test("an emulator that could not be killed is listed again, and its closing says so", async () => {
  const t = setup({ kill: async () => void (await Promise.reject(new Error("error: closed"))) });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)! as AndroidScreen;
  await assert.rejects(source.discard!(), /error: closed/);
  await flush();
  // (adb's list says nothing new: it is looked at without one)
  assert.deepEqual(t.looks, [emulator, emulator]);
  assert.deepEqual(t.screens.list().map((s) => s.id), [id]);
  assert.notEqual(t.screens.get(id), source);
  t.androids.close();
});

test("an emulator being closed is not looked at again before it left adb's list, whatever adb says meanwhile", async () => {
  const other = "emulator-5556";
  const closing = gate();
  const t = setup({ kill: async (serial) => (serial === other ? await Promise.reject(new Error("error: closed")) : await closing.wait) });
  t.androids.start();
  t.say(t.children[0]!, emulator, other);
  await flush();
  const closed = (t.screens.get(id)! as AndroidScreen).discard!();
  await flush();
  t.looks.length = 0;
  // Another device comes; another emulator is not closed after all; adb's tracking is begun again.
  t.say(t.children[0]!, emulator, other, "PHONE");
  await flush();
  await assert.rejects((t.screens.get(`android:${other}`)! as AndroidScreen).discard!(), /error: closed/);
  await flush();
  assert.deepEqual(t.looks, ["PHONE", other]);
  t.children[0]!.emit("close", 1);
  await t.clock.advance(FOLLOW_AGAIN);
  t.say(t.children[1]!, emulator, other, "PHONE");
  await flush();
  assert.equal(t.looks.includes(emulator), false);
  // Killed: adb lists it until its process has ended.
  closing.open();
  await closed;
  t.say(t.children[1]!, emulator, other);
  await flush();
  assert.equal(t.looks.includes(emulator), false);
  assert.equal(t.screens.get(id), undefined);
  // It left: another run on its port is a device as any.
  t.say(t.children[1]!, other);
  t.say(t.children[1]!, emulator, other);
  await flush();
  assert.notEqual(t.screens.get(id), undefined);
  t.androids.close();
});

test("an emulator that left adb's list as it was killed is a device as any once it is listed again", async () => {
  const closing = gate();
  const t = setup({ kill: () => closing.wait });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const closed = (t.screens.get(id)! as AndroidScreen).discard!();
  t.say(t.children[0]!);
  closing.open();
  await closed;
  t.say(t.children[0]!, emulator);
  await flush();
  assert.notEqual(t.screens.get(id), undefined);
  t.androids.close();
});

test("a look that fails after its serial left the list is not tried again", async () => {
  const asked = gate();
  const t = setup({
    before: async () => {
      await asked.wait;
      throw new Error("device not found");
    },
  });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  t.say(t.children[0]!);
  await flush();
  asked.open();
  await flush();
  assert.equal(t.clock.pending(), 0);
  t.androids.close();
});

test("a serial that left the list and came back is another look's: what the one before finds is no one's", async () => {
  const ids: Record<string, string> = { "192.168.1.20:5555": "android:A" };
  const first = gate();
  let looks = 0;
  const t = setup({ ids, before: async () => void (++looks === 1 && (await first.wait)) });
  t.androids.start();
  t.say(t.children[0]!, "192.168.1.20:5555");
  await flush();
  t.say(t.children[0]!);
  await flush();
  // (the address is another phone's now)
  ids["192.168.1.20:5555"] = "android:B";
  t.say(t.children[0]!, "192.168.1.20:5555");
  await flush();
  assert.equal(t.looks.length, 2);
  assert.deepEqual(t.screens.list().map((s) => s.id), ["android:B"]);
  first.open();
  await flush();
  assert.deepEqual(t.screens.list().map((s) => s.id), ["android:B"]);
  t.androids.close();
});

test("a device away for the moment is asked nothing by its serial: its volume, its turning, its views' opening", async () => {
  const wire = await tunnel();
  const ids: Record<string, string> = { "192.168.1.20:5555": "android:SER", "192.168.1.20:41234": "android:SER" };
  const t = setup({ ids });
  t.listen(wire.port);
  try {
    t.androids.start();
    t.say(t.children[0]!, "192.168.1.20:5555");
    await flush();
    const source = t.screens.get("android:SER")! as AndroidScreen;
    const view = await source.open(OPEN);
    await flush();
    t.say(t.children[0]!);
    await flush();
    t.calls.length = 0;
    assert.equal(await source.volume(), null);
    await assert.rejects(source.setVolume(3), /not on adb for the moment/);
    await view.input?.({ t: "device", name: "rotate" });
    const opening = source.open(OPEN);
    assert.equal(await done(opening), false);
    assert.deepEqual(t.calls, []);
    // (back under another serial: the opening goes on there)
    t.say(t.children[0]!, "192.168.1.20:41234");
    (await opening).close();
    view.close();
    await flush();
    assert.deepEqual(t.calls.filter((c) => c[1] === "push").map((c) => c[0]), ["192.168.1.20:41234"]);
  } finally {
    wire.close();
    t.androids.close();
  }
});

test("a view that opens while its device is away stops waiting as its client goes, and finds no screen as the grace ends", async () => {
  const t = setup();
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const source = t.screens.get(id)!;
  t.say(t.children[0]!);
  await flush();
  const notThere = (e: unknown) => e instanceof ScreenRefused && e.status === 404;
  const client = new AbortController();
  const left = assert.rejects(source.open({ ...OPEN, signal: client.signal }), notThere);
  assert.equal(await done(left), false);
  client.abort();
  assert.equal(await done(left), true);
  const stays = assert.rejects(source.open(OPEN), notThere);
  assert.equal(await done(stays), false);
  await t.clock.advance(GONE_AFTER);
  assert.equal(await done(stays), true);
  assert.deepEqual(t.calls, []);
  t.androids.close();
});

test("a client that goes while its view's file is pushed stops the push, and the view is not tried again", async () => {
  const client = new AbortController();
  let t: ReturnType<typeof setup>;
  t = setup({
    push: (_serial, signal) => new Promise((_, reject) => {
      if (signal === undefined) return reject(new Error("the push was given nothing that stops it"));
      signal.addEventListener("abort", () => reject(new Error("adb was stopped")));
    }),
  });
  t.androids.start();
  t.say(t.children[0]!, emulator);
  await flush();
  const refused = assert.rejects(t.screens.get(id)!.open({ ...OPEN, signal: client.signal }), /the view ended while it opened/);
  await flush();
  client.abort();
  await refused;
  await flush();
  assert.deepEqual(t.calls.map((c) => c.slice(1, 3).join(" ").replace(/-[0-9a-f]+\.jar/, "")), ["push /scrcpy-server", "shell rm -f /data/local/tmp/stillfail-scrcpy"]);
  t.androids.close();
});

test("the phones plugged in that wait: USB alone, unauthorized or offline, with the model adb says", () => {
  assert.deepEqual(
    waitingOf(
      [
        "R5CT1\tunauthorized usb:1-1 transport_id:3",
        "R5CT2                  offline usb:1-2 product:x model:Pixel_8_Pro device:husky transport_id:4",
        "R5CT3\tdevice usb:1-3 model:Pixel_8",
        "R5CT4\tauthorizing usb:1-4",
        "R5CT5\tno permissions (user in plugdev group); see [http://developer.android.com/tools/device.html]",
        "emulator-5554\toffline",
        "192.168.1.20:5555\toffline",
        "127.0.0.1:37715\tunauthorized",
        "adb-R5CT1-KLb58I._adb-tls-connect._tcp\toffline",
        "R5CT1\toffline",
        "",
      ].join("\n"),
    ),
    [{ serial: "R5CT1", state: "unauthorized", model: "" }, { serial: "R5CT2", state: "offline", model: "Pixel 8 Pro" }],
  );
});

test("a phone that has not allowed debugging is told beside the screens, and is a screen by itself once it has", async () => {
  const t = setup();
  void t.androids.refresh();
  t.say(t.children[0]!, ["R5CT1", "unauthorized usb:1-1"]);
  // (an older adb says it of a phone it is let into, for a moment)
  assert.deepEqual(t.androids.phones(), []);
  await t.clock.advance(WAITING_TOLD.unauthorized - 1);
  assert.equal(t.changes.length, 0);
  await t.clock.advance(1);
  assert.deepEqual([t.androids.phones(), t.changes.length, t.screens.list().length], [[{ state: "unauthorized" }], 1, 0]);
  // Said again in the same list: no change to tell.
  t.say(t.children[0]!, ["R5CT1", "unauthorized usb:1-1"]);
  assert.equal(t.changes.length, 1);
  t.say(t.children[0]!, "R5CT1");
  await flush();
  assert.deepEqual([t.androids.phones(), t.screens.list().map((s) => s.id)], [[], ["android:R5CT1"]]);
  t.androids.close();
});

test("a phone offline is told after a while of it in a row, and not once it answers or is unplugged", async () => {
  const t = setup();
  void t.androids.refresh();
  const offline: [string, string] = ["R5CT1", "offline usb:1-1 model:Pixel_8"];
  t.say(t.children[0]!, offline);
  await t.clock.advance(WAITING_TOLD.offline - 1);
  // It answered in between: counted anew.
  t.say(t.children[0]!, ["R5CT1", "authorizing usb:1-1"]);
  t.say(t.children[0]!, offline);
  await t.clock.advance(WAITING_TOLD.offline - 1);
  assert.deepEqual([t.androids.phones(), t.changes.length], [[], 0]);
  await t.clock.advance(1);
  assert.deepEqual([t.androids.phones(), t.changes.length], [[{ state: "offline", model: "Pixel 8" }], 1]);
  t.say(t.children[0]!);
  assert.deepEqual([t.androids.phones(), t.changes.length], [[], 2]);
  t.androids.close();
  assert.equal(t.clock.pending(), 0);
});

test("a device away for the moment is its screen alone; let go of, still offline, it is told as a phone that waits", async () => {
  const t = setup();
  void t.androids.refresh();
  t.say(t.children[0]!, "R5CT1");
  await flush();
  t.say(t.children[0]!, ["R5CT1", "offline usb:1-1 model:Pixel_8"]);
  await t.clock.advance(GONE_AFTER - 1);
  assert.deepEqual([t.androids.phones(), t.screens.list().length], [[], 1]);
  await t.clock.advance(1);
  assert.deepEqual([t.androids.phones(), t.screens.list().length], [[{ state: "offline", model: "Pixel 8" }], 0]);
  t.androids.close();
});

test("adb is followed while a phone waits, and a while after it is unplugged: plugged in again, it is heard of", async () => {
  const t = setup();
  void t.androids.refresh();
  t.say(t.children[0]!, ["R5CT1", "unauthorized usb:1-1"]);
  await t.clock.advance(FOLLOWED_FOR * 2);
  assert.equal(t.children[0]!.killed, false);
  t.say(t.children[0]!);
  await t.clock.advance(FOLLOWED_FOR - 1);
  assert.equal(t.children[0]!.killed, false);
  t.say(t.children[0]!, ["R5CT1", "unauthorized usb:1-1"]);
  await t.clock.advance(WAITING_TOLD.unauthorized);
  assert.deepEqual(t.androids.phones(), [{ state: "unauthorized" }]);
  // adb's tracking ends: nothing is known of it, and it is told again by the next run.
  t.children[0]!.emit("close", 1);
  assert.deepEqual(t.androids.phones(), []);
  await t.clock.advance(FOLLOW_AGAIN);
  t.say(t.children[1]!, ["R5CT1", "unauthorized usb:1-1"]);
  await t.clock.advance(WAITING_TOLD.unauthorized);
  assert.deepEqual(t.androids.phones(), [{ state: "unauthorized" }]);
  // Unplugged for good: at rest a while after, as ever.
  t.say(t.children[1]!);
  await t.clock.advance(FOLLOWED_FOR);
  assert.equal(t.children[1]!.killed, true);
  t.androids.close();
});

test("a phone that waits is told beside the screens, never as one of them, and left out where there is none", async () => {
  const hub = new ScreenHub();
  const t = setup({ hub });
  hub.teller(t.androids);
  void t.androids.refresh();
  t.say(t.children[0]!);
  assert.deepEqual(hub.listed("en"), { screens: [] });
  t.say(t.children[0]!, ["R5CT1", "unauthorized usb:1-1"]);
  await t.clock.advance(WAITING_TOLD.unauthorized);
  assert.deepEqual(hub.listed("en"), { phones: [{ state: "unauthorized" }], screens: [] });
  t.androids.close();
});
