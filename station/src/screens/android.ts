// Android emulators and phones on this machine's adb as screen sources (`android:<id>`
// "Android"): a touchscreen as an iOS Simulator is (kind `simulator`), its pictures and input through scrcpy's program
// on the device (./scrcpy-server, its version pinned: its protocol is its own and changes between releases). A phone
// lent to a chat is in that grant's adb server (adb/servers.ts), not here.
import { type ChildProcess, type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import { type FindOptions, ScreenRefused } from "./hub.ts";
import type { Panel } from "./sim-mask.ts";
import type { Frame, FrameConfig, ScreenInput, ScreenSource, ScreenVideo, ScreenView, ScreenVolume, Screens, ViewOptions } from "./source.ts";

/// The version of ./scrcpy-server: it refuses to run under any other name.
export const SERVER_VERSION = "5.0.1";
/// scrcpy's server: beside this module in src, and beside main.js (this module bundled into it) in a release.
export const SERVER_FILE = fileURLToPath(import.meta.url.endsWith(".ts") ? new URL("../../assets/screens/scrcpy-server", import.meta.url) : new URL("./scrcpy-server", import.meta.url));
/// How long a view's program has to start listening on the device.
const CONNECT_TIMEOUT = 15_000;
/// How long a look at a device is given (a phone over Wi-Fi may be slow, one that has gone never answers).
const ADB_TIMEOUT = 15_000;
/// How long all of one look at a device is given: under GONE_AFTER, so a device that came back on a new serial is looked at
/// (and bound back) within its grace even where its commands answer slowly.
const LOOK_MOST = 10_000;
/// How long after `adb track-devices` ended it is started again. With what adb takes to come back (a few seconds), it is
/// well under GONE_AFTER: a device is not let go of for an adb server that restarts.
export const FOLLOW_AGAIN = 5_000;
/// How long after a device could not be looked at it is looked at again (adb has an emulator long before it has booted).
const LOOK_AGAIN = 3_000;
/// How long a device that is not on adb (gone from its list, not `device`, or its list not followed for a while) keeps its
/// screen, its source and its views: it comes back in place (by its id under a new serial too). Over this it is gone to
/// them. More than FOLLOW_AGAIN and adb's own restart, and with FIRST_LOOK_MOST under the 30 s a client waits for a view
/// to open (`SOCKET_OPEN_MS`), so a view opened while a device is away waits for it, then says it is not there.
export const GONE_AFTER = 15_000;
/// How long, while the devices' first list of a run of `track-devices` is not looked at yet, the screens' list and a
/// view's opening wait for it (none where there is no adb).
export const FIRST_LOOK_MOST = 5_000;
/// How long a device's leaving adb is waited for once a step of its view's opening broke: its tracking tells it a moment
/// after.
export const TOLD_MOST = 100;
/// A capture that lived this long is no quick end.
export const STEADY = 30_000;
/// How many quick ends in a row of a device's captures are met by opening the view again, before one is said with its words.
export const RESTARTS_MOST = 3;
/// Ends of one device's captures within this of the one counted are that one (its views die together).
export const TOGETHER = 2_000;
/// The most of a program's or adb's own words kept, and of them shown.
const SAID_KEPT = 4096;
const SAID_SHOWN = 500;
/// How long adb's devices are followed after the screens were last asked for, none of them there: followed from the
/// station's start, adb's server and `track-devices` ran even on machines without a device. One listed once keeps them
/// followed for good (AndroidScreens).
export const FOLLOWED_FOR = 10 * 60_000;
/// Encoded frames kept for a view that asks slowly: past this they are dropped up to a new key frame (a delta dropped
/// alone would break every frame after it).
const QUEUE_MOST = 30;
/// What a view is encoded at, by the side scrcpy is asked for (sideOf): its encoder takes no new rate while it runs, so a
/// view cannot start low and climb as the pace asks of a helper's. A phone's UI stays sharp at these where 1.5 Mbit/s
/// (the pace's start, which this took before) left 1280 and up soft; a still screen sends nothing at any of them.
export function bitrateOf(side: number): number {
  return side <= 480 ? 2_000_000 : side <= 720 ? 3_000_000 : side <= 1080 ? 5_000_000 : side <= 1440 ? 7_000_000 : 8_000_000;
}
/// A preview (a link's card): about two pictures a second, small and cheap.
export const PEEK_FPS = 2;
export const PEEK_BITRATE = 300_000;
/// The most previews of this machine's devices running at once, besides the views: each is a run of scrcpy and an
/// encoder on a device, and a video decoder in the client showing its card (a page of cards would use up a phone's
/// hardware decoders). One more is refused (503) and its card asks again later.
export const PEEKS_MOST = 2;
/// What a view opened to drive shows at least, however small the window it opened in: scrcpy cannot change its size
/// without starting over.
const LEAST_SIDE = 1280;
const MOST_SIDE = 2560;
/// How far apart two width-to-height ratios are the one shape (a picture's size is rounded to multiples of 8).
const SAME_SHAPE = 0.02;
const SCROLL_MOST = 16;
/// A page's wheel pixels in one notch of Android's AXIS_SCROLL.
const WHEEL_NOTCH = 100;

// Control messages (scrcpy's ControlMessage.java)
const CONTROL_KEY = 0, CONTROL_TEXT = 1, CONTROL_TOUCH = 2, CONTROL_SCROLL = 3, CONTROL_CLIPBOARD = 9, CONTROL_RESET = 17;
const TOUCH_DOWN = 0, TOUCH_UP = 1, TOUCH_MOVE = 2;
/// scrcpy's POINTER_ID_GENERIC_FINGER: a finger, not its mouse.
const FINGER = -2n;
const TEXT_MOST = 300;
/// The display turned a quarter (out of following the sensor, as a person's own lock does).
const ROTATE = `case "$(wm user-rotation)" in "lock 1") n=2;; "lock 2") n=3;; "lock 3") n=0;; *) n=1;; esac; wm user-rotation lock $n`;

const KEY_HOME = 3, KEY_BACK = 4, KEY_VOLUME_UP = 24, KEY_VOLUME_DOWN = 25, KEY_POWER = 26, KEY_APP_SWITCH = 187;

/// A page's KeyboardEvent.code → Android's KeyEvent keycode. Escape is the device's back, as the emulator's has it.
export const KEYCODES: Record<string, number> = {
  ...Object.fromEntries([..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c, i) => [`Key${c}`, 29 + i])),
  ...Object.fromEntries([..."0123456789"].map((c, i) => [`Digit${c}`, 7 + i])),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 131 + i])),
  Enter: 66, NumpadEnter: 66, Escape: KEY_BACK, Backspace: 67, Tab: 61, Space: 62, Minus: 69, Equal: 70, BracketLeft: 71,
  BracketRight: 72, Backslash: 73, Semicolon: 74, Quote: 75, Backquote: 68, Comma: 55, Period: 56, Slash: 76, CapsLock: 115,
  Insert: 124, Home: 122, PageUp: 92, Delete: 112, End: 123, PageDown: 93, ArrowRight: 22, ArrowLeft: 21, ArrowDown: 20,
  ArrowUp: 19, ShiftLeft: 59, ShiftRight: 60, ControlLeft: 113, ControlRight: 114, AltLeft: 57, AltRight: 58, MetaLeft: 117,
  MetaRight: 118,
};

/// A ScreenInput's `mods` (bit 0 alt, 1 ctrl, 2 meta, 3 shift) as Android's meta state, each with its left key's bit.
export function metaOf(mods: number): number {
  return ((mods & 1) !== 0 ? 0x12 : 0) | ((mods & 2) !== 0 ? 0x3000 : 0) | ((mods & 4) !== 0 ? 0x30000 : 0) | ((mods & 8) !== 0 ? 0x41 : 0);
}

const clamp = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

/// A person's input (source.ts `ScreenInput`) as scrcpy's control messages: the left button held is a finger, a wheel
/// the device's scroll, a key its keycode. Simulator.app's shortcuts, which the app's device buttons send, press this
/// device's. Text goes as keys while they are ASCII, else pasted (over what its clipboard held, as an iOS Simulator's).
export class AndroidInput {
  #finger = false;

