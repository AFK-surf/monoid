// A chat's Farview tab (farview.ts) as one of the station's screens: people see and drive it from their app as they do
// a tab of Chrome. The host draws its pictures itself and serves them on its frame port, one connection a view:
// JSON lines each way, a picture's bytes right after the line that says it.
//
//   to the host:   {"size":{width,height,scale}}  the tab's viewport (CSS pixels; the last view's to say one wins)
//                  {"frame":{format:"jpeg",quality}}  a picture now, answered {"frame":{seq,width,height,format,bytes}}
//                  {"pointer":{type,x,y,button,buttons}} {"wheel":{x,y,dx,dy}} {"key":{type,key,code,mods}} {"text":…}
//                                                  a person's input (a pointer in the pictures' pixels, the rest
//                                                  in CSS pixels): it takes the tab from an agent
//   from the host: {"changed":seq}  the picture changed (asked for then: nothing is polled)
//                  {"page":{url,title}} {"size":{…}} {"taken":"agent"|"person"}
//                  {"copied":text}  what a person's copy or cut on that view took (its clipboard's text)
//                  {"openTab":url}  the page asked for a new tab (to every connection: heard on the watch's alone);
//                                   a window with a handle (window.open, an OAuth popup) says its own id as `window`,
//                                   this tab's as `opener` and the opener's origin as `origin` (the new tab's
//                                   FV_TAB_ID, FV_OPENER_ID and FV_OPENER_ORIGIN: the two tabs talk through the profile)
//                  {"closeTab":true}  the page closed its tab (window.close() in a window a page opened)
// A person's paste is text sent as typed ({"text":…}, where the focus is).
import { connect, type Socket } from "node:net";
import type { HelperApp } from "../helper/app.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Clip, type ClipType, type Frame, type FrameConfig, type ScreenInput, type ScreenSource, type ScreenVideo, type ScreenView, type ViewOptions, CLIP_TEXT_MAX } from "../screens/source.ts";
import { ScreenRefused } from "../screens/hub.ts";
import { CaptureStrikes } from "../screens/strikes.ts";
import { chatDir } from "./farview.ts";
import { type BrowserVideoEncoder, type BrowserVideoEncoderFactory, createBrowserVideoEncoder } from "./video-encode.ts";

let defaultFarviewHelper: HelperApp | null = null;
export function setFarviewHelper(helper: HelperApp | null): void {
  defaultFarviewHelper = helper;
}

export type FramePage = { url: string; title: string };
/// What a page's new tab is to the tab that asked for it: the new window's id, the asking tab's, and its origin (none:
/// a tab of its own, no handle to it).
export type OpenTabMeta = { window?: string; opener?: string; origin?: string };

/// The new tab an `openTab` line asks for: its address and what links it to the tab that asked (null: no such line).
export function openTabOf(m: any): { url: string; meta: OpenTabMeta } | null {
  if (typeof m?.openTab !== "string" || m.openTab === "") return null;
  const meta: OpenTabMeta = {};
  for (const k of ["window", "opener", "origin"] as const) if (typeof m[k] === "string" && m[k] !== "") meta[k] = m[k];
  return { url: m.openTab, meta };
}
type Size = { width: number; height: number; scale: number };

/// The viewport a tab is laid out at with no view saying one (a desktop's window).
export const DEFAULT_SIZE: Size = { width: 1280, height: 800, scale: 1 };
/// JPEG quality of the frames asked for: 82 in JPEG fallback, 88 as H.264 source input.
const JPEG_QUALITY = 82;
const H264_JPEG_QUALITY = 88;
/// Maximum JSON control line and binary frame payload sizes accepted on the Farview frame port.
/// 8 MiB line cap accommodates JSON-escaped `CLIP_TEXT_MAX` (1 MiB -> up to ~6 MiB escaped) without false disconnects.
export const MAX_FRAME_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_FRAME_BINARY_BYTES = 64 * 1024 * 1024;
/// Human gesture window for accepting Farview `copied` clipboard events (aligned with Chrome `TabView`).
const HUMAN_COPY_WINDOW_MS = 5_000;

