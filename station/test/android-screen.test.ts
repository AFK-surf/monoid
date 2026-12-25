import assert from "node:assert/strict";
import { parseInput, parseVolume } from "../src/mesh/screens.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { makeScreens } from "../src/screens/source.ts";
import { ScreenRefused } from "../src/screens/hub.ts";
import { type Adb, AndroidScreen, AndroidScreens, AndroidInput, AndroidView, tailOf, trackBlocks, wordsOf, KEYCODES, emulatorStart, startOf, PEEKS_MOST, PEEK_BITRATE, PEEK_FPS, PeekCount, bitrateOf, viewArgs, ScrcpyStream, adbEnv, avcCOf, avccOf, devicesOf, metaOf, nalsOf, panelsOf, shownDevice, sideOf, sizeOf, volumeOf } from "../src/screens/android.ts";
import { CaptureStrikes, RESTARTS_MOST, STEADY, TOGETHER } from "../src/screens/capture-strikes.ts";

const size = { width: 1000, height: 2000 };

/// adb's lists of devices as `trackBlocks` cuts them, each as the devices ready to use.
const tracked = (...a: Parameters<typeof trackBlocks>) => {
  const got = trackBlocks(...a);
  return { ...got, lists: got.lists.map(devicesOf) };
};

test("adb's devices: only those ready", () => {
  assert.deepEqual(devicesOf("emulator-5554          device product:a model:b\nABC unauthorized usb:1\n123 offline\n\n"), ["emulator-5554"]);
});

test("a screen: an emulator, USB or an address someone connected to; not what adb found by itself, nor a lent phone", () => {
  for (const serial of ["emulator-5554", "3B162S00P0N00000", "192.168.1.20:5555"]) assert.equal(shownDevice(serial), true, serial);
  for (const serial of ["adb-3B162S00P0N00000-KLb58I._adb-tls-connect._tcp", "adb-3B1._adb._tcp", "127.0.0.1:37715"]) assert.equal(shownDevice(serial), false, serial);
});

test("a server started here connects to no phone by itself", () => {
  assert.equal(adbEnv({ PATH: "/bin" }).ADB_MDNS_AUTO_CONNECT, "0");
  assert.equal(adbEnv({ PATH: "/bin" }).PATH, "/bin");
});

test("the size wm says: the override over the physical", () => {
  assert.deepEqual(sizeOf("Physical size: 1140x2616\n"), { width: 1140, height: 2616 });
  assert.deepEqual(sizeOf("Physical size: 1140x2616\nOverride size: 720x1652\n"), { width: 720, height: 1652 });
  assert.deepEqual(sizeOf("nothing"), { width: 0, height: 0 });
});

test("each display's corners as shares of its width, none where it has none", () => {
  const line = (w: number, h: number, r: number) =>
    `    mBaseDisplayInfo=DisplayInfo{"x", real ${w} x ${h}, roundedCorners RoundedCorners{[RoundedCorner{position=TopLeft, radius=${r}, center=Point(1, 1)}, RoundedCorner{position=TopRight, radius=${r}, center=Point(1, 1)}, RoundedCorner{position=BottomRight, radius=${r}, center=Point(1, 1)}, RoundedCorner{position=BottomLeft, radius=${r}, center=Point(1, 1)}]}, FLAG}`;
  const panels = panelsOf([line(1000, 2000, 100), "other", line(2000, 2200, 50), line(1000, 2000, 100), `mBaseDisplayInfo=DisplayInfo{real 5 x 5, roundedCorners null}`].join("\n"));
  assert.deepEqual(panels, [
    { width: 1000, height: 2000, corners: [0.1, 0.1, 0.1, 0.1] },
    { width: 2000, height: 2200, corners: [0.025, 0.025, 0.025, 0.025] },
  ]);
});

test("a view's size: what it asked, at least 1280 to drive; a preview as small as it asked", () => {
  const options = { codecs: ["h264" as const] };
  assert.equal(sideOf({ ...options, maxWidth: 400, maxHeight: 800 }), 1280);
  assert.equal(sideOf({ ...options, maxWidth: 400, maxHeight: 800, peek: true }), 800);
  assert.equal(sideOf({ ...options, maxWidth: 3840, maxHeight: 2160 }), 2560);
});

test("an emulator's start, its qemu's as ps says it; none for a phone or one not found", async () => {
  const ps = [
    "Fri Nov  6 16:34:52 2026     /sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless -avd fold -port 5580 -no-window",
    "Fri Nov  6 10:00:00 2026     /sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64 -avd other -port 5554",
    "Fri Nov  6 09:00:00 2026     /bin/zsh -c echo -port 5580",
  ].join("\n");
  assert.equal(startOf(ps, "5580"), new Date(2026, 10, 6, 16, 34, 52).getTime());
  assert.equal(startOf(ps, "5556"), undefined);
  if (process.platform !== "win32") assert.equal(await emulatorStart("emulator-5554", async () => ps), new Date(2026, 10, 6, 10, 0, 0).getTime());
  assert.equal(await emulatorStart("R5CT10ABCDE", async () => ps), undefined);
});

test("a view's rate by its side: 2 Mbit/s at 480, 3 at 720, 5 at 1080, 7 at 1440, 8 above", () => {
  assert.deepEqual([320, 480, 481, 720, 1080, 1280, 1440, 1600, 2560].map(bitrateOf), [2e6, 2e6, 3e6, 3e6, 5e6, 7e6, 7e6, 8e6, 8e6]);
});

