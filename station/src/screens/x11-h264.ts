// X11 video for a client that takes H.264. Capture runs continuously, but only the newest raw picture is retained.
// A second ffmpeg encodes one picture when the transport asks for one: dropping an encoded delta frame would break
// every frame that refers to it. FLV gives each encoded packet a length and carries the avcC the clients already use.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { wall } from "../ops/fibers.ts";
import type { Frame, ScreenVideo } from "./source.ts";

type Size = { width: number; height: number };
type Picture = { data: Buffer; ts: number };
type Pending = { resolve: (frame: Frame | null) => void; submitted: boolean; ts: number };
export type X11Spawn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcessWithoutNullStreams;
const MAX_PACKET = 16 * 1024 * 1024;
const OPEN_TIMEOUT = 10_000;
const RESTART_MS = 4_000;
const MIN_RATE = 300_000;
const MAX_RATE = 60_000_000;

/// ffmpeg may be blocked waiting for another raw picture; closing its input lets it observe termination.
function stopEncoder(child: ChildProcessWithoutNullStreams | null) {
  if (!child) return;
  try { child.stdin?.destroy(); } catch {}
  try { child.kill(); } catch {}
}

export class X11H264 {
  readonly ready: Promise<void>;
  readonly #ffmpeg: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #size: Size;
  readonly #fps: number;
  readonly #spawn: X11Spawn;
  readonly #capture: ChildProcessWithoutNullStreams | null = null;
  readonly #gone: () => void;
  readonly #rawSize: number;
  readonly #pool: Buffer[] = [];
  #building: Buffer;
  #built = 0;
  #latest: Picture | null = null;
  #encoder: ChildProcessWithoutNullStreams | null = null;
  #carry: Buffer = Buffer.alloc(0);
  #header = false;
  #description: Uint8Array | null = null;
  #config = true;
  #requested: number;
  #encoding = 0;
  #restarted = -Infinity;
  #force = false;
  #pending: Pending | null = null;
  #first: Frame | null = null;
  #lastTs = 0;
  #ended = false;
  #closed = false;
  #failure = "X11 H.264 capture ended";
  #stderr = "";
  #timer: () => void = () => {};