/// One connection to a host's frame port: its lines heard, a picture asked for and its bytes read.
export class FrameLink {
  readonly #socket: Socket;
  readonly #lineParts: Buffer[] = [];
  #lineBytes = 0;
  /// The picture whose bytes come next, and who waits for it.
  #pending: { header: any; bytes: number; left: number; parts: Buffer[]; url: string; resolve: (f: { header: any; data: Buffer; url: string } | null) => void } | null = null;
  readonly #asked: ((f: { header: any; data: Buffer; url: string } | null) => void)[] = [];
  #closed = false;
  /// Resolves true once the TCP socket connects, false if it fails or closes before connecting.
  readonly connected: Promise<boolean>;
  heard: (message: any) => void = () => {};
  ended: () => void = () => {};
  pageUrl: () => string = () => "";

  constructor(port: number, socket: Socket = connect({ host: "127.0.0.1", port, noDelay: true })) {
    this.#socket = socket;
    if (socket.connecting) {
      this.connected = new Promise<boolean>((resolve) => {
        const onConnect = () => { off(); resolve(true); };
        const onFail = () => { off(); resolve(false); };
        const off = () => {
          socket.off("connect", onConnect);
          socket.off("error", onFail);
          socket.off("close", onFail);
        };
        socket.once("connect", onConnect);
        socket.once("error", onFail);
        socket.once("close", onFail);
      });
    } else {
      this.connected = Promise.resolve(!socket.destroyed && !socket.writableEnded);
    }
    this.#socket.on("data", (chunk) => this.#data(chunk));
    this.#socket.once("close", () => this.#end());
    this.#socket.once("error", () => this.#end());
  }

  get closed(): boolean {
    return this.#closed || this.#socket.destroyed === true || this.#socket.writableEnded === true;
  }

  send(message: object) {
    if (!this.#closed) this.#socket.write(`${JSON.stringify(message)}\n`);
  }

  /// Farview frame-port input messages (`pointer`/`wheel`/`key`/`text`) are one-way unacknowledged JSON lines
  /// (only `frame` is request-response). `sendAsync` rejects writes on already-closed links or OS socket errors;
  /// peer disconnects after kernel-buffered writes are detected on the next `frame` request (marking `uncertain`),
  /// and mid-burst peer drops under `screenshot: false` cannot be confirmed without a Farview protocol ACK (same in TS and Pion).
  sendAsync(message: object): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Farview frame link is closed"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        this.#socket.off("close", onClose);
        this.#socket.off("error", onError);
        if (err) reject(err);
        else resolve();
      };
      const onClose = () => done(new Error("Farview frame link closed"));
      const onError = (err: Error) => done(err);
      this.#socket.once("close", onClose);
      this.#socket.once("error", onError);
      this.#socket.write(`${JSON.stringify(message)}\n`, (err) => done(err));
    });
  }

  /// A picture of the tab now; null when the connection ended first.
  picture(format: "jpeg" = "jpeg", quality: number = JPEG_QUALITY): Promise<{ header: any; data: Buffer; url: string } | null> {
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.#asked.push(resolve);
      this.send({ frame: { format, quality } });
    });
  }

  #data(chunk: Buffer) {
    let at = 0;
    while (!this.#closed && at < chunk.length) {
      if (this.#pending !== null) {
        // Join multi-chunk frame bodies once when the final piece arrives.
        const pending = this.#pending;
        const part = chunk.subarray(at, at + pending.left);
        at += part.length;
        pending.left -= part.length;
        if (pending.left > 0) {
          if (part.length > 0) pending.parts.push(part);
          return;
        }
        let data: Buffer;
        if (pending.parts.length > 0) {
          if (part.length > 0) pending.parts.push(part);
          data = Buffer.concat(pending.parts, pending.bytes);
        } else {
          data = part.length === chunk.length ? part : Buffer.from(part);
        }
        this.#pending = null;
        pending.resolve({ header: pending.header, data, url: pending.url });
        continue;
      }
      const nl = chunk.indexOf(10, at);
      if (nl < 0) {
        const rest = chunk.subarray(at);
        if (this.#lineBytes + rest.length > MAX_FRAME_LINE_BYTES) {
          this.close();
          return;
        }
        if (rest.length > 0) {
          this.#lineParts.push(rest);
          this.#lineBytes += rest.length;
        }
        return;
      }
      const part = chunk.subarray(at, nl);
      const len = this.#lineBytes + part.length;
      if (len > MAX_FRAME_LINE_BYTES) {
        this.close();
        return;
      }
      at = nl + 1;
      let line: string;
      if (this.#lineParts.length === 0) {
        line = part.toString("utf8");
      } else {
        if (part.length > 0) this.#lineParts.push(part);
        line = Buffer.concat(this.#lineParts, len).toString("utf8");
        this.#lineParts.length = 0;
        this.#lineBytes = 0;
      }
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.frame && typeof message.frame === "object") {
        const resolve = this.#asked.shift();
        const header = message.frame;
        const bytes = header.bytes;
        if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_FRAME_BINARY_BYTES) {
          resolve?.(null);
          this.close();
          return;
        }
        const finish = resolve ?? (() => {});
        const url = this.pageUrl();
        if (bytes === 0) {
          finish({ header, data: Buffer.alloc(0), url });
          continue;
        }
        this.#pending = { header, bytes, left: bytes, parts: [], url, resolve: finish };
        continue;
      }
      this.heard(message);
    }
  }

  #end() {
    if (this.#closed) return;
    this.#closed = true;
    this.#lineParts.length = 0;
    this.#lineBytes = 0;
    this.#pending?.resolve(null);
    this.#pending = null;
    for (const resolve of this.#asked.splice(0)) resolve(null);
    this.ended();
  }

  close() {
    this.#socket.destroy();
    this.#end();
  }
}