test("what scrcpy is run with: a view's rate by its side (not the pace's start), a preview's small, slow and not waking it", () => {
  const options = { codecs: ["h264" as const], bitrate: 1_500_000 };
  assert.deepEqual(viewArgs({ ...options, maxWidth: 1600, maxHeight: 2400 }), { maxSide: 2400, bitrate: 8_000_000, wake: true });
  assert.deepEqual(viewArgs({ ...options, maxWidth: 700, maxHeight: 1000, fps: 30 }), { maxSide: 1280, bitrate: 7_000_000, fps: 30, wake: true });
  assert.deepEqual(viewArgs({ ...options, maxWidth: 640, maxHeight: 640, peek: true, fps: 60 }), { maxSide: 640, bitrate: PEEK_BITRATE, fps: PEEK_FPS, wake: false });
  assert.equal(PEEK_FPS, 2);
  assert.equal(PEEK_BITRATE, 300_000);
});

test("previews of a machine's devices: at most two at once, one more refused before anything runs on a device", async () => {
  const peeks = new PeekCount();
  for (let i = 0; i < PEEKS_MOST; i++) assert.equal(peeks.take(), true);
  assert.equal(peeks.take(), false);
  let asked = 0;
  const adb = { run: async () => (asked++, ""), shell: () => { throw new Error("nothing runs"); } };
  const screen = new AndroidScreen({ id: "android:emulator-5554", title: "t", size, panels: [], adb: adb as any, file: "/nonexistent", changed: () => {}, peeks });
  await assert.rejects(screen.open({ maxWidth: 640, maxHeight: 640, codecs: ["jpeg", "h264"], peek: true }), (e: unknown) => e instanceof ScreenRefused && e.status === 503);
  await assert.rejects(screen.open({ maxWidth: 640, maxHeight: 640, codecs: ["jpeg"], peek: true }), (e: unknown) => e instanceof ScreenRefused && e.status === 415);
  assert.equal(asked, 0);
  // One ended: another may start (its run failing here gives its place back too).
  peeks.free();
  await assert.rejects(screen.open({ maxWidth: 640, maxHeight: 640, codecs: ["h264"], peek: true }), (e: unknown) => e instanceof ScreenRefused && e.status === 503);
  assert.ok(asked > 0);
  assert.equal(peeks.running, PEEKS_MOST - 1);
});

test("a finger: down, moves, up, in the picture's pixels with its size", () => {
  const input = new AndroidInput();
  assert.deepEqual(input.messages({ t: "pointer", kind: "move", x: 0.5, y: 0.5, buttons: 0 }, size), []);
  const [down] = input.messages({ t: "pointer", kind: "down", x: 0.5, y: 0.25, buttons: 1 }, size);
  assert.equal(down!.length, 32);
  assert.deepEqual([down![0], down![1]], [2, 0]);
  assert.equal(down!.readBigInt64BE(2), -2n);
  assert.deepEqual([down!.readInt32BE(10), down!.readInt32BE(14), down!.readUInt16BE(18), down!.readUInt16BE(20), down!.readUInt16BE(22)], [500, 500, 1000, 2000, 0xffff]);
  assert.equal(input.messages({ t: "pointer", kind: "move", x: 1, y: 1, buttons: 1 }, size)[0]![1], 2);
  // (at the very edge: within the picture)
  assert.equal(input.messages({ t: "pointer", kind: "move", x: 1, y: 1, buttons: 1 }, size)[0]!.readInt32BE(10), 999);
  const [up] = input.messages({ t: "pointer", kind: "up", x: 1, y: 1, buttons: 0 }, size);
  assert.deepEqual([up![1], up!.readUInt16BE(22)], [1, 0]);
  assert.deepEqual(input.messages({ t: "pointer", kind: "up", x: 1, y: 1, buttons: 0 }, size), []);
});

test("a wheel: 21 bytes, down as a negative vertical scroll in 16ths", () => {
  const [m] = new AndroidInput().messages({ t: "wheel", x: 0.5, y: 0.5, dx: 0, dy: 100 }, size);
  assert.equal(m!.length, 21);
  assert.equal(m![0], 3);
  assert.equal(m!.readInt16BE(13), 0);
  assert.equal(m!.readInt16BE(15), -2048);
  assert.deepEqual(new AndroidInput().messages({ t: "wheel", x: 0, y: 0, dx: 0, dy: 0 }, size), []);
});

test("keys: keycode and meta state; the app's device buttons press the device's", () => {
  const input = new AndroidInput();
  const [a] = input.messages({ t: "key", kind: "down", key: "a", code: "KeyA", mods: 8 }, size);
  assert.equal(a!.length, 14);
  assert.deepEqual([a![0], a![1], a!.readInt32BE(2), a!.readInt32BE(10)], [0, 0, KEYCODES.KeyA, metaOf(8)]);
  assert.equal(metaOf(1 | 2 | 4 | 8), 0x12 | 0x3000 | 0x30000 | 0x41);
  const keycodes = (mods: number, code: string, kind: "down" | "up" = "down") => input.messages({ t: "key", kind, key: "", code, mods }, size).map((m) => [m[1], m.readInt32BE(2)]);
  assert.deepEqual(keycodes(4 | 8, "KeyH"), [[0, 3], [1, 3]]);
  assert.deepEqual(keycodes(4 | 8, "KeyH", "up"), []);
  assert.deepEqual(keycodes(2 | 4 | 8, "KeyH"), [[0, 187], [1, 187]]);
  assert.deepEqual(keycodes(4, "KeyL"), [[0, 26], [1, 26]]);
  assert.deepEqual(keycodes(4, "KeyK"), []);
  assert.deepEqual(keycodes(0, "Escape"), [[0, 4]]);
  assert.deepEqual(keycodes(0, "Nothing"), []);
  assert.deepEqual(input.messages({ t: "device", name: "volume_up" }, size).map((m) => m.readInt32BE(2)), [24, 24]);
  assert.deepEqual(input.messages({ t: "device", name: "memory_warning" }, size), []);
  // (not a control message: AndroidView turns it by adb)
  assert.deepEqual(input.messages({ t: "device", name: "rotate" }, size), []);
  assert.deepEqual(input.messages({ t: "pose", name: "open" }, size), []);
});