  constructor(
    ffmpeg: string,
    env: NodeJS.ProcessEnv,
    screen: Size,
    picture: Size,
    fps: number,
    bitrate: number | undefined,
    gone: () => void,
    spawnFn: X11Spawn = spawn,
  ) {
    this.#ffmpeg = ffmpeg;
    this.#env = env;
    this.#size = picture;
    this.#fps = fps;
    this.#spawn = spawnFn;
    this.#gone = gone;
    const initialRate = bitrate !== undefined && Number.isFinite(bitrate) ? bitrate : 1_500_000;
    this.#requested = Math.min(MAX_RATE, Math.max(MIN_RATE, initialRate));
    this.#rawSize = picture.width * picture.height * 3 / 2;
    this.#building = Buffer.allocUnsafe(this.#rawSize);
    const args = ["-nostdin", "-loglevel", "error", "-f", "x11grab", "-draw_mouse", "1", "-framerate", String(fps),
      "-video_size", `${screen.width}x${screen.height}`, "-i", env.DISPLAY!, "-vf", `scale=${picture.width}:${picture.height}:flags=fast_bilinear`,
      "-pix_fmt", "yuv420p", "-threads", "1", "-f", "rawvideo", "pipe:1"];
    try {
      const capture = this.#spawn(ffmpeg, args, { env, stdio: ["pipe", "pipe", "pipe"] });
      this.#capture = capture;
      // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
      capture.on("error", (error) => this.#end(error.message));
      capture.on("close", () => this.#end(this.#stderr || "X11 capture ended"));
      capture.stdin?.on("error", () => {});
      capture.stdin?.end();
      capture.stderr?.on("data", (data: Buffer) => this.#errorText(data));
      capture.stdout?.on("data", (data: Buffer) => this.#raw(data));
      this.#timer = wall.after(OPEN_TIMEOUT, () => this.#end("X11 H.264 capture did not produce a frame"));
    } catch (error) {
      this.#end(error instanceof Error ? error.message : String(error));
    }
    // Open waits for an actual encoded frame, so a missing encoder or inaccessible display is reported to the viewer.
    this.ready = this.#acquire().then((frame) => {
      if (!frame || this.#ended) throw new Error(this.#failure);
      this.#first = frame;
      this.#timer();
    });
    this.ready.catch(() => {});
  }

  #errorText(data: Buffer) { this.#stderr = (this.#stderr + data.toString()).slice(-2000).trim(); }
  #recycle(data: Buffer) { if (!this.#ended && this.#pool.length < 2) this.#pool.push(data); }

  #raw(chunk: Buffer) {
    if (this.#ended) return;
    let at = 0;
    while (at < chunk.length) {
      const take = Math.min(chunk.length - at, this.#rawSize - this.#built);
      chunk.copy(this.#building, this.#built, at, at + take);
      this.#built += take;
      at += take;
      if (this.#built !== this.#rawSize) continue;
      if (this.#latest) this.#recycle(this.#latest.data);
      this.#latest = { data: this.#building, ts: Number(process.hrtime.bigint() / 1000n) };
      this.#building = this.#pool.pop() ?? Buffer.allocUnsafe(this.#rawSize);
      this.#built = 0;
      this.#submit();
    }
  }

  #startEncoder() {
    const old = this.#encoder;
    this.#encoder = null;
    stopEncoder(old);
    this.#carry = Buffer.alloc(0);
    this.#header = false;
    this.#description = null;
    this.#config = true;
    this.#force = false;
    this.#encoding = Math.round(this.#requested);
    this.#restarted = wall.now();
    const maxrate = Math.round(this.#encoding * 1.15);
    const bufsize = Math.max(100_000, Math.round(this.#encoding * 0.25));
    const maxQp = this.#encoding >= 3_000_000 ? 38 : this.#encoding >= 1_500_000 ? 42 : 48;
    const args = ["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-video_size", `${this.#size.width}x${this.#size.height}`,
      "-framerate", String(this.#fps), "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "baseline",
      // Tight VBV (1.15x maxrate, 250ms bufsize), infinite/on-demand GOP, and bitrate-adaptive QP ceiling.
      "-pix_fmt", "yuv420p", "-g", "999999", "-b:v", String(this.#encoding), "-maxrate", String(maxrate),
      "-bufsize", String(bufsize), "-qmax", String(maxQp), "-x264-params", `vbv-init=0.5:qpmax=${maxQp}:qpmin=18:scenecut=0`,
      "-threads", "1", "-flvflags", "no_duration_filesize", "-flush_packets", "1", "-f", "flv", "pipe:1"];
    let encoder: ChildProcessWithoutNullStreams;
    try {
      encoder = this.#spawn(this.#ffmpeg, args, { env: this.#env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      this.#end(error instanceof Error ? error.message : String(error));
      return;
    }
    this.#encoder = encoder;
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    encoder.on("error", (error) => { if (this.#encoder === encoder) this.#end(error.message); });
    encoder.on("close", () => { if (this.#encoder === encoder) this.#end(this.#stderr || "H.264 encoder ended"); });
    encoder.stderr?.on("data", (data: Buffer) => { if (this.#encoder === encoder) this.#errorText(data); });
    encoder.stdout?.on("data", (data: Buffer) => { if (this.#encoder === encoder) this.#flv(data); });
    encoder.stdin?.on("error", (error) => { if (this.#encoder === encoder) this.#end(error.message); });
  }

  #submit() {
    const pending = this.#pending;
    if (this.#ended || !pending || pending.submitted || !this.#latest) return;
    // Restart ffmpeg only on substantial bitrate shifts (>= 35% drop or >= 80% rise) with >= 4000ms cooldown
    // to avoid killing the encoder and flashing black/IDR frames on minor network jitter.
    const elapsed = wall.now() - this.#restarted;
    const down = this.#requested <= this.#encoding * 0.65 && elapsed >= RESTART_MS;
    const up = this.#requested >= this.#encoding * 1.8 && elapsed >= RESTART_MS * 2;
    if (!this.#encoder || this.#force || down || up) this.#startEncoder();
    if (this.#ended) return;
    const stdin = this.#encoder?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.#end("H.264 encoder closed before taking a frame");
      return;
    }
    const picture = this.#latest;
    this.#latest = null;
    pending.ts = picture.ts;
    pending.submitted = true;
    try {
      stdin.write(picture.data, () => this.#recycle(picture.data));
    } catch (error) {
      this.#end(error instanceof Error ? error.message : String(error));
    }
  }

  #flv(chunk: Buffer) {
    if (this.#ended) return;
    if (this.#carry.length + chunk.length > MAX_PACKET) return this.#end("H.264 packet is too large");
    this.#carry = this.#carry.length ? Buffer.concat([this.#carry, chunk]) : chunk;
    if (!this.#header) {
      if (this.#carry.length < 9) return;
      const offset = this.#carry.readUInt32BE(5);
      if (this.#carry.toString("ascii", 0, 3) !== "FLV" || this.#carry[3] !== 1 || offset < 9 || offset > 1024) {
        return this.#end("invalid H.264 stream header");
      }
      if (this.#carry.length < offset + 4) return;
      if (this.#carry.readUInt32BE(offset) !== 0) return this.#end("invalid H.264 stream header");
      this.#carry = this.#carry.subarray(offset + 4);
      this.#header = true;
    }
    while (this.#carry.length >= 11) {
      const type = this.#carry[0]!;
      const length = this.#carry.readUIntBE(1, 3);
      if (length > MAX_PACKET) return this.#end("H.264 packet is too large");
      const total = 11 + length + 4;
      if (this.#carry.length < total) return;
      if (this.#carry.readUInt32BE(11 + length) !== 11 + length) return this.#end("invalid FLV previous tag size");
      const payload = this.#carry.subarray(11, 11 + length);
      this.#carry = this.#carry.subarray(total);
      if (type !== 9 || payload.length < 5 || (payload[0]! & 15) !== 7) continue;
      if (payload[1] === 0) {
        const desc = Uint8Array.from(payload.subarray(5));
        if (desc.length < 7) return this.#end("invalid H.264 configuration record");
        this.#description = desc;
        continue;
      }
      if (payload[1] !== 1) continue;
      if (payload.length <= 5) return this.#end("empty H.264 video payload");
      const pending = this.#pending;
      if (!pending?.submitted) return this.#end("unexpected H.264 frame");
      const key = (payload[0]! >> 4) === 1;
      if (this.#config && (!this.#description || !key)) return this.#end("H.264 stream did not start with a key frame and configuration");
      const ts = Math.max(this.#lastTs + 1, pending.ts);
      this.#lastTs = ts;
      const config = this.#config ? { config: { codec: "h264" as const, ...this.#size, description: this.#description! } } : {};
      this.#config = false;
      this.#pending = null;
      pending.resolve({ ...config, key, ts, data: Buffer.from(payload.subarray(5)) });
    }
  }

  #acquire(): Promise<Frame | null> {
    if (this.#ended) return Promise.resolve(null);
    if (this.#pending) return Promise.reject(new Error("a frame is already being captured"));
    return new Promise((resolve) => { this.#pending = { resolve, submitted: false, ts: 0 }; this.#submit(); });
  }

  async next(): Promise<Frame | null> {
    await this.ready;
    if (this.#ended) return null;
    if (this.#first) { const frame = this.#first; this.#first = null; return frame; }
    return this.#acquire();
  }

  rate(bits: number) {
    if (Number.isFinite(bits)) this.#requested = Math.min(MAX_RATE, Math.max(MIN_RATE, bits));
  }
  keyframe() { this.#force = true; }
  video(): ScreenVideo { return { capture: "X11", encoder: "ffmpeg libx264 (software)", hardware: false }; }

  #end(reason: string, closed = false) {
    if (this.#ended) return;
    this.#ended = true;
    this.#failure = reason.trim();
    this.#closed = closed;
    this.#timer();
    try { this.#capture?.stdin?.destroy(); } catch {}
    try { this.#capture?.kill(); } catch {}
    const encoder = this.#encoder;
    this.#encoder = null;
    stopEncoder(encoder);
    this.#first = null;
    this.#latest = null;
    this.#pool.length = 0;
    this.#carry = Buffer.alloc(0);
    const pending = this.#pending;
    this.#pending = null;
    pending?.resolve(null);
    this.#gone();
  }
  /// Why its capture or encoder ended by itself (ffmpeg's words); none once it was closed.
  why(): string | undefined { return this.#ended && !this.#closed ? this.#failure : undefined; }
  close() { this.#end("X11 H.264 view closed", true); }
}