/// A person's input as the host takes it: the view's 0..1 of the screen made the pictures' pixels (W·S × H·S) for a
/// pointer, CSS pixels of the viewport for a wheel.
export function inputOf(e: ScreenInput, size: Size): object | null {
  const r = (n: number) => Math.round(n * 100) / 100;
  switch (e.t) {
    case "pointer": {
      const button = e.button === "right" ? 2 : e.button === "middle" ? 1 : e.button === "left" ? 0 : (e.buttons & 2) !== 0 ? 2 : (e.buttons & 4) !== 0 ? 1 : 0;
      return { pointer: { type: e.kind, x: r(e.x * size.width * size.scale), y: r(e.y * size.height * size.scale), button, buttons: e.buttons } };
    }
    case "wheel":
      return { wheel: { x: r(e.x * size.width), y: r(e.y * size.height), dx: e.dx, dy: e.dy } };
    case "key":
      return { key: { type: e.kind, key: e.key, code: e.code, mods: e.mods } };
    case "text":
      return { text: e.text };
    default:
      return null;
  }
}

/// The viewport a view asks for: its viewer's own screen where it says one (a phone), else what fits its bounds.
export function sizeFor(o: ViewOptions): Size {
  if (o.fit !== undefined && o.fit.width > 0 && o.fit.height > 0) return { width: Math.round(o.fit.width), height: Math.round(o.fit.height), scale: o.fit.scale > 0 ? o.fit.scale : 1 };
  const k = Math.min(1, o.maxWidth / DEFAULT_SIZE.width, o.maxHeight / DEFAULT_SIZE.height);
  return k >= 1 || !(k > 0) ? DEFAULT_SIZE : { width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height, scale: k };
}

export class FarviewScreen implements ScreenSource {
  readonly id: string;
  readonly kind = "browser" as const;
  readonly peek = true;
  readonly farview = true;
  readonly #session: string;
  readonly #port: number;
  readonly #helper: HelperApp | null | undefined;
  readonly #createEncoder: BrowserVideoEncoderFactory | undefined;
  readonly #now: () => number;
  readonly #strikes: CaptureStrikes;
  readonly #peekStrikes: CaptureStrikes;
  readonly #hostAlive: (() => boolean) | undefined;
  readonly #onHostDead: (() => void) | undefined;
  #page: FramePage = { url: "", title: "" };
  #size: Size = DEFAULT_SIZE;
  #watch: FrameLink | null = null;
  readonly #views = new Set<FarviewView>();
  #closed = false;
  changed: () => void = () => {};
  /// Hears each new tab the page asks for, by its address and what links it to this tab.
  opened: (url: string, meta: OpenTabMeta) => void = () => {};
  /// Hears the page close its tab (window.close() in a window a page opened).
  closedByPage: () => void = () => {};