test("text: ASCII as keys, the rest pasted", () => {
  const input = new AndroidInput();
  const [ascii] = input.messages({ t: "text", text: "ok!" }, size);
  assert.deepEqual([ascii![0], ascii!.readUInt32BE(1), ascii!.subarray(5).toString()], [1, 3, "ok!"]);
  const [zh] = input.messages({ t: "text", text: "中文" }, size);
  assert.deepEqual([zh![0], zh!.readBigInt64BE(1), zh![9], zh!.readUInt32BE(10), zh!.subarray(14).toString()], [9, 0n, 1, 6, "中文"]);
  assert.deepEqual(input.messages({ t: "text", text: "" }, size), []);
});

test("Annex B to AVCC: start codes of both lengths, the config's units in its avcC", () => {
  const sps = [0x67, 0x42, 0xc0, 0x1f, 0xaa], pps = [0x68, 0xce], idr = [0x65, 0x88, 0x84];
  const nals = nalsOf(new Uint8Array([0, 0, 0, 1, ...sps, 0, 0, 1, ...pps, 0, 0, 0, 1, ...idr]));
  assert.deepEqual(nals.map((n) => [...n]), [sps, pps, idr]);
  assert.deepEqual([...avcCOf(nals)!], [1, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0, 5, ...sps, 1, 0, 2, ...pps]);
  assert.equal(avcCOf([new Uint8Array(idr)]), null);
  assert.deepEqual([...avccOf(nals)], [0, 0, 0, 3, ...idr]);
});

test("the video socket's stream, however it is cut", () => {
  const head = Buffer.alloc(1 + 64 + 4);
  const session = Buffer.alloc(12);
  session[0] = 0x80;
  session.writeUInt32BE(556, 4);
  session.writeUInt32BE(1280, 8);
  const packet = (flags: number, pts: number, data: number[]) => {
    const h = Buffer.alloc(12);
    h.writeBigUInt64BE(BigInt(pts), 0);
    h[0]! |= flags;
    h.writeUInt32BE(data.length, 8);
    return Buffer.concat([h, Buffer.from(data)]);
  };
  const whole = Buffer.concat([head, session, packet(0x40, 0, [1, 2]), packet(0x20, 500, [3]), packet(0, 533, [4, 5, 6])]);
  for (const cut of [whole.length, 1, 7]) {
    const sizes: unknown[] = [], packets: unknown[] = [];
    const stream = new ScrcpyStream((s) => sizes.push(s), (p) => packets.push([p.config, p.key, Number(p.pts), [...p.data]]));
    for (let at = 0; at < whole.length; at += cut) stream.heard(whole.subarray(at, at + cut));
    assert.deepEqual(sizes, [{ width: 556, height: 1280 }]);
    assert.deepEqual(packets, [[true, false, 0, [1, 2]], [false, true, 500, [3]], [false, false, 533, [4, 5, 6]]]);
  }
});