  messages(e: ScreenInput, size: { width: number; height: number }): Buffer[] {
    switch (e.t) {
      case "pointer": {
        const left = (e.buttons & 1) === 1;
        if (!this.#finger) {
          if (e.kind !== "down" || !left) return [];
          this.#finger = true;
          return [touch(TOUCH_DOWN, e.x, e.y, size)];
        }
        if (left && e.kind !== "up") return [touch(TOUCH_MOVE, e.x, e.y, size)];
        this.#finger = false;
        return [touch(TOUCH_UP, e.x, e.y, size)];
      }
      case "wheel":
        return e.dx === 0 && e.dy === 0 ? [] : [scroll(e.x, e.y, e.dx, e.dy, size)];
      case "key":
        return this.#key(e.kind === "down", e.code, e.mods);
      case "text":
        return textMessages(e.text);
      case "device":
        return e.name === "volume_up" ? press(KEY_VOLUME_UP) : e.name === "volume_down" ? press(KEY_VOLUME_DOWN) : [];
      case "pose":
      case "button":
      case "gamepad":
      case "gamepadMode":
        return [];
    }
  }

  #key(down: boolean, code: string, mods: number): Buffer[] {
    const meta = (mods & 4) !== 0, shift = (mods & 8) !== 0, ctrl = (mods & 2) !== 0, alt = (mods & 1) !== 0;
    if (meta && !alt) {
      const button = ctrl ? (shift && code === "KeyH" ? KEY_APP_SWITCH : null)
        : shift && code === "KeyH" ? KEY_HOME : !shift && code === "KeyL" ? KEY_POWER : null;
      if (button !== null) return down ? press(button) : [];
      // (its software keyboard shows by itself as a field takes the focus)
      if (!ctrl && !shift && code === "KeyK") return [];
    }
    const keycode = KEYCODES[code];
    return keycode === undefined ? [] : [key(down, keycode, metaOf(mods))];
  }
}

function key(down: boolean, keycode: number, meta: number): Buffer {
  const b = Buffer.alloc(14);
  b[0] = CONTROL_KEY;
  b[1] = down ? 0 : 1;
  b.writeInt32BE(keycode, 2);
  b.writeInt32BE(0, 6);
  b.writeInt32BE(meta, 10);
  return b;
}

const press = (keycode: number): Buffer[] => [key(true, keycode, 0), key(false, keycode, 0)];

function position(b: Buffer, at: number, x: number, y: number, size: { width: number; height: number }) {
  b.writeInt32BE(Math.min(size.width - 1, Math.round(clamp(x) * size.width)), at);
  b.writeInt32BE(Math.min(size.height - 1, Math.round(clamp(y) * size.height)), at + 4);
  b.writeUInt16BE(size.width, at + 8);
  b.writeUInt16BE(size.height, at + 10);
}

function touch(action: number, x: number, y: number, size: { width: number; height: number }): Buffer {
  const b = Buffer.alloc(32);
  b[0] = CONTROL_TOUCH;
  b[1] = action;
  b.writeBigInt64BE(FINGER, 2);
  position(b, 10, x, y, size);
  b.writeUInt16BE(action === TOUCH_UP ? 0 : 0xffff, 22);
  return b;
}

/// A notch's share of [-16, 16] as scrcpy's 16-bit fixed point. A wheel's dy down is the page's content going up: a
/// negative AXIS_VSCROLL.
function scrollAxis(pixels: number): number {
  const notches = Math.max(-SCROLL_MOST, Math.min(SCROLL_MOST, pixels / WHEEL_NOTCH));
  return Math.max(-32768, Math.min(32767, Math.round((notches / SCROLL_MOST) * 32768)));
}

function scroll(x: number, y: number, dx: number, dy: number, size: { width: number; height: number }): Buffer {
  const b = Buffer.alloc(21);
  b[0] = CONTROL_SCROLL;
  position(b, 1, x, y, size);
  b.writeInt16BE(scrollAxis(dx), 13);
  b.writeInt16BE(scrollAxis(-dy), 15);
  return b;
}

function textMessages(text: string): Buffer[] {
  if (text === "") return [];
  const utf8 = Buffer.from(text, "utf8");
  if (utf8.length <= TEXT_MOST && /^[\x20-\x7e]*$/.test(text)) {
    const head = Buffer.alloc(5);
    head[0] = CONTROL_TEXT;
    head.writeUInt32BE(utf8.length, 1);
    return [Buffer.concat([head, utf8])];
  }
  const head = Buffer.alloc(14);
  head[0] = CONTROL_CLIPBOARD;
  head[9] = 1; // paste, after a sequence of 0 (no answer asked)
  head.writeUInt32BE(utf8.length, 10);
  return [Buffer.concat([head, utf8])];
}

/// The NAL units of an Annex B stream, without their start codes.
export function nalsOf(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = -1;
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
    if (start >= 0) out.push(data.subarray(start, data[i - 1] === 0 ? i - 1 : i));
    start = i + 3;
    i += 2;
  }
  if (start >= 0) out.push(data.subarray(start));
  return out;
}

/// The avcC of an H.264 stream's SPS and PPS; null without both.
export function avcCOf(nals: Uint8Array[]): Uint8Array | null {
  const sps = nals.find((n) => (n[0]! & 0x1f) === 7);
  const pps = nals.find((n) => (n[0]! & 0x1f) === 8);
  if (sps === undefined || pps === undefined || sps.length < 4) return null;
  const out = Buffer.alloc(11 + sps.length + pps.length);
  out[0] = 1;
  out[1] = sps[1]!;
  out[2] = sps[2]!;
  out[3] = sps[3]!;
  out[4] = 0xff; // lengths in 4 bytes
  out[5] = 0xe1; // one SPS
  out.writeUInt16BE(sps.length, 6);
  out.set(sps, 8);
  out[8 + sps.length] = 1; // one PPS
  out.writeUInt16BE(pps.length, 9 + sps.length);
  out.set(pps, 11 + sps.length);
  return out;
}

/// A frame's NAL units as AVCC, what its config says of itself left out.
export function avccOf(nals: Uint8Array[]): Uint8Array {
  const kept = nals.filter((n) => {
    const type = n[0]! & 0x1f;
    return type !== 7 && type !== 8;
  });
  const out = Buffer.alloc(kept.reduce((sum, n) => sum + 4 + n.length, 0));
  let at = 0;
  for (const n of kept) {
    out.writeUInt32BE(n.length, at);
    out.set(n, at + 4);
    at += 4 + n.length;
  }
  return out;
}

/// What the video socket says, as scrcpy's develop.md has it: a byte (a forward tunnel's), the device's name, the codec,
/// then for each capture a session packet and media packets (the first of each session its config).
export class ScrcpyStream {
  #carry: Buffer = Buffer.alloc(0);
  #stage = 0;
  readonly #session: (size: { width: number; height: number }) => void;
  readonly #packet: (p: { config: boolean; key: boolean; pts: bigint; data: Uint8Array }) => void;

  constructor(session: (size: { width: number; height: number }) => void, packet: (p: { config: boolean; key: boolean; pts: bigint; data: Uint8Array }) => void) {
    this.#session = session;
    this.#packet = packet;
  }

  heard(chunk: Buffer) {
    this.#carry = this.#carry.length === 0 ? chunk : Buffer.concat([this.#carry, chunk]);
    for (;;) {
      const need = [1, 64, 4, 12][this.#stage]!;
      if (this.#carry.length < need) return;
      if (this.#stage < 3) {
        this.#carry = this.#carry.subarray(need);
        this.#stage++;
        continue;
      }
      const flags = this.#carry[0]!;
      if ((flags & 0x80) !== 0) {
        this.#session({ width: this.#carry.readUInt32BE(4), height: this.#carry.readUInt32BE(8) });
        this.#carry = this.#carry.subarray(12);
        continue;
      }
      const length = this.#carry.readUInt32BE(8);
      if (this.#carry.length < 12 + length) return;
      this.#packet({
        config: (flags & 0x40) !== 0,
        key: (flags & 0x20) !== 0,
        pts: this.#carry.readBigUInt64BE(0) & 0x1fffffffffffffffn,
        data: new Uint8Array(this.#carry.subarray(12, 12 + length)),
      });
      this.#carry = this.#carry.subarray(12 + length);
    }
  }
}

/// How adb is run here: a server this starts does not connect by itself to every phone paired with this machine's key
/// it finds on the network, a phone lent to one chat among them (that chat's server alone has it).
export const adbEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({ ...env, ADB_MDNS_AUTO_CONNECT: "0" });

/// adb started: a .cmd (a shim) through what runs it, no window on Windows. `r`, how it is run: looked for off the main
/// thread by a caller that can wait (runnableSoon); else here, for what is started where nothing waits (a shell's
/// stream, the devices' tracking), which reads nothing on Unix and only a shim's file on Windows (adb is found by its
/// path).
function adbSpawn(path: string, args: string[], env = adbEnv(), r = platform.runnable(path, args, env)): ChildProcessWithoutNullStreams {
  return spawn(r.file, r.args, { windowsHide: true, windowsVerbatimArguments: r.windowsVerbatimArguments, env });
}

/// How a command of adb is bounded: `ms` it may take (ADB_TIMEOUT), and `signal`, which kills it as it aborts (one that
/// has aborted already starts nothing).
export type AdbLimits = { ms?: number; signal?: AbortSignal };

/// `adb` of one device.
export type Adb = {
  run(args: string[], o?: AdbLimits): Promise<string>;
  shell(command: string): ChildProcess;
};

function adbOf(path: string, serial: string): Adb {
  return {
    run: (args, o) => adbRun(path, ["-s", serial, ...args], o),
    shell: (command) => adbSpawn(path, ["-s", serial, "shell", command]),
  };
}

async function adbRun(path: string, args: string[], o: AdbLimits = {}): Promise<string> {
  const env = adbEnv();
  const r = await platform.runnableSoon(path, args, env);
  if (o.signal?.aborted) throw new Error("adb was not asked: the wait for it is over");
  const child = adbSpawn(path, args, env, r);
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    // (not waited for once it is killed: what it started may hold its pipes open long after)
    const cut = (why: string) => {
      over();
      child.kill();
      reject(new Error(err.trim() || why));
    };
    const stopped = () => cut("adb was stopped");
    const late = wall.after(o.ms ?? ADB_TIMEOUT, () => cut("adb did not answer in time")); // timer: a deadline (a command of adb)
    const over = () => {
      late();
      o.signal?.removeEventListener("abort", stopped);
    };
    o.signal?.addEventListener("abort", stopped, { once: true });
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    child.on("error", (e) => (over(), reject(e)));
    child.on("close", (code) => {
      over();
      if (code === 0) resolve(out);
      else reject(new Error(err.trim() || `adb ended with ${code}`));
    });
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (err += d));
  });
}