  /// `n`: which of its chat's tabs (0 its first, whose id is the chat's alone).
  constructor(o: { session: string; port: number; n?: number; helper?: HelperApp | null; createEncoder?: BrowserVideoEncoderFactory; now?: () => number; strikes?: CaptureStrikes; peekStrikes?: CaptureStrikes; hostAlive?: () => boolean; onHostDead?: () => void }) {
    this.#session = o.session;
    this.#port = o.port;
    this.#helper = o.helper;
    this.#createEncoder = o.createEncoder;
    this.#now = o.now ?? (() => wall.now());
    this.#strikes = o.strikes ?? new CaptureStrikes();
    this.#peekStrikes = o.peekStrikes ?? new CaptureStrikes();
    this.#hostAlive = o.hostAlive;
    this.#onHostDead = o.onHostDead;
    this.id = `browser:fv_${chatDir(o.session)}${o.n ? `_${o.n}` : ""}`;
  }

  /// Checks whether the backing Farview host died; if so, removes this screen via `onHostDead` and returns true.
  checkDead(): boolean {
    if (this.#closed) return true;
    if (this.#hostAlive !== undefined && !this.#hostAlive()) {
      this.#onHostDead?.();
      return true;
    }
    return false;
  }

  strike(at: number, openedAt: number, peek = false): boolean {
    return (peek ? this.#peekStrikes : this.#strikes).strike(at, openedAt, at - openedAt);
  }

  /// Hears the tab's page and size on a connection of its own while the host runs.
  watch() {
    if (this.#closed || this.#watch !== null) return;
    const link = new FrameLink(this.#port);
    link.heard = (m) => {
      this.heard(m);
      const open = openTabOf(m);
      if (open !== null) this.opened(open.url, open.meta);
      if (m?.closeTab === true) this.closedByPage();
    };
    link.ended = () => {
      if (this.#watch === link) this.#watch = null;
      this.checkDead();
    };
    this.#watch = link;
  }

  heard(m: any) {
    if (m?.page && typeof m.page === "object") {
      const page = { url: String(m.page.url ?? ""), title: String(m.page.title ?? "") };
      if (page.url !== this.#page.url || page.title !== this.#page.title) {
        this.#page = page;
        this.changed();
      }
    }
    if (m?.size && typeof m.size === "object" && m.size.width > 0 && m.size.height > 0) this.#size = { width: m.size.width, height: m.size.height, scale: m.size.scale > 0 ? m.size.scale : this.#size.scale };
  }

  page(): FramePage {
    return this.#page;
  }

  title(): string {
    return this.#page.title || this.#page.url || "Farview";
  }

  size() {
    return { width: Math.round(this.#size.width * this.#size.scale), height: Math.round(this.#size.height * this.#size.scale) };
  }

  openedBy() {
    return this.#session;
  }

  /// Text both ways: what a person copies on the tab reaches their clipboard, what they paste is put where its focus is.
  clipboard(): ClipType[] {
    return ["text"];
  }

  site() {
    try {
      return new URL(this.#page.url).host || undefined;
    } catch {
      return undefined;
    }
  }

  address() {
    return this.#page.url || "about:blank";
  }

  viewing(): number {
    return [...this.#views].filter((v) => !v.peek).length;
  }

  async open(options: ViewOptions): Promise<ScreenView> {
    if (this.#closed || this.checkDead()) throw new ScreenRefused(404, "station.screen.notFound");
    if (!options.codecs.includes("jpeg") && !options.codecs.includes("h264")) throw new Error("This tab is sent as H.264 or JPEG, which this app does not take.");
    let encoder: BrowserVideoEncoder | null = null;
    if (!options.peek && options.codecs.includes("h264")) {
      const sz = sizeFor(options);
      encoder = await createBrowserVideoEncoder({
        helper: this.#helper !== undefined ? this.#helper : defaultFarviewHelper,
        width: Math.round(sz.width * sz.scale),
        height: Math.round(sz.height * sz.scale),
        bitrate: options.bitrate,
        fps: options.fps,
        factory: this.#createEncoder,
      });
    }
    if (encoder === null && !options.codecs.includes("jpeg")) {
      throw new Error("This tab needs H.264 or JPEG, and no H.264 encoder is available.");
    }
    const link = new FrameLink(this.#port);
    if (!(await link.connected) || this.#closed) {
      try { encoder?.close(); } catch {}
      link.close();
      if (this.#closed || this.checkDead()) throw new ScreenRefused(404, "station.screen.notFound");
      throw new Error("Farview frame link could not connect");
    }
    const view = new FarviewView(this, link, options, encoder, this.#now, () => this.#views.delete(view));
    this.#views.add(view);
    return view;
  }

  close() {
    this.#closed = true;
    this.#watch?.close();
    for (const v of [...this.#views]) v.close();
  }
}

class FarviewView implements ScreenView {
  readonly peek: boolean;
  readonly #link: FrameLink;
  readonly #screen: FarviewScreen;
  readonly #gone: () => void;
  readonly #allowJpeg: boolean;
  #encoder: BrowserVideoEncoder | null;
  readonly #now: () => number;
  #size: Size;
  /// Who hears what this view's person copies on the tab.
  #copied: ((clip: Clip) => void) | null = null;
  /// Last human click/key/text timestamp; cleared on page navigation and close.
  #lastHumanActionAt: number | null = null;
  #lastUrl = "";
  /// The newest picture the host said it has, and the one last sent.
  #seq = 1;
  #sent = 0;
  #config: FrameConfig | null = null;
  #wake: (() => void) | null = null;
  #closed = false;
  readonly #openedAt: number;
  #why = "";
  #again: boolean | undefined;
  #ts = 0;
  #buttons = 0;
  #at: { x: number; y: number } | null = null;

  constructor(screen: FarviewScreen, link: FrameLink, o: ViewOptions, encoder: BrowserVideoEncoder | null, now: () => number, gone: () => void) {
    this.#screen = screen;
    this.#link = link;
    this.#allowJpeg = o.codecs.includes("jpeg");
    this.#encoder = encoder;
    this.#now = now;
    this.#openedAt = now();
    this.#gone = gone;
    this.peek = o.peek === true;
    this.#size = sizeFor(o);
    link.heard = (m) => {
      if (m?.page && typeof m.page === "object") {
        const nextUrl = String(m.page.url ?? "");
        if (nextUrl !== "" && nextUrl !== this.#lastUrl) {
          this.#lastUrl = nextUrl;
          this.#lastHumanActionAt = null;
        }
      }
      screen.heard(m);
      if (
        typeof m?.copied === "string" &&
        m.copied !== "" &&
        Buffer.byteLength(m.copied, "utf8") <= CLIP_TEXT_MAX &&
        this.#lastHumanActionAt !== null
      ) {
        const age = this.#now() - this.#lastHumanActionAt;
        if (age >= 0 && age <= HUMAN_COPY_WINDOW_MS) this.#copied?.({ type: "text", text: m.copied });
      }
      if (typeof m?.changed === "number" && m.changed > this.#seq) this.#seq = m.changed;
      // (the host tells the tab's viewport, never this view's scale: its pictures stay at the scale it asked, and a
      // person's pointer is of them. Taken as 1, every tap of a 2x view landed at half its place)
      if (m?.size && typeof m.size === "object" && m.size.width > 0 && m.size.height > 0) this.#size = { width: m.size.width, height: m.size.height, scale: this.#size.scale };
      this.#poke();
    };
    link.ended = () => this.#endUnexpected("the Farview frame link closed");
    link.pageUrl = () => this.#lastUrl || screen.address();
    // A preview looks at the tab as it is laid out; a view lays it out for its viewer.
    if (!this.peek) link.send({ size: this.#size });
    if (this.#encoder !== null) void this.#pumpH264();
  }

  #poke() {
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  #fallbackToJpeg(encoder: BrowserVideoEncoder) {
    if (this.#closed || this.#encoder !== encoder) return;
    this.#encoder = null;
    this.#config = null;
    try {
      encoder.close();
    } catch {}
    if (this.#sent >= this.#seq) this.#sent = this.#seq - 1;
    this.#poke();
  }

  async #pumpH264() {
    const encoder = this.#encoder;
    if (encoder === null) return;
    while (!this.#closed && this.#encoder === encoder) {
      while (!this.#closed && this.#encoder === encoder && this.#seq <= this.#sent) await new Promise<void>((resolve) => (this.#wake = resolve));
      if (this.#closed || this.#encoder !== encoder) break;
      const asked = this.#seq;
      const got = await this.#link.picture("jpeg", H264_JPEG_QUALITY);
      if (got === null) {
        this.#endUnexpected("the Farview frame link closed");
        return;
      }
      if (this.#closed || this.#encoder !== encoder) break;
      this.#sent = Math.max(asked, Number(got.header.seq) || asked);
      this.#ts = Math.max(this.#ts + 1, Math.round(wall.now() * 1000));
      try {
        encoder.pushJpeg(got.data, this.#ts);
      } catch {
        if (!this.#closed && this.#encoder === encoder) {
          if (this.#allowJpeg) {
            this.#fallbackToJpeg(encoder);
            return;
          }
          this.#endUnexpected("the Farview H.264 encoder failed");
        }
        return;
      }
    }
    if (!this.#closed && this.#encoder === encoder) this.#endUnexpected("the Farview H.264 encoder stopped");
  }

  async next(): Promise<Frame | null> {
    if (this.#closed) return null;
    const encoder = this.#encoder;
    if (encoder !== null) {
      let frame: Frame | null = null;
      try {
        frame = await encoder.next();
      } catch {
        frame = null;
      }
      if (this.#closed) return null;
      if (frame !== null) {
        if (frame.ts > this.#ts) this.#ts = frame.ts;
        return frame;
      }
      if (!this.#allowJpeg) {
        this.#endUnexpected("the Farview H.264 encoder stopped");
        return null;
      }
      this.#fallbackToJpeg(encoder);
    }
    while (!this.#closed && this.#seq <= this.#sent) await new Promise<void>((resolve) => (this.#wake = resolve));
    if (this.#closed) return null;
    const asked = this.#seq;
    const got = await this.#link.picture();
    if (got === null) {
      this.#endUnexpected("the Farview frame link closed");
      return null;
    }
    if (this.#closed) return null;
    const delivered = Number(got.header.seq) || asked;
    if (delivered > this.#sent) this.#sent = delivered;
    const width = Number(got.header.width) || 0, height = Number(got.header.height) || 0;
    let config: FrameConfig | undefined;
    if (got.data.byteLength > 0 && (this.#config === null || this.#config.width !== width || this.#config.height !== height)) {
      config = this.#config = { codec: "jpeg", width, height };
    }
    // ts in microseconds, rising: the order pictures were taken in is all a JPEG view goes by.
    this.#ts += 1;
    return { ...(config ? { config } : {}), key: true, ts: this.#ts, data: got.data, ...(got.url !== "" ? { pageUrl: got.url } : {}) };
  }

  rate(bps: number) {
    if (!this.#closed && this.#encoder !== null) this.#encoder.setBitrate(bps);
  }

  keyframe() {
    if (this.#closed) return;
    if (this.#encoder !== null) {
      this.#encoder.requestKeyframe();
      return;
    }
    if (this.#sent >= this.#seq) this.#sent = this.#seq - 1;
    this.#poke();
  }

  isEnded(): boolean {
    return this.#closed || this.#link.closed;
  }

  async freshFrame(): Promise<Frame | null> {
    if (this.#closed || this.#link.closed) return null;
    const asked = this.#seq;
    const got = await this.#link.picture();
    if (got === null || this.#closed) return null;
    const delivered = Number(got.header.seq) || asked;
    if (delivered > this.#sent) this.#sent = delivered;
    if (this.#seq > this.#sent) this.#poke();
    const width = Number(got.header.width) || 0, height = Number(got.header.height) || 0;
    const config: FrameConfig = { codec: "jpeg", width, height };
    if (got.data.byteLength > 0) this.#config = config;
    this.#ts += 1;
    return { config, key: true, ts: this.#ts, data: got.data, ...(got.url !== "" ? { pageUrl: got.url } : {}) };
  }

  async input(event: ScreenInput): Promise<void> {
    if (
      (event.t === "pointer" && (event.kind === "down" || event.kind === "up")) ||
      (event.t === "key" && event.kind === "down") ||
      (event.t === "text" && event.text !== "")
    ) {
      this.#lastHumanActionAt = this.#now();
    }
    if (event.t === "pointer") {
      const before = this.#buttons;
      if (event.kind === "move") {
        this.#buttons = event.buttons;
        this.#at = { x: event.x, y: event.y };
      } else if (event.kind === "down") {
        if (this.#at === null || this.#at.x !== event.x || this.#at.y !== event.y) {
          const pre = inputOf({ ...event, kind: "move", buttons: before }, this.#size);
          if (pre !== null) await this.#link.sendAsync(pre);
        }
        this.#at = { x: event.x, y: event.y };
        this.#buttons = event.buttons;
      } else {
        this.#at = { x: event.x, y: event.y };
        const released = before & ~event.buttons;
        const button: "left" | "right" | "middle" = event.button ?? (
          (released & 2) !== 0 ? "right" : (released & 4) !== 0 ? "middle" : (released & 1) !== 0 ? "left"
          : (before & 2) !== 0 ? "right" : (before & 4) !== 0 ? "middle" : "left"
        );
        const clearBit = event.button !== undefined
          ? (event.button === "left" ? 1 : event.button === "right" ? 2 : 4)
          : (released !== 0 ? released : (before & -before) || (event.buttons & -event.buttons));
        this.#buttons = event.buttons & ~clearBit;
        const m = inputOf({ ...event, button, buttons: this.#buttons }, this.#size);
        if (m !== null) await this.#link.sendAsync(m);
        return;
      }
    }
    const m = inputOf(event, this.#size);
    if (m !== null) await this.#link.sendAsync(m);
  }

  /// A paste: the text put where the tab's focus is, as typed (the host has no clipboard of its own).
  async setClipboard(clip: Clip, paste: boolean): Promise<void> {
    if (clip.type === "text" && paste && clip.text !== "") this.#link.send({ text: clip.text });
  }

  watchClipboard(heard: (clip: Clip) => void): () => void {
    this.#copied = heard;
    return () => {
      if (this.#copied === heard) this.#copied = null;
    };
  }

  bounds(maxWidth: number, maxHeight: number) {
    if (this.#closed || this.peek) return;
    const size = sizeFor({ maxWidth, maxHeight, codecs: this.#encoder ? ["h264", "jpeg"] : ["jpeg"] });
    if (size.width === this.#size.width && size.height === this.#size.height && size.scale === this.#size.scale) return;
    this.#size = size;
    this.#link.send({ size });
  }

  video(): ScreenVideo {
    if (this.#encoder !== null) {
      const info = this.#encoder.info();
      return { capture: "Farview", encoder: info.encoder, hardware: info.hardware };
    }
    return { capture: "Farview" };
  }

  why(): string | undefined {
    return this.#why === "" ? undefined : this.#why;
  }

  reopen(): boolean | undefined {
    return this.#again;
  }

  #endUnexpected(why: string) {
    if (this.#closed) return;
    if (this.#screen.checkDead()) {
      this.close();
      return;
    }
    this.#why = why;
    this.#again = this.#screen.strike(this.#now(), this.#openedAt, this.peek);
    this.close();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#lastHumanActionAt = null;
    this.#copied = null;
    const encoder = this.#encoder;
    this.#encoder = null;
    try {
      encoder?.close();
    } catch {}
    this.#link.close();
    this.#gone();
    this.#poke();
    log.info("browser", "a view of a chat's Farview ended", { screen: this.#screen.id });
  }
}