test("an emulator that has not booted yet is listed once it has, adb saying nothing more", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "android-screens-"));
  const booted = join(dir, "booted");
  const adb = join(dir, "adb");
  writeFileSync(adb, `#!/bin/sh
case "$*" in
  track-devices*) printf '0015emulator-5554\\tdevice\\n'; exec sleep 60 ;;
  *sys.boot_completed*) [ -e "${booted}" ] && echo 1 || echo 0 ;;
  *ro.serialno*) printf 'EMU\\nsdk\\n16\\nnull\\n' ;;
  *"emu avd name"*) printf 'pixel\\nOK\\n' ;;
  *"wm size"*) echo 'Physical size: 1080x2400' ;;
esac
`);
  chmodSync(adb, 0o755);
  const screens = makeScreens();
  const androids = new AndroidScreens({ screens, adb: () => adb, file: adb, lookAgain: 20 });
  const until = async (what: () => boolean) => {
    for (let i = 0; i < 500 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(what());
  };
  try {
    androids.start();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(screens.list(), []);
    writeFileSync(booted, "");
    await until(() => screens.list().length === 1);
    const [s] = screens.list();
    assert.deepEqual([s!.id, s!.title(), s!.size()], ["android:emulator-5554", "pixel · Android 16", { width: 1080, height: 2400 }]);
  } finally {
    androids.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adb's devices are followed as the screens are asked for, and let go of a while after with none there", { skip: process.platform === "win32" }, async () => {
  const { wall } = await import("../src/ops/fibers.ts");
  const after = wall.after;
  const due: [number, () => void][] = [];
  wall.after = (ms, f) => (due.push([ms, f]), () => {});
  const dir = mkdtempSync(join(tmpdir(), "android-rest-"));
  const adb = join(dir, "adb");
  const started = join(dir, "started");
  writeFileSync(adb, `#!/bin/sh
case "$*" in
  track-devices*) echo x >> "${started}"; printf '0000'; exec sleep 60 ;;
esac
`);
  chmodSync(adb, 0o755);
  const androids = new AndroidScreens({ screens: makeScreens(), adb: () => adb, file: adb });
  const runs = () => (existsSync(started) ? readFileSync(started, "utf8").split("\n").filter(Boolean).length : 0);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(runs(), 0, "not from the start");
    void androids.refresh();
    for (let i = 0; i < 100 && runs() === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(runs(), 1, "followed as asked for");
    // The while after it, none there: let go of, and not followed again by itself.
    for (const [ms, f] of due.splice(0)) if (ms >= 60_000) f();
    await new Promise((r) => setTimeout(r, 300));
    for (const [, f] of due.splice(0)) f();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(runs(), 1);
    void androids.refresh();
    for (let i = 0; i < 100 && runs() === 1; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(runs(), 2, "followed again as asked for again");
  } finally {
    wall.after = after;
    androids.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a viewer's rotate gets through the station's checks", () => {
  assert.deepEqual(parseInput({ t: "device", name: "rotate" }), { t: "device", name: "rotate" });
  assert.equal(parseInput({ t: "device", name: "turn" }), null);
});

test("the media volume its service says: the level and its most; none where it says none", () => {
  assert.deepEqual(volumeOf("[V] will print volume\n[V] volume is 7 in range [0..15]\n"), { level: 7, max: 15 });
  assert.deepEqual(volumeOf("volume is 0 in range [0..25]"), { level: 0, max: 25 });
  assert.equal(volumeOf("Error: no such service"), null);
  assert.equal(volumeOf("volume is 9 in range [0..0]"), null);
});

test("a viewer's volume: read again, or set to a level; nothing else", () => {
  assert.equal(parseVolume({ t: "volume" }), null);
  assert.equal(parseVolume({ t: "volume", level: 4 }), 4);
  for (const v of [{ t: "volume", level: -1 }, { t: "volume", level: 1.5 }, { t: "volume", level: "3" }, { t: "scale", percent: 100 }, null]) assert.equal(parseVolume(v), undefined, JSON.stringify(v));
});

test("a device's volume: read from its music stream, set within its range and read back", async () => {
  const asked: string[] = [];
  let level = 5;
  const adb = {
    run: async (args: string[]) => {
      const line = args.join(" ");
      asked.push(line);
      const set = /--set (\d+)/.exec(line);
      if (set) level = Number(set[1]);
      return `[V] volume is ${level} in range [0..15]`;
    },
  };
  const screen = new AndroidScreen({ id: "android:emulator-5554", title: "t", size, panels: [], adb: adb as any, file: "/nonexistent", changed: () => {} });
  assert.deepEqual(await screen.volume(), { level: 5, max: 15 });
  assert.match(asked[0], /^shell cmd media_session volume --stream 3 --get/);
  assert.deepEqual(await screen.setVolume(12), { level: 12, max: 15 });
  assert.deepEqual(await screen.setVolume(40), { level: 15, max: 15 });
  assert.ok(asked.some((a) => a.includes("cmd audio set-volume 3 15") && a.includes("--stream 3 --set 15")));
});

test("adb's tracking: lists cut however they come, many at once, and a stray line dropped up to its end", () => {
  const block = (lines: string) => Buffer.byteLength(lines).toString(16).padStart(4, "0") + lines;
  const one = block("emulator-5554\tdevice product:a\n");
  const two = block("emulator-5554\tdevice\nR5CT10ABCDE\toffline\n");
  const all = Buffer.from(one + block("") + two);
  // Cut at every byte: the same lists come out, in order, with nothing left over.
  let carry: Buffer = Buffer.alloc(0);
  const lists: string[][] = [];
  for (const c of all) {
    const got = tracked(Buffer.concat([carry, Buffer.from([c])]));
    carry = got.rest;
    lists.push(...got.lists);
    assert.equal(got.junk, 0);
  }
  assert.deepEqual(lists, [["emulator-5554"], [], ["emulator-5554"]]);
  assert.equal(carry.length, 0);
  assert.deepEqual(tracked(all).lists, lists);
  // Upper case digits are a length too; a stray line (adb starting its server, a `0a* ` that is no length) is dropped, the
  // lists after it are read, and a part of a list stays for what follows.
  const upper = block("x".repeat(10) + "\n" + "emulator-5554\tdevice\n").replace(/^[0-9a-f]{4}/, (h) => h.toUpperCase());
  const got = tracked(Buffer.from(`* daemon not running; starting now at tcp:5037\n0a* a line\n${upper}${one.slice(0, 7)}`));
  assert.deepEqual({ ...got, rest: got.rest.toString() }, { lists: [["emulator-5554"]], rest: one.slice(0, 7), junk: 2, discarding: false });
  // A stray line not ended yet waits for its end.
  assert.deepEqual(tracked(Buffer.from("* daemon sta")), { lists: [], rest: Buffer.from("* daemon sta"), junk: 1, discarding: false });
  assert.deepEqual(tracked(Buffer.from("* daemon sta\n0000")), { lists: [[]], rest: Buffer.alloc(0), junk: 1, discarding: false });
});

test("adb's tracking: a list's length is its bytes, not its characters", () => {
  const body = "emulator-5554\tdevice product:é日本\nR5CT10ABCDE\tdevice\n";
  assert.notEqual(Buffer.byteLength(body), body.length);
  const bytes = Buffer.from(Buffer.byteLength(body).toString(16).padStart(4, "0") + body);
  const got = tracked(bytes);
  assert.deepEqual(got.lists, [["emulator-5554", "R5CT10ABCDE"]]);
  assert.equal(got.rest.length, 0);
  // Cut inside a multi-byte character: the list waits for its last byte.
  const cut = tracked(bytes.subarray(0, bytes.length - 3));
  assert.deepEqual(cut.lists, []);
  assert.equal(tracked(Buffer.concat([cut.rest, bytes.subarray(bytes.length - 3)])).lists.length, 1);
});

test("adb's tracking: a line past the kept words is dropped up to its real end, whichever chunk that is in", () => {
  const long = Buffer.from("x".repeat(5000));
  const first = tracked(long);
  assert.deepEqual({ lists: first.lists, junk: first.junk, discarding: first.discarding, rest: first.rest.length }, { lists: [], junk: 1, discarding: true, rest: 0 });
  // More of the same line, with a header-like start (`0009` ...): still the line's, not a list.
  const more = tracked(Buffer.from("0009abc def "), first.discarding);
  assert.deepEqual({ lists: more.lists, discarding: more.discarding, rest: more.rest.length }, { lists: [], discarding: true, rest: 0 });
  // Its end, and a list right after.
  const list = "emulator-5554\tdevice\n";
  const end = tracked(Buffer.from(`tail\n${Buffer.byteLength(list).toString(16).padStart(4, "0")}${list}`), more.discarding);
  assert.deepEqual({ lists: end.lists, discarding: end.discarding, rest: end.rest.length }, { lists: [["emulator-5554"]], discarding: false, rest: 0 });
});

test("the ends of a device's captures: quick ones are met RESTARTS_MOST times, the next said; views that die together count once", () => {
  const strikes = new CaptureStrikes();
  let now = 1_000_000;
  // (each opened after the end before it)
  const quick = () => strikes.strike((now += 10_000), now - 1_000, 1_000);
  assert.deepEqual([quick(), quick(), quick()], [true, true, true]);
  assert.equal(RESTARTS_MOST, 3);
  assert.equal(quick(), false);
  // Said, and the count starts over.
  assert.deepEqual([quick(), quick(), quick(), quick()], [true, true, true, false]);
  // Together: the one end, whatever it was said (the verdict of the first is the others'): opened before it.
  const together = new CaptureStrikes();
  assert.deepEqual([together.strike(5_000, 4_900, 100), together.strike(5_000 + TOGETHER - 1, 4_950, 100)], [true, true]);
  assert.deepEqual([together.strike(20_000, 19_900, 100), together.strike(30_000, 29_900, 100), together.strike(40_000, 39_900, 100)], [true, true, false]);
  assert.equal(together.strike(40_000 + TOGETHER - 1, 39_950, 100), false);
});

test("the ends of a device's captures: reopened views 500 ms apart each count; a steady one starts the count over", () => {
  // A view the client opened again after the end before it is an end of its own, however soon it ends.
  const quick = new CaptureStrikes();
  assert.deepEqual([0, 500, 1000, 1500].map((t) => quick.strike(10_000 + t, 10_000 + t - 100, 100)), [true, true, true, false]);
  // A capture that lived STEADY was no quick end: a full RESTARTS_MOST quick ends follow it, the next is said.
  const steady = new CaptureStrikes();
  for (let i = 0; i < RESTARTS_MOST; i++) assert.equal(steady.strike(i * 10_000 + 10_000, i * 10_000 + 9_900, 100), true);
  assert.equal(steady.strike(100_000, 100_000 - STEADY, STEADY), true);
  assert.deepEqual([110_000, 120_000, 130_000, 140_000].map((t) => steady.strike(t, t - 100, 100)), [true, true, true, false]);
});

test("what a program said is kept as its tail, and shown as the last 500 characters", () => {
  assert.equal(tailOf("a".repeat(5000) + "end").length, 4096);
  assert.ok(tailOf("a".repeat(5000) + "end").endsWith("end"));
  assert.equal(wordsOf(`  ${"a".repeat(900)}Caused by: x \n`).length, 500);
  assert.ok(wordsOf(`${"a".repeat(900)}Caused by: x\n`).endsWith("Caused by: x"));
});

/// A view started on a device whose program is a process the test ends, its tunnel a port that says a byte to each connection.
async function started(strikes = new CaptureStrikes()) {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => (s.on("error", () => {}), sockets.push(s), s.write(Buffer.from([0]))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const program = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
  program.stdout = new EventEmitter();
  program.stderr = new EventEmitter();
  program.kill = () => {};
  const adb = { run: async (args: string[]) => (args[0] === "forward" && args[1] === "tcp:0" ? String(port) : ""), shell: () => program as never };
  let ended = 0;
  const view = new AndroidView(adb, () => ended++, () => {}, strikes);
  await view.start("/scrcpy-server", { maxSide: 1280, bitrate: 1_000_000, wake: false });
  return { view, program, sockets, strikes, ended: () => ended, close: () => (sockets.forEach((s) => s.destroy()), server.close()) };
}

test("a view whose program ends: to be opened again, its words kept; one its session or its device ended is not", async () => {
  const a = await started();
  try {
    a.program.stderr.emit("data", "[server] ERROR: Exception on thread\nCaused by: encoder failed");
    a.program.emit("close", 1);
    assert.equal(a.view.reopen(), true);
    assert.equal(a.view.reopen(), true);
    assert.match(a.view.why()!, /^scrcpy ended with 1: .*Caused by: encoder failed$/s);
    assert.equal(a.ended(), 1);
    assert.equal(await a.view.next(), null);
  } finally {
    a.close();
  }
  // Its session ends it: not an end of the capture, not counted.
  const b = await started();
  try {
    b.view.close();
    assert.equal(b.view.reopen(), undefined);
    assert.equal(b.strikes.strike(1_000_000, 999_999, 1), true);
  } finally {
    b.close();
  }
  // Its device left adb.
  const c = await started();
  try {
    c.view.gone();
    assert.equal(c.view.reopen(), undefined);
  } finally {
    c.close();
  }
  // Its video socket ends under it: the capture ended.
  const d = await started();
  try {
    d.sockets[0]!.destroy();
    assert.equal(await d.view.next(), null);
    assert.equal(d.view.reopen(), true);
    assert.equal(d.view.why(), "the video connection closed");
  } finally {
    d.close();
  }
});

test("a device's views share the count of quick ends of its captures: two ending together are one", async () => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => (s.on("error", () => {}), sockets.push(s), s.write(Buffer.from([0]))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const programs: (EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void })[] = [];
  const adb = {
    run: async (args: string[]) => (args[0] === "forward" && args[1] === "tcp:0" ? String(port) : ""),
    shell: () => {
      const program = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
      programs.push(program);
      return program as never;
    },
  };
  const screen = new AndroidScreen({ id: "android:emulator-5554", title: "t", size, panels: [], adb: adb as any, file: "/nonexistent", changed: () => {} });
  try {
    const open = async () => (await screen.open({ maxWidth: 1000, maxHeight: 1000, codecs: ["h264"] })) as AndroidView;
    // Two views of the device, its program ended under both: one end of the capture, so both are opened again.
    const a = await open();
    const b = await open();
    for (const program of programs.splice(0)) program.emit("close", 1);
    assert.deepEqual([a.reopen(), b.reopen()], [true, true]);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
});

test("an end of a capture is counted as it comes, not as its session asks: two views ended together, then quick ones", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => (s.on("error", () => {}), sockets.push(s), s.write(Buffer.from([0]))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  let programs: EventEmitter[] = [];
  const adb = {
    run: async (args: string[]) => (args[0] === "forward" && args[1] === "tcp:0" ? String(port) : ""),
    shell: () => {
      const program = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
      programs.push(program);
      return program as never;
    },
  };
  const screen = new AndroidScreen({ id: "android:emulator-5554", title: "t", size, panels: [], adb: adb as any, file: "/nonexistent", changed: () => {} });
  const open = async () => (await screen.open({ maxWidth: 1000, maxHeight: 1000, codecs: ["h264"] })) as AndroidView;
  // (each opened after the end before it, and ended a second later)
  const ended = async (views: number) => {
    const opened: AndroidView[] = [];
    for (let i = 0; i < views; i++) opened.push(await open());
    t.mock.timers.tick(1_000);
    for (const program of programs) program.emit("close", 1);
    programs = [];
    t.mock.timers.tick(5_000);
    return opened;
  };
  try {
    const views = [...(await ended(2)), ...(await ended(1)), ...(await ended(1)), ...(await ended(1))];
    // Asked in any order, long after: each has the answer of its own end.
    const said = new Map([...views].reverse().map((view) => [view, view.reopen()]));
    assert.deepEqual(views.map((view) => said.get(view)), [true, true, true, true, false]);
    // One its session ends, and one whose device left, are no ends of a capture.
    const [mine, left] = [await open(), await open()];
    mine.close();
    left.gone();
    assert.deepEqual([mine.reopen(), left.reopen()], [undefined, undefined]);
    assert.deepEqual((await Promise.all([ended(1)])).flat().map((view) => view.reopen()), [true]);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
});

test("a steady view asked about long after its end still starts the count over where it ended", async (t) => {
  // (seconds; the steady one ends at 100, its session asks at 103.9, after a view that opened and ended meanwhile)
  t.mock.timers.enable({ apis: ["Date"], now: 50_000 });
  const strikes = new CaptureStrikes();
  const steady = await started(strikes);
  const ends: Awaited<ReturnType<typeof started>>[] = [steady];
  const quick = async (second: number) => {
    t.mock.timers.setTime(second * 1000 - 500);
    const a = await started(strikes);
    ends.push(a);
    t.mock.timers.setTime(second * 1000);
    a.program.emit("close", 1);
    return a.view.reopen();
  };
  try {
    assert.deepEqual([await quick(90), await quick(93), await quick(96)], [true, true, true]);
    t.mock.timers.setTime(100_000);
    steady.program.emit("close", 1);
    assert.equal(await quick(103), true);
    t.mock.timers.setTime(103_900);
    assert.equal(steady.view.reopen(), true);
  } finally {
    for (const a of ends) a.close();
  }
});

/// A view's adb whose commands a test holds and reads: what it was asked, and the program it runs (ended by the test).
function held(o: { port?: number; hold?: Record<string, Promise<void>>; said?: string; error?: Error } = {}) {
  const calls: string[] = [];
  const program = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; killed: boolean; kill(): void };
  program.stdout = new EventEmitter();
  program.stderr = new EventEmitter();
  program.killed = false;
  program.kill = () => {
    program.killed = true;
  };
  const adb = {
    run: async (args: string[]) => {
      calls.push(args.join(" "));
      await o.hold?.[args[0]!];
      return args[0] === "forward" && args[1] === "tcp:0" ? String(o.port ?? 1) : "";
    },
    shell: () => {
      calls.push("shell program");
      // (as the program starts: what it says, and its error, are heard by whoever listened as it was made)
      queueMicrotask(() => {
        if (o.said !== undefined) program.stderr.emit("data", o.said);
        if (o.error !== undefined) program.emit("error", o.error);
      });
      return program as never;
    },
  };
  return { adb, calls, program };
}

const START = { maxSide: 1280, bitrate: 1_000_000, wake: false };

test("a view ended while its file is pushed: it stops there, takes its file off and starts no program", async () => {
  let release = () => {};
  const push = new Promise<void>((resolve) => (release = resolve));
  const h = held({ hold: { push } });
  const view = new AndroidView(h.adb, () => {}, () => {});
  const failed = assert.rejects(view.start("/scrcpy-server", START), /ended/);
  view.gone();
  release();
  await failed;
  assert.equal(h.calls.some((c) => c.startsWith("forward tcp:0")), false);
  assert.equal(h.calls.includes("shell program"), false);
  assert.ok(h.calls.some((c) => /^shell rm -f \/data\/local\/tmp\/stillfail-scrcpy-[0-9a-f]+\.jar$/.test(c)));
});

test("a view ended as its tunnel is made: the program is not run, the tunnel and the file taken off", async () => {
  let release = () => {};
  const forward = new Promise<void>((resolve) => (release = resolve));
  const h = held({ port: 4242, hold: { forward } });
  const view = new AndroidView(h.adb, () => {}, () => {});
  const failed = assert.rejects(view.start("/scrcpy-server", START), /ended/);
  await new Promise((resolve) => setImmediate(resolve));
  view.close();
  release();
  await failed;
  assert.equal(h.calls.includes("shell program"), false);
  assert.ok(h.calls.includes("forward --remove tcp:4242"));
  assert.ok(h.calls.some((c) => c.startsWith("shell rm -f ")));
});

test("a program that adb could not start is an end of the capture, not a crash: its error is heard before its streams", async () => {
  const h = held({ port: 1, error: new Error("spawn adb ENOENT") });
  const view = new AndroidView(h.adb, () => {}, () => {});
  await assert.rejects(view.start("/scrcpy-server", START), /adb could not run the program: spawn adb ENOENT/);
  assert.ok(h.program.listenerCount("error") > 0);
  assert.ok(h.calls.some((c) => c.startsWith("shell rm -f ")));
});

test("a view whose tunnel refuses the control connection says what the program said", async () => {
  const server = net.createServer((s) => {
    s.write(Buffer.from([0]));
    // (it takes the video connection only: the control's is refused)
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const h = held({ port: (server.address() as net.AddressInfo).port, said: "ERROR: Caused by: encoder failed" });
  const view = new AndroidView(h.adb, () => {}, () => {});
  await assert.rejects(view.start("/scrcpy-server", START), /ECONNREFUSED.*Caused by: encoder failed/s);
});

test("a view whose opening has no time left runs nothing", async () => {
  const h = held({ port: 1 });
  const view = new AndroidView(h.adb, () => {}, () => {});
  await assert.rejects(view.start("/scrcpy-server", { ...START, by: 0 }), /did not open in time/);
  assert.deepEqual(h.calls, []);
});

/// An adb whose command `at` does not answer until it is stopped, and what it is asked.
function stuck(at: string, o: { port?: number; tunnels?: () => string } = {}) {
  const h = held(o);
  const reached: { now(): void; wait: Promise<void> } = { now: () => {}, wait: Promise.resolve() };
  reached.wait = new Promise((resolve) => (reached.now = resolve));
  const adb: Adb = {
    run: (args, limits) => {
      if (args.join(" ").startsWith(at)) {
        h.calls.push(args.join(" "));
        reached.now();
        return new Promise((_, reject) => {
          if (limits?.signal === undefined) return reject(new Error("given nothing that stops it"));
          limits.signal.addEventListener("abort", () => reject(new Error("adb was stopped")));
        });
      }
      if (args[1] === "--list") {
        h.calls.push(args.join(" "));
        return Promise.resolve(o.tunnels!());
      }
      return h.adb.run(args);
    },
    shell: () => h.adb.shell(),
  };
  return { adb, calls: h.calls, program: h.program, reached: reached.wait };
}

/// The commands with the view's own number left out.
const plain = (calls: string[]) => calls.map((c) => c.replace(/(scrcpy[-_])[0-9a-f]{8}/, "$1N").replace(/ [^ ]*\.jar$/, " JAR"));

test("a view's opening is cut by its one deadline in whichever command it is, and leaves nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const h = stuck("push");
  const view = new AndroidView(h.adb, () => {}, () => {});
  const failed = assert.rejects(view.start("/scrcpy-server", { ...START, by: 1_004_000 }), /did not open in time/);
  await h.reached;
  t.mock.timers.tick(3_999);
  assert.deepEqual(plain(h.calls), ["push /scrcpy-server JAR"]);
  t.mock.timers.tick(1);
  await failed;
  assert.deepEqual(plain(h.calls), ["push /scrcpy-server JAR", "shell rm -f JAR"]);
});

test("a view stopped as adb makes its tunnel takes the tunnel off by its name: adb had not said its port", async () => {
  let name = "";
  const h = stuck("forward tcp:0", { tunnels: () => `emulator-5556 tcp:4000 localabstract:scrcpy_0\nemulator-5554 tcp:4242 ${name}\n` });
  const client = new AbortController();
  const view = new AndroidView(h.adb, () => {}, () => {});
  const failed = assert.rejects(view.start("/scrcpy-server", { ...START, signal: client.signal }), /ended while it opened/);
  await h.reached;
  name = h.calls.at(-1)!.split(" ")[2]!;
  client.abort();
  await failed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(plain(h.calls).sort(), ["forward --list", "forward --remove tcp:4242", "forward tcp:0 localabstract:scrcpy_N", "push /scrcpy-server JAR", "shell rm -f JAR"]);
});

test("a client that goes while the view's program starts stops the program and its tunnel at once", async () => {
  const client = new AbortController();
  // (nothing listens on the port: the view goes on dialing it)
  const h = held({ port: 1 });
  const shell = h.adb.shell;
  h.adb.shell = () => {
    setImmediate(() => client.abort());
    return shell();
  };
  const view = new AndroidView(h.adb, () => {}, () => {});
  await assert.rejects(view.start("/scrcpy-server", { ...START, signal: client.signal }), /ended while it opened/);
  assert.equal(h.program.killed, true);
  assert.deepEqual(plain(h.calls), ["push /scrcpy-server JAR", "forward tcp:0 localabstract:scrcpy_N", "shell program", "forward --remove tcp:1", "shell rm -f JAR"]);
});

test("the count of quick ends is by when they came, whichever order they are told in", () => {
  // (times in seconds, each an end of its own; more than RESTARTS_MOST of them in a row)
  for (const order of [[1, 4, 7, 10], [4, 1, 7, 10], [10, 7, 4, 1], [7, 10, 1, 4]]) {
    const strikes = new CaptureStrikes();
    assert.deepEqual(order.map((s) => strikes.strike(s * 1000, s * 1000 - 500, 500)), [true, true, true, false], order.join());
  }
  // Two that die together are one, told in either order, others told between them or not.
  for (const order of [[1, 1.5, 4, 7], [1.5, 4, 1, 7], [7, 1.5, 4, 1]]) {
    const strikes = new CaptureStrikes();
    assert.deepEqual(order.map((s) => strikes.strike(s * 1000, 500, 500)), [true, true, true, true], order.join());
    assert.equal(strikes.strike(10_000, 9_500, 500), false, order.join());
  }
  // One that lived STEADY starts the count over where it came, told in its turn or after those that came later.
  const at = (s: number, lived: number) => [s * 1000, s * 1000 - lived, lived] as const;
  for (const steadyAt of [1, 2, 3]) {
    const strikes = new CaptureStrikes();
    const told = [at(101, 500), at(104, 500), at(110, 500)];
    told.splice(steadyAt, 0, at(107, STEADY));
    for (const end of told) assert.equal(strikes.strike(...end), true);
    assert.deepEqual([at(113, 500), at(116, 500), at(119, 500)].map((end) => strikes.strike(...end)), [true, true, false], String(steadyAt));
  }
});

test("a look at a device keeps to its 10 seconds: each command given what is left, none run once it is spent", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sf-look-"));
  const path = process.env.PATH;
  try {
    const ran = join(dir, "ran");
    writeFileSync(ran, "");
    const script = (name: string, body: string) => (writeFileSync(join(dir, name), `#!/bin/sh\n${body}`), chmodSync(join(dir, name), 0o755), join(dir, name));
    const adb = script("adb", `echo "$*" >> '${ran}'\ncase "$*" in *boot_completed*) echo 1;; *serialno*) printf 'S\\nPhone\\n16\\nnull\\n';; *"wm size"*) echo 'Physical size: 1000x2000';; esac\n`);
    script("ps", `echo ps >> '${ran}'\n`);
    process.env.PATH = `${dir}:/bin:/usr/bin`;
    const commands = () => readFileSync(ran, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => l.replace(/^-s \S+ (shell )?/, "").replace(/;.*/, ""));
    /// (each command takes `each` ms of the look)
    const look = async (each: number) => {
      writeFileSync(ran, "");
      const limits: number[] = [];
      const after = wall.after;
      const mocks = [
        t.mock.method(wall, "now", () => 1_000_000 + each * commands().length),
        t.mock.method(wall, "after", (ms: number, f: () => void) => (limits.push(ms), after(ms, f))),
      ];
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => child.emit("close", 0) });
      const screens = makeScreens();
      const androids = new AndroidScreens({ screens, adb: () => adb, file: "/scrcpy-server", timer: { now: () => 0, after: () => () => {} }, follow: () => child as never });
      const refreshed = androids.refresh();
      child.stdout.emit("data", "0015emulator-5554\tdevice\n");
      await refreshed;
      const listed = screens.list().length;
      androids.close();
      for (const m of mocks) m.mock.restore();
      return { listed, limits };
    };
    const slow = await look(4_000);
    assert.deepEqual(commands(), ["getprop sys.boot_completed", "getprop ro.serialno", "emu avd name"]);
    assert.deepEqual(slow, { listed: 0, limits: [5_000, 5_000, 2_000] });
    // (what is not needed to list it is left out)
    const late = await look(2_400);
    assert.deepEqual(commands(), ["getprop sys.boot_completed", "getprop ro.serialno", "emu avd name", "wm size", "dumpsys display"]);
    assert.deepEqual(late, { listed: 1, limits: [5_000, 5_000, 2_000, 2_800, 400] });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
});