const noop = () => {};

function connect(port: number, made: (socket: net.Socket) => void = noop): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    made(socket);
    socket.once("connect", () => (socket.off("error", reject), resolve(socket)));
    socket.once("error", reject);
    // (one destroyed while it connects, by the view's end, says nothing else)
    socket.once("close", () => reject(new Error("the connection was closed")));
  });
}

/// What a socket says first, the socket paused after it; null when it ends without a word, or says none within `ms`.
function firstOf(socket: net.Socket, ms: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let cancel = noop;
    const settled = (first: Buffer | null) => {
      cancel();
      socket.pause();
      socket.off("data", settled);
      socket.off("close", none);
      socket.off("error", none);
      resolve(first);
    };
    const none = () => settled(null);
    socket.on("data", settled);
    socket.on("close", none);
    socket.on("error", none);
    cancel = wall.after(Math.max(0, ms), none); // timer: a deadline (what is left of CONNECT_TIMEOUT)
  });
}

/// The last SAID_KEPT characters of what a program or adb said (its end says why: scrcpy's `Caused by:` is last).
export function tailOf(said: string): string {
  return said.length > SAID_KEPT ? said.slice(-SAID_KEPT) : said;
}

/// What of it a person is shown (and the log gets): the last SAID_SHOWN characters.
export function wordsOf(said: string): string {
  return said.trim().slice(-SAID_SHOWN);
}

/// What `adb track-devices -l` has said so far (`carry`, the rest of what was said before it kept, as bytes: a list's
/// length is its bytes, as adb counts them): the devices of each whole list (`<four hex digits of length><lines>`), what
/// stays unsaid yet, and how many lines were no list (adb's `* daemon not running; starting now` before the first, a
/// server's own words). Such a line is dropped up to its end, and the lists after it are read as ever: one stray line never
/// stops the following. A line that goes on past SAID_KEPT is dropped and `discarding` says its end is still to come: what
/// comes up to a real newline is dropped, across chunks.
export function trackBlocks(carry: Buffer, discarding = false): { lists: string[][]; rest: Buffer; junk: number; discarding: boolean } {
  const lists: string[][] = [];
  let junk = 0;
  for (;;) {
    if (discarding) {
      const end = carry.indexOf(0x0a);
      if (end < 0) return { lists, rest: Buffer.alloc(0), junk, discarding: true };
      carry = carry.subarray(end + 1);
      discarding = false;
      continue;
    }
    const head = carry.subarray(0, 4).toString("latin1");
    if (!/^[0-9a-fA-F]*$/.test(head)) {
      const end = carry.indexOf(0x0a);
      junk++;
      if (end < 0) {
        // (a line that goes on: its words wait for their end, but not for ever)
        if (carry.length <= SAID_KEPT) return { lists, rest: carry, junk, discarding: false };
        return { lists, rest: Buffer.alloc(0), junk, discarding: true };
      }
      carry = carry.subarray(end + 1);
      continue;
    }
    if (head.length < 4) break;
    const length = parseInt(head, 16);
    if (carry.length < 4 + length) break;
    lists.push(devicesOf(carry.subarray(4, 4 + length).toString("utf8")));
    carry = carry.subarray(4 + length);
  }
  return { lists, rest: carry, junk, discarding: false };
}

/// One end of a device's capture: when it ended, when its view had opened, whether it had lived STEADY, and whether it was
/// the one said with its words.
type CaptureEnd = { at: number; openedAt: number; steady: boolean; said: boolean };
/// How long the ends of captures are kept one by one, to be put in the order they came, whichever order they are told in:
/// none is told this long after it.
const ENDS_KEPT = 60_000;

/// Whether the end of a device's capture is met by opening its view again, as the device's views end, one after another:
/// it is, up to RESTARTS_MOST ends in a row each of a capture that did not live STEADY; one more is said with its words
/// (and the count starts over, as a person opens the view again). The ends of views that die together count once: those of
/// views opened before the first of them (`openedAt`) and within TOGETHER of it. A view opened after it (its client opened
/// it again) is an end of its own, however soon. A capture that lived STEADY starts the count over (it is no quick end).
/// What is counted is the ends in the order they came, whichever order they are told in: one told late is counted where it
/// belongs.
export class CaptureStrikes {
  /// By when they came; `#before`: how many quick ends in a row came before them.
  #ends: CaptureEnd[] = [];
  #before = 0;

  strike(at: number, openedAt: number, lived: number): boolean {
    const end: CaptureEnd = { at, openedAt, steady: lived >= STEADY, said: false };
    const before = this.#count().said;
    this.#ends = [...this.#ends, end].sort((a, b) => a.at - b.at);
    const { said, groups } = this.#count();
    // (the verdict of one of those that die together is the others')
    end.said = !end.steady && (said > before || groups.some((g) => g.includes(end) && g.some((e) => e.said)));
    this.#forget(groups);
    return !end.said;
  }

  /// The ends kept as those that came together, the quick ones in a row at their end, and how many runs of them went over.
  #count(groups = this.#groups()): { groups: CaptureEnd[][]; row: number; said: number } {
    let row = this.#before, said = 0;
    for (const group of groups) {
      if (group.some((e) => e.steady)) row = 0;
      else if (++row > RESTARTS_MOST) {
        row = 0;
        said++;
      }
    }
    return { groups, row, said };
  }

  #groups(): CaptureEnd[][] {
    const groups: CaptureEnd[][] = [];
    for (const end of this.#ends) {
      const first = groups.at(-1)?.[0];
      if (first !== undefined && end.openedAt <= first.at && end.at - first.at < TOGETHER) groups.at(-1)!.push(end);
      else groups.push([end]);
    }
    return groups;
  }

  /// Those that came ENDS_KEPT before the last one are kept as their count alone.
  #forget(groups: CaptureEnd[][]) {
    const from = this.#ends.at(-1)!.at - ENDS_KEPT;
    const old = groups.filter((g) => g[0]!.at < from);
    if (old.length === 0) return;
    this.#before = this.#count(old).row;
    this.#ends = groups.slice(old.length).flat();
  }
}

/// Who ended a view: its source (the device is not on adb any more), its session (the client, a member, the station), or its
/// capture (scrcpy's program, or its sockets) while the device stays.
type EndedBy = "source" | "session" | "capture";

/// One view: a run of scrcpy's program on the device, with its tunnel. A still screen sends nothing.
export class AndroidView implements ScreenView {
  readonly #adb: Adb;
  readonly #gone: () => void;
  readonly #sized: (size: { width: number; height: number }) => void;
  readonly #strikes: CaptureStrikes;
  /// The adb its commands go through now (the device may have come back on another serial since the view opened); none
  /// (null) while the device is away: its serial may be another device's.
  readonly #current: () => Adb | null;
  /// Aborts as the view ends: what adb is asked while it opens stops with it.
  readonly #over = new AbortController();
  #reason = "";
  #said = "";
  #openedAt = 0;
  /// A socket being connected or waited on while the view starts: destroyed as the view ends.
  #dialing: net.Socket | null = null;
  /// Whether it is to be opened again: of one that had opened and whose capture ended.
  #again: boolean | undefined;
  readonly #input = new AndroidInput();
  #server: ChildProcess | null = null;
  #video: net.Socket | null = null;
  #control: net.Socket | null = null;
  #port = 0;
  #ended = false;
  #size = { width: 0, height: 0 };
  /// The config to go with the next frame, and whether the queue is dropped up to the next key frame.
  #config: FrameConfig | undefined;
  #dropping = false;
  #lastTs = 0;
  readonly #queue: Frame[] = [];
  readonly #waiting: ((frame: Frame | null) => void)[] = [];

