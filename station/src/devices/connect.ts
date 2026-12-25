// What a device is reached at from the machine it is attached to (设备, 2026-11-10): a connection whose bytes go to it
// as they are, carried to a chat's station over the mesh (mesh/peer-http.ts, a tunnel's `device`). An address and
// port its network reaches (`tcp`); this machine's adb server, which has the phone or board on its USB (`adb`: the
// chat names it with `-s <serial>`); a serial port, set raw at its speed (`serial`).
import { spawn } from "node:child_process";
import { close as closeFd, constants, createReadStream, createWriteStream, open } from "node:fs";
import { type Socket, connect } from "node:net";
import { Duplex } from "node:stream";
import type { AndroidTvProtocol, Device } from "../../../shared/rig-form.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import type { AirPlayControlServer } from "./airplay/server.ts";
import type { AndroidTvControlServer, AndroidTvDeviceRef } from "./android-tv/server.ts";

/// How long a device's address has to take a connection.
const REACH_MS = 10_000;
/// The adb server a machine's own adb starts, where its USB phones are.
export const ADB_PORT = 5037;
/// A serial port's speed when none was given.
export const BAUD_DEFAULT = 115200;

/// A connection to `host:port`: paused, half-open (as peer-forward.ts's `reachLocal` gives one).
export function reachTcp(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, allowHalfOpen: true });
    const stop = wall.after(REACH_MS, () => {
      socket.destroy();
      reject(new Error(`${host}:${port} took no connection within ${REACH_MS / 1000} s`));
    });
    socket.once("error", (error) => {
      stop();
      reject(error);
    });
    socket.once("connect", () => {
      stop();
      socket.removeAllListeners("error");
      socket.on("error", () => {});
      socket.pause();
      resolve(socket);
    });
  });
}

/// `host:port` (a bracketed IPv6 address too) split.
export function hostPort(target: string): { host: string; port: number } {
  const at = target.lastIndexOf(":");
  const host = target.slice(0, at).replace(/^\[(.*)\]$/, "$1");
  return { host, port: Number(target.slice(at + 1)) };
}