  constructor(adb: Adb, gone: () => void, sized: (size: { width: number; height: number }) => void, strikes = new CaptureStrikes(), current?: () => Adb | null) {
    this.#adb = adb;
    this.#current = current ?? (() => adb);
    this.#gone = gone;
    this.#sized = sized;
    this.#strikes = strikes;
  }

  /// Puts the program on the device, runs it and connects (its file taken off again once it runs). Ended meanwhile (its
  /// device gone, its client away: `signal`) or not open by `by` (a wall time, the one deadline of all its steps), it stops
  /// at once, starts nothing more and leaves nothing: no file, tunnel, program or socket. What takes them off is not
  /// bounded by `by` but by ADB_TIMEOUT, and nobody waits for it.
  async start(file: string, options: { maxSide: number; bitrate: number; fps?: number; wake: boolean; by?: number; signal?: AbortSignal }) {
    const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, "0");
    const jar = `/data/local/tmp/stillfail-scrcpy-${scid}.jar`;
    const name = `localabstract:scrcpy_${scid}`;
    const closed = () => new Error(wordsOf(this.#said) || this.#reason || "the view ended while it opened");
    const by = options.by ?? Infinity;
    const late = () => this.#end("session", "the view did not open in time");
    const left = () => this.close();
    // (before each command: nothing goes to the serial of a device that left, another's perhaps)
    const going = () => {
      if (!this.#ended && wall.now() >= by) late();
      if (this.#ended) throw closed();
      if (this.#current() !== this.#adb) throw new Error("the device left adb as the view opened");
    };
    const limits = { signal: this.#over.signal };
    const unlate = by === Infinity ? noop : wall.after(by - wall.now(), late); // timer: a deadline (the opening's own)
    options.signal?.addEventListener("abort", left, { once: true });
    let pushed = false, unsaid = false;
    try {
      if (options.signal?.aborted) left();
      going();
      pushed = true;
      await this.#adb.run(["push", file, jar], limits);
      going();
      unsaid = true;
      const port = Number((await this.#adb.run(["forward", "tcp:0", name], limits)).trim());
      if (!Number.isInteger(port) || port <= 0) throw new Error("adb gave no port for the view");
      this.#port = port;
      unsaid = false;
      going();
      const args = [
        `scid=${scid}`, "log_level=warn", "audio=false", "control=true", "tunnel_forward=true", "cleanup=false", "video_codec=h264",
        `max_size=${options.maxSide}`, `video_bit_rate=${options.bitrate}`, `max_fps=${options.fps ?? 60}`, `power_on=${options.wake}`,
      ];
      const server = this.#adb.shell(`CLASSPATH=${jar} app_process / com.genymobile.scrcpy.Server ${SERVER_VERSION} ${args.join(" ")}`);
      this.#server = server;
      // (heard before its streams: a program that did not start has none, and its error told to none ends the station)
      server.on("error", (e) => this.#end("capture", `adb could not run the program: ${e.message}`));
      server.stdout?.on("data", (d) => (this.#said = tailOf(this.#said + d)));
      server.stderr?.on("data", (d) => (this.#said = tailOf(this.#said + d)));
      server.on("close", (code) => {
        if (!this.#ended) log.warn("screens", "an Android view's program ended", { said: wordsOf(this.#said) });
        this.#end("capture", `scrcpy ended${typeof code === "number" ? ` with ${code}` : ""}`);
      });
      if (this.#ended) throw closed();
      // (a forward tunnel takes a connection before anything listens: the byte the program sends first says it does)
      const until = Math.min(wall.now() + CONNECT_TIMEOUT, by);
      while (this.#video === null) {
        if (this.#ended) throw closed();
        if (wall.now() > until) throw new Error(wordsOf(this.#said) || "the view's program did not start");
        const socket = await this.#dial();
        const first = socket === null ? null : await firstOf(socket, until - wall.now());
        if (this.#ended) {
          socket?.destroy();
          throw closed();
        }
        if (socket === null || first === null) {
          socket?.destroy();
          this.#dialing = null;
          await this.#pause(100);
          continue;
        }
        this.#dialing = null;
        this.#video = socket;
        const stream = new ScrcpyStream((size) => this.#session(size), (p) => this.#packet(p));
        socket.on("data", (d: Buffer) => stream.heard(d));
        socket.on("error", () => this.#end("capture", "the video connection failed"));
        socket.on("close", () => this.#end("capture", "the video connection closed"));
        stream.heard(first);
        socket.resume();
      }
      const control = await this.#dial(true);
      if (this.#ended) {
        control?.destroy();
        throw closed();
      }
      // (what it answers, a clipboard's change, nobody here asks)
      control!.on("data", () => {});
      control!.on("error", () => this.#end("capture", "the control connection failed"));
      control!.on("close", () => this.#end("capture", "the control connection closed"));
      this.#control = control;
      this.#dialing = null;
      this.#openedAt = wall.now();
      void this.#adb.run(["shell", `rm -f ${jar}`]).catch(() => {});
    } catch (error) {
      // (a command stopped as the view ended says only that: why it ended is what is told)
      const failure = this.#ended ? closed() : (error as Error);
      this.#end("session", "the view did not open");
      // (its tunnel, if the view was ended before the tunnel was made, and the program's file too: nothing else takes them off)
      this.#untunnel();
      if (unsaid) void this.#untunnelled(name).catch(() => {});
      if (pushed) void this.#adb.run(["shell", `rm -f ${jar}`]).catch(() => {});
      const said = wordsOf(this.#said);
      throw said === "" || failure.message.includes(said) ? failure : new Error(`${failure.message}: ${said}`);
    } finally {
      unlate();
      options.signal?.removeEventListener("abort", left);
    }
  }

  /// The view's tunnel taken off, once.
  #untunnel() {
    if (this.#port <= 0) return;
    const port = this.#port;
    this.#port = 0;
    void this.#adb.run(["forward", "--remove", `tcp:${port}`]).catch(() => {});
  }

  /// The tunnel to `name`, whose making was stopped before adb said its port: adb may have made it all the same.
  async #untunnelled(name: string) {
    const rows = (await this.#adb.run(["forward", "--list"])).split("\n").map((row) => row.trim().split(/\s+/));
    const local = rows.find((words) => words[2] === name)?.[1];
    if (local !== undefined) await this.#adb.run(["forward", "--remove", local]);
  }

  /// `ms`, or until the view ends.
  #pause(ms: number): Promise<void> {
    if (this.#ended) return Promise.resolve();
    return new Promise((resolve) => {
      const over = () => {
        cancel();
        this.#over.signal.removeEventListener("abort", over);
        resolve();
      };
      const cancel = wall.after(ms, over); // timer: a retry (the program does not listen yet)
      this.#over.signal.addEventListener("abort", over, { once: true });
    });
  }

  /// A connection to the view's tunnel, kept so the view's end destroys it; none (null) where it is refused, unless `must`.
  async #dial(must = false): Promise<net.Socket | null> {
    try {
      const socket = await connect(this.#port, (s) => (this.#dialing = s));
      return socket;
    } catch (error) {
      if (must) throw error;
      return null;
    }
  }

  #session(size: { width: number; height: number }) {
    this.#size = size;
    this.#sized(size);
  }

  #packet(p: { config: boolean; key: boolean; pts: bigint; data: Uint8Array }) {
    const nals = nalsOf(p.data);
    if (p.config) {
      const description = avcCOf(nals);
      if (description !== null) this.#config = { codec: "h264", ...this.#size, description };
      return;
    }
    if (this.#dropping && !p.key) return;
    this.#dropping = false;
    // Rising, whatever a new capture's clock starts from.
    const ts = Math.max(this.#lastTs + 1, Number(p.pts));
    this.#lastTs = ts;
    const frame: Frame = { key: p.key, ts, data: avccOf(nals), ...(p.key && this.#config ? { config: this.#config } : {}) };
    if (p.key) this.#config = undefined;
    const waiting = this.#waiting.shift();
    if (waiting) {
      waiting(frame);
      return;
    }
    this.#queue.push(frame);
    if (this.#queue.length > QUEUE_MOST) {
      // (the new capture says its config again)
      this.#queue.length = 0;
      this.#dropping = true;
      this.keyframe();
    }
  }

  next(): Promise<Frame | null> {
    if (this.#ended) return Promise.resolve(null);
    const frame = this.#queue.shift();
    if (frame) return Promise.resolve(frame);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }

  keyframe() {
    this.#control?.write(Buffer.from([CONTROL_RESET]));
  }

  async input(event: ScreenInput) {
    // Turned by the window manager, the picture's new shape following from scrcpy (its own ROTATE_DEVICE does nothing on an
    // Android 16 emulator).
    if (event.t === "device" && event.name === "rotate") {
      await this.#current()?.run(["shell", ROTATE]).catch(() => {});
      return;
    }
    if (this.#size.width === 0) return;
    for (const message of this.#input.messages(event, this.#size)) this.#control?.write(message);
  }

  video(): ScreenVideo {
    return { capture: "scrcpy" };
  }

  /// Its capture ended by itself while its device stays: whether the view is to be opened again (its client does, as it
  /// is told no end), or a run of quick ends is to be said with `why`. None for one ended by its source or its session.
  reopen(): boolean | undefined {
    return this.#again;
  }

  why(): string | undefined {
    const said = wordsOf(this.#said);
    return said === "" ? this.#reason || undefined : this.#reason === "" ? said : `${this.#reason}: ${said}`;
  }

  /// Its session ends it (the client, a member, the station).
  close() {
    this.#end("session");
  }

  /// Its device left adb for good.
  gone() {
    this.#end("source");
  }

  #end(by: EndedBy, reason = "") {
    if (this.#ended) return;
    this.#ended = true;
    this.#reason = reason;
    // (counted now, not as its session asks: that may be long after, and other ends of the device's captures told between)
    if (by === "capture" && this.#openedAt > 0) {
      const at = wall.now();
      this.#again = this.#strikes.strike(at, this.#openedAt, at - this.#openedAt);
    }
    this.#dialing?.destroy();
    this.#video?.destroy();
    this.#control?.destroy();
    this.#server?.kill();
    this.#over.abort();
    this.#untunnel();
    for (const waiting of this.#waiting.splice(0)) waiting(null);
    this.#gone();
  }
}

/// The side a view asks scrcpy for: what it asked, or for one to drive at least what stays sharp as its window grows.
export function sideOf(options: ViewOptions): number {
  const asked = Math.max(options.maxWidth, options.maxHeight);
  // (a multiple of 8, as encoders take)
  return Math.min(MOST_SIDE, options.peek ? asked : Math.max(LEAST_SIDE, asked)) & ~7;
}

/// What scrcpy is run with for a view: its side, its rate by that side (bitrateOf; `ViewOptions.bitrate`, the pace's start
/// for a source that climbs from it, is not taken), its frames a second as asked (none: 60), its screen turned on to
/// drive. A preview: PEEK_FPS and PEEK_BITRATE at the card's size, the screen left as it is.
export function viewArgs(options: ViewOptions): { maxSide: number; bitrate: number; fps?: number; wake: boolean; by?: number; signal?: AbortSignal } {
  const maxSide = sideOf(options);
  const by = { ...(options.by === undefined ? {} : { by: options.by }), ...(options.signal === undefined ? {} : { signal: options.signal }) };
  if (options.peek === true) return { maxSide, bitrate: PEEK_BITRATE, fps: PEEK_FPS, wake: false, ...by };
  return { maxSide, bitrate: bitrateOf(maxSide), ...(options.fps ? { fps: options.fps } : {}), wake: true, ...by };
}

/// The previews running of a machine's devices, PEEKS_MOST at most.
export class PeekCount {
  #running = 0;
  readonly #most: number;

  constructor(most = PEEKS_MOST) {
    this.#most = most;
  }

  /// One more starts, unless as many as can run already do.
  take(): boolean {
    if (this.#running >= this.#most) return false;
    this.#running++;
    return true;
  }

  free() {
    this.#running = Math.max(0, this.#running - 1);
  }

  get running(): number {
    return this.#running;
  }
}

/// What `cmd media_session volume --get` says (`volume is 7 in range [0..15]`): the level and its most; null where it
/// says none.
export function volumeOf(said: string): ScreenVolume | null {
  const m = /volume is (\d+) in range \[0\.\.(\d+)\]/.exec(said);
  if (m === null) return null;
  const level = Number(m[1]), max = Number(m[2]);
  return max > 0 && level <= max ? { level, max } : null;
}

/// The device's music stream (3: STREAM_MUSIC), asked of its media service: `media volume` before Android 10.
const VOLUME = (args: string) => `cmd media_session volume --stream 3 ${args} 2>/dev/null || media volume --stream 3 ${args}`;
/// Its music stream set to `level`: by the audio service where it has `set-volume` (Android 16's media service reads
/// the volume but sets none from a shell), else by the media service (`set-volume` there answering nothing).
const VOLUME_SET = (level: number) => `cmd audio set-volume 3 ${level} >/dev/null 2>&1; ${VOLUME(`--set ${level}`)}`;

/// One device on adb.
export class AndroidScreen implements ScreenSource {
  readonly id: string;
  readonly kind = "simulator" as const;
  /// A preview opens as any view does, without turning its screen on.
  readonly peek = true;
  readonly waits = true;
  panels: Panel[];
  model?: string;
  #title: string;
  #adb: Adb;
  /// It is not on adb for the moment (or was let go of): nothing is asked of its serial, another device's by now perhaps.
  #away = false;
  readonly #file: string;
  readonly #changed: () => void;
  readonly #views = new Set<AndroidView>();
  readonly #peeks: PeekCount;
  /// The ends of its views' captures, counted for the device, not for each view (CaptureStrikes).
  readonly #strikes = new CaptureStrikes();
  readonly #back: ((o: FindOptions) => Promise<void>) | undefined;
  readonly #told: ((over: () => boolean, o: FindOptions) => Promise<void>) | undefined;
  /// An emulator's start (ms); none: a phone, which costs this machine nothing while nobody uses it.
  #since: number | undefined;
  #size: { width: number; height: number };
  readonly discard?: () => Promise<void>;

  /// `forget`: it is let go of at once (an emulator being closed, not waited for to leave adb); what it returns is told
  /// whether the emulator was killed (one that was not is listed again). `back`: resolves once it is on adb again, or is let
  /// go of, or is waited for no longer (a view that opens while it is away, or failed to open as it left). `told`: resolves
  /// once `over` holds, as what adb's tracking tells changes, or TOLD_MOST after.
  constructor(o: { id: string; title: string; model?: string; size: { width: number; height: number }; panels: Panel[]; adb: Adb; file: string; changed: () => void; peeks?: PeekCount; emulator?: { since: number }; forget?: () => (killed: boolean) => void; back?: (o: FindOptions) => Promise<void>; told?: (over: () => boolean, o: FindOptions) => Promise<void> }) {
    this.id = o.id;
    this.#since = o.emulator?.since;
    this.#back = o.back;
    this.#told = o.told;
    // An emulator is closed from a person's app (one left running, the core's `longJobs`): it leaves adb, and the list.
    // It is let go of first (its views told it is gone), then killed: its capture ending with it is no end to open again.
    if (o.emulator) this.discard = async () => {
      const adb = this.#adb;
      const over = o.forget?.();
      try {
        await adb.run(["emu", "kill"]);
      } catch (error) {
        over?.(false);
        throw error;
      }
      over?.(true);
    };
    this.#peeks = o.peeks ?? new PeekCount();
    this.panels = o.panels;
    if (o.model) this.model = o.model;
    this.#title = o.title;
    this.#size = o.size;
    this.#adb = o.adb;
    this.#file = o.file;
    this.#changed = o.changed;
  }

  title(): string {
    return this.#title;
  }

  since(): number | undefined {
    return this.#since;
  }

  size(): { width: number; height: number } {
    return this.#size;
  }

  /// The adb what is asked of the device goes through; none (null) while it is away.
  #here(): Adb | null {
    return this.#away ? null : this.#adb;
  }

  async volume(): Promise<ScreenVolume | null> {
    return volumeOf((await this.#here()?.run(["shell", VOLUME("--get")]).catch(() => "")) ?? "");
  }

  async setVolume(level: number): Promise<ScreenVolume> {
    const now = await this.volume();
    const adb = this.#here();
    if (adb === null) throw new Error("the device is not on adb for the moment");
    if (now === null) throw new Error("the device says no volume");
    await adb.run(["shell", VOLUME_SET(Math.max(0, Math.min(now.max, Math.round(level))))]);
    return (await this.volume()) ?? now;
  }

  /// It is not on adb for the moment: until it is back (`adopt`), nothing is asked of it.
  left() {
    this.#away = true;
  }

  /// It is back: the device and what is shown of it in `from`, a look at it just now: its title, model, shape, panels and start as the
  /// listing has them, and the adb its next views and commands go through (the device's serial may be a new one).
  adopt(from: AndroidScreen) {
    const shown = () => JSON.stringify([this.#title, this.model, this.#size, this.panels, this.#since]);
    const before = shown();
    this.#adb = from.#adb;
    this.#away = false;
    this.#title = from.#title;
    if (from.model !== undefined) this.model = from.model;
    else delete this.model;
    this.#size = from.#size;
    this.panels = from.panels;
    this.#since = from.#since;
    if (shown() !== before) this.#changed();
  }

  async open(options: ViewOptions): Promise<ScreenView> {
    if (!options.codecs.includes("h264")) throw new ScreenRefused(415, "station.screen.codec", { codec: "H.264" });
    const wait = { ...(options.by === undefined ? {} : { by: options.by }), ...(options.signal === undefined ? {} : { signal: options.signal }) };
    if (this.#here() === null) await this.#back?.(wait);
    const first = this.#here();
    if (first === null) throw new ScreenRefused(404, "station.screen.notFound");
    let failure: Error;
    try {
      return await this.#attempt(options, first);
    } catch (error) {
      if (error instanceof ScreenRefused) throw error;
      failure = error as Error;
    }
    // Failed as the device left adb (its tracking tells a moment after the program's push or tunnel broke): once more, when
    // it is back within its grace, as it may be already; failed with the device on adb all along, as it is.
    await this.#told?.(() => this.#here() !== first, wait);
    if (this.#here() === null) await this.#back?.(wait);
    const again = this.#here();
    if (again !== null && again !== first && options.signal?.aborted !== true && wall.now() < (options.by ?? Infinity)) {
      try {
        return await this.#attempt(options, again);
      } catch (error) {
        if (error instanceof ScreenRefused) throw error;
        failure = error as Error;
      }
    }
    log.warn("screens", "an Android view did not open", { id: this.id, error: failure.message });
    throw new ScreenRefused(503, "station.screen.failed", { said: wordsOf(failure.message) });
  }

  async #attempt(options: ViewOptions, adb: Adb): Promise<ScreenView> {
    const peek = options.peek === true;
    if (peek && !this.#peeks.take()) throw new ScreenRefused(503, "station.screen.failed", { said: `at most ${PEEKS_MOST} Android screens are previewed at once` });
    const view: AndroidView = new AndroidView(adb, () => {
      this.#views.delete(view);
      if (peek) this.#peeks.free();
    }, (size) => {
      // Turned or unfolded: its shape as the listing has it.
      if (Math.abs(size.width / size.height - this.#size.width / this.#size.height) < SAME_SHAPE) return;
      this.#size = size;
      this.#changed();
    }, this.#strikes, () => this.#here());
    this.#views.add(view);
    try {
      await view.start(this.#file, viewArgs(options));
      return view;
    } catch (error) {
      view.close();
      throw error;
    }
  }

  /// It left adb for good (or the station stops): its views end, told it is gone.
  gone() {
    this.#away = true;
    for (const view of [...this.#views]) view.gone();
  }
}

/// When the emulator of `serial` (`emulator-<port>`) started (ms): its qemu's start, where `ps` says it (macOS, Linux);
/// none elsewhere (Windows) or when it is not found, and the station takes when it listed it.
export async function emulatorStart(serial: string, ps: () => Promise<string> = psStarts): Promise<number | undefined> {
  const port = /^emulator-(\d+)$/.exec(serial)?.[1];
  if (port === undefined || platform.os === "windows") return undefined;
  const lines = await ps().catch(() => "");
  return startOf(lines, port);
}

/// The start of the qemu run with `-port <port>` in `ps -Ao lstart=,args=`'s lines (its start the first five words, a
/// local time: `Fri Nov  6 16:34:52 2026`).
export function startOf(lines: string, port: string): number | undefined {
  for (const line of lines.split("\n")) {
    const words = line.trim().split(/\s+/);
    const args = words.slice(5);
    const at = args.indexOf("-port");
    if (at < 0 || args[at + 1] !== port || !/qemu-system|emulator/.test(args[0] ?? "")) continue;
    const t = Date.parse(words.slice(0, 5).join(" "));
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/// (`ms`: what it may take, 3 s at most; none left: it is not run)
const psStarts = (ms = 3_000) =>
  new Promise<string>((resolve, reject) => {
    if (ms <= 0) return resolve("");
    execFile("ps", ["-Ao", "lstart=,args="], { timeout: Math.min(3_000, Math.ceil(ms)), maxBuffer: 16 << 20 }, (error, out) => (error ? reject(error) : resolve(out)));
  });

/// Whether a device on adb is a screen: an emulator, a phone on USB or one someone connected to by its address. Not one
/// adb found on the network by itself (`adb-<serial>._adb-tls-connect._tcp`: any phone paired with this key that is on
/// the same network, which nobody here asked to show), nor one lent through a member link (adb/link.ts `PORTS`).
export function shownDevice(serial: string): boolean {
  return !serial.includes("._adb") && !serial.startsWith("127.0.0.1:");
}

/// What `adb track-devices -l` says each time: `<four hex digits of length><lines>`, each line `serial state …`. The
/// devices ready to use.
export function devicesOf(lines: string): string[] {
  return lines.split("\n").flatMap((line) => {
    const [serial, state] = line.trim().split(/\s+/);
    return serial && state === "device" ? [serial] : [];
  });
}

/// The panels of `dumpsys display`: each display's size and its corners' radii as shares of its width, top left and
/// then round it; one with no rounded corners is left out.
export function panelsOf(dumpsys: string): Panel[] {
  const out = new Map<string, Panel>();
  for (const line of dumpsys.split("\n")) {
    if (!line.includes("mBaseDisplayInfo=")) continue;
    const real = /\breal (\d+) x (\d+)/.exec(line);
    const rounded = /roundedCorners RoundedCorners\{\[(.*?)\]\}/.exec(line);
    if (!real || !rounded) continue;
    const [width, height] = [Number(real[1]), Number(real[2])];
    const radius = (position: string) => Number(new RegExp(`position=${position}, radius=(\\d+)`).exec(rounded[1]!)?.[1] ?? 0) / width;
    const corners: Panel["corners"] = [radius("TopLeft"), radius("TopRight"), radius("BottomRight"), radius("BottomLeft")];
    if (width > 0 && corners.some((c) => c > 0)) out.set(`${width}x${height}`, { width, height, corners });
  }
  return [...out.values()];
}

/// `wm size`'s answer: the size overriding the physical one where there is one.
export function sizeOf(wm: string): { width: number; height: number } {
  const of = (word: string) => new RegExp(`${word} size: (\\d+)x(\\d+)`).exec(wm);
  const m = of("Override") ?? of("Physical");
  return m ? { width: Number(m[1]), height: Number(m[2]) } : { width: 0, height: 0 };
}

/// The clock and the deadlines of AndroidScreens (the station's wall clock; a test's own).
export type AndroidTimer = { now(): number; after(ms: number, f: () => void): () => void };

/// What a screen of AndroidScreens is made with besides what it knows of its device: where the program is, the list's change,
/// the previews' count, and its way to be let go of at once (`forget`) and to be waited for (`back`, `told`).
export type ScreenLink = Pick<ConstructorParameters<typeof AndroidScreen>[0], "file" | "changed" | "peeks" | "forget" | "back" | "told">;

/// One device in the list: its screen, and since when it is not on adb (none: it is).
type Entry = { id: string; serial: string; source: AndroidScreen; remove: () => void; missingSince: number | null; expire: () => void };

/// A serial of adb's list that no present device holds: it is being looked at, or (`again`, which calls it off) its look
/// failed and it is looked at again a while later. One for each serial, as long as the list has it: a serial that leaves the
/// list takes it along, so what a look begun before finds is no one's (another device may be on the serial by then).
type Look = { stop: AbortController; again: (() => void) | null };

/// The devices on this machine's adb, each a screen while it is on it. A machine without adb lists none.
///
/// A device that is not on adb for the moment (adb's server restarting, an emulator slow to answer, `track-devices` ended and
/// started again) keeps its screen, its source and its views for GONE_AFTER: it comes back in place, by its id under a new
/// serial too (a phone on USB then Wi-Fi). Only a device let go of after that, or an emulator closed through `discard`, is
/// gone to its views. Following is kept for good once a device was listed; before, for FOLLOWED_FOR after the last ask.
export class AndroidScreens {
  readonly #screens: Screens & { changed(): void };
  readonly #adb: () => string | null;
  readonly #file: string;
  /// By id: a device on two serials is one screen.
  readonly #entries = new Map<string, Entry>();
  /// The previews running, of all its devices.
  readonly #peeks = new PeekCount();
  readonly #timer: AndroidTimer;
  readonly #spawn: (path: string) => ChildProcess;
  readonly #lookAt: (path: string, serial: string, link: (id: string) => ScreenLink, signal: AbortSignal) => Promise<AndroidScreen>;
  readonly #stopping: () => void;
  #follow: ChildProcess | null = null;
  #again: (() => void) | null = null;
  #closed = false;
  /// Which run of `track-devices` what is known of the devices is from: an earlier one's words change nothing.
  #gen = 0;
  /// The adb of this run.
  #path = "";
  /// The devices of its latest list that can be screens.
  #serials: string[] = [];
  readonly #looks = new Map<string, Look>();
  /// The serials of emulators being closed, not looked at: adb lists one until its process has ended. `killed`: its `emu
  /// kill` was answered, and only its leaving the list is still to come.
  readonly #closing = new Map<string, { killed: boolean }>();
  readonly #again_ms: number;
  /// When following stops, nothing listed (`FOLLOWED_FOR` after the screens were last asked for).
  #rest: (() => void) | null = null;
  /// A device was listed once: following is not let go of any more (a device plugged in after a rest was never heard of).
  #sticky = false;
  /// The first list of this run of `track-devices` came, the looks at its devices begun (or there is none to wait for).
  #settled = false;
  /// Until when who tells the screens waits for the first look at the devices of this run (0: it is over, or a device is
  /// known already, in the list while it is away: nothing to wait for).
  #firstBy = 0;
  readonly #watchers = new Set<() => void>();

  /// `timer`, `follow` and `look` are for tests: the clock and deadlines, `adb track-devices` and a look at one device (a screen
  /// made with `link(id)`). `stopping`: told first as the station stops, before the screens are let go of (its views are
  /// told the station stops, not that their screen is gone).
  constructor(o: { screens: Screens & { changed(): void }; adb: () => string | null; file?: string; lookAgain?: number; stopping?: () => void; timer?: AndroidTimer; follow?: (path: string) => ChildProcess; look?: (path: string, serial: string, link: (id: string) => ScreenLink, signal: AbortSignal) => Promise<AndroidScreen> }) {
    this.#screens = o.screens;
    this.#adb = o.adb;
    this.#again_ms = o.lookAgain ?? LOOK_AGAIN;
    this.#file = o.file ?? SERVER_FILE;
    this.#stopping = o.stopping ?? noop;
    this.#timer = o.timer ?? { now: () => wall.now(), after: (ms, f) => wall.after(ms, f) };
    this.#spawn = o.follow ?? ((path) => adbSpawn(path, ["track-devices", "-l"]));
    this.#lookAt = o.look ?? ((path, serial, link, signal) => this.#screen(path, serial, link, signal));
  }

  start() {
    if (this.#closed || this.#follow !== null) return;
    const again = this.#again !== null;
    this.#again?.();
    this.#again = null;
    const path = this.#adb();
    if (path === null) {
      // (adb replaced as it is updated: what was followed goes on once it is there)
      if (again) this.#followAgain();
      return this.#settle();
    }
    this.#forgetLooks();
    this.#settled = false;
    this.#firstBy = this.#entries.size === 0 ? this.#timer.now() + FIRST_LOOK_MOST : 0;
    this.#path = path;
    const child = this.#spawn(path);
    this.#follow = child;
    const gen = this.#gen;
    let carry: Buffer = Buffer.alloc(0), discarding = false, err = "";
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    child.on("error", () => {});
    child.on("close", () => {
      // (let go of before it ended: another run may go on by now, and what is known is that one's)
      if (this.#follow !== child) return;
      this.#follow = null;
      // (not a device gone: adb's server may be restarting. They are let go of if it does not come back in time)
      this.#lost();
      if (err.trim() !== "") log.warn("screens", "adb's device tracking ended", { said: wordsOf(err) });
      this.#settle();
      if (!this.#closed) this.#followAgain();
    });
    child.stderr?.on("data", (d) => (err = tailOf(err + d)));
    child.stdout?.on("data", (d: Buffer | string) => {
      if (gen !== this.#gen) return;
      const heard = trackBlocks(Buffer.concat([carry, typeof d === "string" ? Buffer.from(d) : d]), discarding);
      carry = heard.rest;
      discarding = heard.discarding;
      if (heard.junk > 0) log.info("screens", "adb's device tracking said what is no list", { lines: heard.junk });
      for (const serials of heard.lists) this.#heard(serials);
    });
  }

  #followAgain() {
    this.#again?.();
    this.#again = this.#timer.after(FOLLOW_AGAIN, () => this.start()); // timer: a retry (adb's tracking is started again)
  }

  /// As the screens are asked for: adb may have come since (one put on the machine, its follow ended). With adb, it waits
  /// at most FIRST_LOOK_MOST for the first look at its devices of this run.
  async refresh(): Promise<void> {
    this.#ask();
    await this.#firstLook();
  }

  /// Members are told the screens, or hold what they were told: they ask for the list no more, so where nothing is followed
  /// this is an ask. A following that goes on is not prolonged: the events its devices' own changes make would keep it going
  /// for good. Without adb nothing begins.
  told() {
    if (this.#closed || this.#follow !== null || this.#again !== null) return;
    if (this.#adb() !== null) this.#ask();
  }

  /// What who tells the screens waits for before they do: the first look at the devices of this run, at most what is left of
  /// FIRST_LOOK_MOST since it began, or `signal` or the station's stop; none where there is nothing to wait for. A list told
  /// before it would lack devices that are there, and a client that has one of them on takes it for gone.
  first(signal: AbortSignal): Promise<void> | null {
    const left = this.#firstBy - this.#timer.now();
    if (this.#closed || left <= 0) return null;
    return this.#until(() => this.#closed || this.#firstBy === 0, left, signal);
  }

  /// A view of `id` is to open (or the hub looks for it): as above, then, where the device is away for the moment, until it
  /// is back or let go of (at most what is left of its grace): the view opens on it, or finds it is not there. It stops
  /// waiting when `signal` aborts (the client gone) and at `by` (the opening's one deadline, a wall time).
  async ready(id: string, o: FindOptions = {}): Promise<void> {
    this.#ask();
    await this.#firstLook(id, o);
    await this.#comes(id, o);
  }

  #ask() {
    this.start();
    this.#rest?.();
    this.#rest = null;
    // (one listed once is followed for good: nothing to rest)
    if (!this.#sticky) this.#rest = this.#timer.after(FOLLOWED_FOR, () => this.#stopFollowing()); // timer: a deadline (nothing asked for the screens, none listed)
  }

  /// Not asked for in a while: adb's devices let go of while none was ever listed (asked for again: followed again, by a
  /// run of its own at once, whether or not this one's process has ended by then).
  #stopFollowing() {
    this.#rest = null;
    if (this.#closed || this.#sticky || this.#entries.size > 0) return;
    this.#again?.();
    this.#again = null;
    this.#forgetLooks();
    const child = this.#follow;
    this.#follow = null;
    child?.kill();
    this.#settle();
  }

  /// `done` once `cond` holds (it is asked again as anything of the list changes), `ms` have gone, or `signal` aborts.
  #until(cond: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    if (cond() || signal?.aborted === true) return Promise.resolve();
    return new Promise((resolve) => {
      let cancel = noop;
      const done = () => {
        cancel();
        signal?.removeEventListener("abort", done);
        this.#watchers.delete(check);
        resolve();
      };
      const check = () => {
        if (cond()) done();
      };
      this.#watchers.add(check);
      signal?.addEventListener("abort", done, { once: true });
      cancel = this.#timer.after(Math.max(0, ms), done); // timer: a deadline (adb's first list of devices, or the device's coming back)
    });
  }

  /// What is left until `o.by` (ms).
  #left(o: FindOptions): number {
    return o.by === undefined ? Infinity : o.by - this.#timer.now();
  }

  #wake() {
    if (this.#settled && !this.#looking()) this.#firstBy = 0;
    for (const check of [...this.#watchers]) check();
  }

  /// A look at a device goes on (not one that waits to be looked at again).
  #looking(): boolean {
    return [...this.#looks.values()].some((l) => l.again === null);
  }

  #settle() {
    this.#settled = true;
    this.#wake();
  }

  /// The first look at the devices of this run, at most FIRST_LOOK_MOST: for one device's view, not while another's look
  /// goes on (a device already in the list is waited for by `#comes`, not by the looks at the others).
  #firstLook(id?: string, o: FindOptions = {}): Promise<void> {
    const ms = Math.min(FIRST_LOOK_MOST, this.#left(o));
    return this.#until(() => this.#closed || (this.#settled && (!this.#looking() || (id !== undefined && this.#entries.has(id)))), ms, o.signal);
  }

  /// Until `id`, away for the moment, is back or let go of, as long as its grace lasts (and by `o.by`).
  async #comes(id: string, o: FindOptions = {}): Promise<void> {
    const away = this.#entries.get(id);
    if (away === undefined || away.missingSince === null) return;
    const left = Math.max(0, GONE_AFTER - (this.#timer.now() - away.missingSince));
    await this.#until(() => this.#entries.get(id) !== away || away.missingSince === null, Math.min(left, this.#left(o)), o.signal);
  }

  /// A list of adb's devices came: a device not on it is away at once (not after the looks at the devices new to it, which
  /// may take long); the looks follow. One away whose serial is listed again is not back until its look says it is the
  /// same device: a serial may be another device's now.
  #heard(serials: string[]) {
    this.#serials = serials.filter(shownDevice);
    const listed = new Set(this.#serials);
    for (const entry of [...this.#entries.values()]) if (!listed.has(entry.serial) && entry.missingSince === null) this.#missing(entry);
    for (const [serial, look] of [...this.#looks]) if (!listed.has(serial)) this.#unlook(serial, look);
    for (const [serial, closing] of [...this.#closing]) if (closing.killed && !listed.has(serial)) this.#closing.delete(serial);
    this.#look();
    this.#settle();
  }

  /// `track-devices` ended or did not start: nothing is known of the devices until it is followed again.
  #lost() {
    this.#forgetLooks();
    for (const entry of this.#entries.values()) if (entry.missingSince === null) this.#missing(entry);
  }

  /// What was known of the list and the looks begun on it is no more: one that ends later changes nothing.
  #forgetLooks() {
    this.#gen++;
    this.#serials = [];
    for (const [serial, look] of [...this.#looks]) this.#unlook(serial, look);
    // (one killed may have left meanwhile: what the next list has on its serial may be another)
    for (const [serial, closing] of [...this.#closing]) if (closing.killed) this.#closing.delete(serial);
  }

  #missing(entry: Entry) {
    entry.missingSince = this.#timer.now();
    entry.source.left();
    entry.expire();
    entry.expire = this.#timer.after(GONE_AFTER, () => this.#expire(entry)); // timer: a deadline (a device missing from adb is let go of once its grace is over)
  }

  /// Back: it is as it was.
  #present(entry: Entry) {
    entry.expire();
    entry.expire = noop;
    entry.missingSince = null;
    this.#wake();
  }

  /// Let go of: out of the list first, then its views are told it is gone.
  #drop(entry: Entry) {
    if (this.#entries.get(entry.id) !== entry) return;
    this.#entries.delete(entry.id);
    entry.expire();
    entry.remove();
    entry.source.gone();
    this.#wake();
  }

  #expire(entry: Entry) {
    if (entry.missingSince === null) return;
    log.info("screens", "an Android device did not come back and is let go of", { id: entry.id, serial: entry.serial });
    this.#drop(entry);
  }

  /// An emulator being closed: gone from the list at once, not when adb says so, and not looked at again before it left adb's
  /// list, whatever else adb says meanwhile. What this returns is told once `emu kill` is over: one not `killed` is still on
  /// adb, whose list says nothing new of it, and is looked at again.
  #forget(id: string): (killed: boolean) => void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return noop;
    const { serial } = entry;
    const closing = { killed: false };
    this.#closing.set(serial, closing);
    const look = this.#looks.get(serial);
    if (look !== undefined) this.#unlook(serial, look);
    this.#drop(entry);
    return (killed) => {
      closing.killed = killed;
      if (!killed || !this.#serials.includes(serial)) this.#closing.delete(serial);
      if (!killed) this.#look();
    };
  }

  /// Looks at each serial of the list that no present device holds, that is not looked at already (or waits to be again) and
  /// is no emulator being closed.
  #look() {
    const held = new Set([...this.#entries.values()].filter((e) => e.missingSince === null).map((e) => e.serial));
    for (const serial of this.#serials) if (!held.has(serial) && !this.#looks.has(serial) && !this.#closing.has(serial)) void this.#probe(serial);
  }

  /// One serial's look, on its own (one that does not answer holds up no other, nor another's look again): what it finds is
  /// bound if the look still is the serial's. One that was not to be looked at yet is looked at again after `lookAgain`.
  async #probe(serial: string) {
    const mine: Look = { stop: new AbortController(), again: null };
    const live = () => this.#looks.get(serial) === mine;
    this.#looks.set(serial, mine);
    try {
      const source = await this.#lookAt(this.#path, serial, this.#link, mine.stop.signal);
      if (!live()) return;
      this.#bind(serial, source);
      this.#looks.delete(serial);
    } catch (error) {
      if (!live()) return;
      log.info("screens", "an Android device could not be looked at yet", { serial, error: (error as Error).message });
      mine.again = this.#timer.after(this.#again_ms, () => { // timer: a retry (adb has an emulator long before it has booted)
        if (live()) void this.#probe(serial);
      });
    }
    this.#wake();
  }

  /// `serial` is not to be looked at any more: its look is stopped, its look again called off.
  #unlook(serial: string, look: Look) {
    this.#looks.delete(serial);
    look.again?.();
    look.stop.abort();
  }

  /// A device looked at, on `serial`: a new screen, the one away for the moment under its id (a phone's USB serial then its
  /// Wi-Fi one, or its serial again) back in place with what the look found of it, or (a phone on both) nothing. Another
  /// device on the serial of one that is away is a new device: the one away keeps its grace.
  #bind(serial: string, source: AndroidScreen) {
    const held = this.#entries.get(source.id);
    if (held === undefined) {
      this.#sticky = true;
      this.#entries.set(source.id, { id: source.id, serial, source, remove: this.#screens.add(source), missingSince: null, expire: noop });
      this.#wake();
      return;
    }
    // (a phone both on USB and over Wi-Fi: the one screen)
    if (held.missingSince === null) return;
    held.serial = serial;
    held.source.adopt(source);
    this.#present(held);
  }

  readonly #link = (id: string): ScreenLink => ({ file: this.#file, changed: () => this.#screens.changed(), peeks: this.#peeks, forget: () => this.#forget(id), back: (o) => this.#comes(id, o), told: (over, o) => this.#until(over, Math.min(TOLD_MOST, this.#left(o)), o.signal) });

  async #screen(path: string, serial: string, link: (id: string) => ScreenLink, signal: AbortSignal): Promise<AndroidScreen> {
    const adb = adbOf(path, serial);
    // (the look's own commands share LOOK_MOST: each is given what is left of it, at most what it asks, and none is run
    // once it is spent)
    const by = wall.now() + LOOK_MOST;
    const ask = async (args: string[], most: number) => {
      const left = by - wall.now();
      if (left <= 0) throw new Error("the device took too long to look at");
      return adb.run(args, { ms: Math.min(most, left), signal });
    };
    // (what is asked below is not there until it has booted)
    if ((await ask(["shell", "getprop sys.boot_completed"], 5_000)).trim() !== "1") throw new Error("still booting");
    const emulator = serial.startsWith("emulator-");
    const props = await ask(["shell", "getprop ro.serialno; getprop ro.product.model; getprop ro.build.version.release; settings get global device_name"], 5_000);
    const [serialno, model, release, named] = props.split("\n").map((l) => l.trim());
    const avd = emulator ? (await ask(["emu", "avd", "name"], 2_000).catch(() => "")).split("\n")[0]!.trim() : "";
    const name = avd || (named && named !== "null" ? named : model) || serial;
    // (emulators all have one ro.serialno, a phone keeps its own however it is connected)
    const id = `android:${emulator || !serialno ? serial : serialno}`;
    return new AndroidScreen({
      id,
      title: `${name} · Android ${release}`,
      ...(model ? { model } : {}),
      size: sizeOf(await ask(["shell", "wm size"], 5_000)),
      panels: panelsOf(await ask(["shell", "dumpsys display"], 2_000).catch(() => "")),
      adb,
      ...link(id),
      ...(emulator ? { emulator: { since: (await emulatorStart(serial, () => psStarts(by - wall.now()))) ?? wall.now() } } : {}),
    });
  }

  /// The station stopping: its views are told so first (not that their screen is gone), then nothing is followed and every
  /// source is let go of.
  close() {
    this.#stopping();
    this.#closed = true;
    this.#rest?.();
    this.#again?.();
    this.#forgetLooks();
    this.#follow?.kill();
    for (const entry of [...this.#entries.values()]) this.#drop(entry);
    this.#wake();
  }
}