/// The serial port at `path` set raw at `baud` (stty: its flag for the device is -F on Linux, -f on a Mac).
function setRaw(path: string, baud: number): Promise<void> {
  const flag = platform.os === "macos" ? "-f" : "-F";
  return new Promise((resolve, reject) => {
    const child = spawn("stty", [flag, path, "raw", "-echo", String(baud)], { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    // (heard before its stderr: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`stty ${path}: ${said.trim() || `exit ${code}`}`))));
    child.stderr?.on("data", (chunk: Buffer) => (said += chunk.toString()));
  });
}

/// The serial port at `path`, both ways, as one stream: paused, as a socket from `reachTcp` is.
async function reachSerial(path: string, baud: number): Promise<Duplex> {
  if (platform.os === "windows") throw new Error("serial ports are not reached on Windows stations yet");
  await setRaw(path, baud);
  const fd = await new Promise<number>((resolve, reject) => open(path, constants.O_RDWR | constants.O_NOCTTY, (error, fd) => (error ? reject(error) : resolve(fd))));
  const readable = createReadStream("", { fd, autoClose: false });
  const writable = createWriteStream("", { fd, autoClose: false });
  const both = Duplex.from({ readable, writable });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    readable.destroy();
    writable.destroy();
    closeFd(fd, () => {});
  };
  both.once("close", close);
  both.on("error", () => {});
  both.pause();
  return both;
}

const ADB_FRAME_HEAD = /^[0-9a-f]{4}$/;

/// Single-port 4-byte transparent demuxer for `android_tv` devices:
/// - If the first 4 bytes match an ADB client frame length (`^[0-9a-f]{4}$`, e.g. `000c`) and the device has
///   `adb` enabled, connects the TV to the isolated Android TV ADB server and pipes the stream straight to it.
/// - Otherwise (HTTP requests such as `GET ` / `POST`), pipes the stream to the in-process `AndroidTvControlServer`.
function reachAndroidTv(ref: AndroidTvDeviceRef, androidTv: AndroidTvControlServer): Duplex {
  const hasAdb = Boolean(ref.protocols?.includes("adb"));
  let headChunks: Buffer[] = [];
  let headLen = 0;
  let upstream: Duplex | null = null;
  let resolving = false;
  let pendingFirstCb: ((err?: Error | null) => void) | null = null;
  let pendingWrites: { chunk: Buffer; cb: (err?: Error | null) => void }[] = [];
  let pendingFinal: ((err?: Error | null) => void) | null = null;

  const failPending = (error: Error) => {
    headChunks = [];
    headLen = 0;
    const fcbFirst = pendingFirstCb;
    pendingFirstCb = null;
    const queued = pendingWrites;
    pendingWrites = [];
    const fcbFinal = pendingFinal;
    pendingFinal = null;
    fcbFirst?.(error);
    for (const item of queued) item.cb(error);
    fcbFinal?.(error);
  };

  const attachUpstream = (u: Duplex, initial: Buffer) => {
    resolving = false;
    upstream = u;
    const firstCb = pendingFirstCb;
    pendingFirstCb = null;
    const queued = pendingWrites;
    pendingWrites = [];
    const fcb = pendingFinal;
    pendingFinal = null;

    let upstreamEnded = false;
    u.on("data", (c: Buffer) => {
      if (!demux.push(c)) u.pause();
    });
    u.on("end", () => {
      upstreamEnded = true;
      demux.push(null);
    });
    u.on("error", (err) => {
      demux.destroy(err);
    });
    u.on("close", () => {
      if (demux.destroyed) return;
      if (!upstreamEnded || demux.readableEnded) demux.destroy();
      else demux.once("end", () => { if (!demux.destroyed) demux.destroy(); });
    });
    u.resume();

    if (initial.length > 0) {
      u.write(initial, firstCb ?? undefined);
    } else {
      firstCb?.();
    }
    for (const item of queued) {
      u.write(item.chunk, item.cb);
    }
    if (fcb !== null) {
      u.end(fcb);
    }
  };

  const resolveRoute = (initial: Buffer, firstCb: (err?: Error | null) => void) => {
    resolving = true;
    pendingFirstCb = firstCb;
    const isAdb = hasAdb && initial.length >= 4 && ADB_FRAME_HEAD.test(initial.subarray(0, 4).toString("ascii"));
    let openPromise: Promise<Duplex | null>;
    try {
      openPromise = isAdb
        ? androidTv.ensureAdbConnected(ref).then(() => (demux.destroyed ? null : androidTv.openRawAdbConnection()))
        : Promise.resolve(androidTv.open(ref));
    } catch (err) {
      openPromise = Promise.reject(err);
    }

    openPromise.then(
      (u) => {
        if (u === null || demux.destroyed) {
          resolving = false;
          u?.destroy();
          failPending(new Error("stream closed"));
          return;
        }
        if (u.destroyed) {
          const error = new Error("upstream closed");
          resolving = false;
          failPending(error);
          demux.destroy(error);
          return;
        }
        attachUpstream(u, initial);
      },
      (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        resolving = false;
        failPending(error);
        if (!demux.destroyed) demux.destroy(error);
      },
    );
  };

  const demux = new Duplex({
    allowHalfOpen: true,
    read() {
      upstream?.resume();
    },
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (demux.destroyed) {
        callback(new Error("stream closed"));
        return;
      }
      if (upstream !== null) {
        upstream.write(chunk, callback);
        return;
      }
      if (resolving) {
        pendingWrites.push({ chunk, cb: callback });
        return;
      }
      headChunks.push(chunk);
      headLen += chunk.length;
      if (headLen >= 4) {
        const initial = Buffer.concat(headChunks);
        headChunks = [];
        headLen = 0;
        resolveRoute(initial, callback);
      } else {
        callback();
      }
    },
    final(callback: (error?: Error | null) => void) {
      if (demux.destroyed) {
        callback(new Error("stream closed"));
        return;
      }
      if (upstream !== null) {
        upstream.end(callback);
        return;
      }
      if (resolving) {
        pendingFinal = callback;
        return;
      }
      if (headLen > 0) {
        const initial = Buffer.concat(headChunks);
        headChunks = [];
        headLen = 0;
        pendingFinal = callback;
        resolveRoute(initial, () => {});
        return;
      }
      callback();
    },
    destroy(error: Error | null, callback: (error?: Error | null) => void) {
      resolving = false;
      upstream?.destroy();
      upstream = null;
      failPending(error ?? new Error("stream closed"));
      callback(error);
    },
  });
  demux.on("error", () => {});
  demux.pause();
  return demux;
}

/// A connection to device `d` from this machine.
export async function reachDevice(
  d: Device & { ws?: string },
  airplay?: AirPlayControlServer,
  androidTv?: AndroidTvControlServer,
): Promise<Duplex> {
  switch (d.kind) {
    case "tcp": {
      const { host, port } = hostPort(d.target);
      return reachTcp(host, port);
    }
    case "adb":
      return reachTcp("127.0.0.1", ADB_PORT);
    case "serial":
      return reachSerial(d.target, d.baud ?? BAUD_DEFAULT);
    case "airplay":
      if (airplay === undefined) throw new Error("airplay control server is not available on this station");
      return airplay.open({ id: d.id, ws: d.ws ?? "", target: d.target, name: d.name });
    case "android_tv": {
      if (androidTv === undefined) throw new Error("android_tv control server is not available on this station");
      const protocols = Array.isArray(d.protocols)
        ? d.protocols.filter((p): p is AndroidTvProtocol => p === "atv_remote" || p === "adb")
        : undefined;
      return reachAndroidTv(
        { id: d.id, ws: d.ws ?? "", target: d.target, name: d.name, ...(protocols ? { protocols } : {}) },
        androidTv,
      );
    }
  }
}
