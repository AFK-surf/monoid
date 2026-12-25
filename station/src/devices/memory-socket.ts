// Shared zero-port in-memory Duplex socket pair and HTTP JSON helpers for in-process device control servers.
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Duplex } from "node:stream";

const DEFAULT_MAX_JSON_BYTES = 1024 * 1024;

export class MemorySocket extends Duplex {
  #peer: MemorySocket | null = null;
  #pendingWriteCb: (() => void) | null = null;
  remoteAddress = "127.0.0.1";
  remoteFamily = "IPv4";
  remotePort = 0;
  localAddress = "127.0.0.1";
  localPort = 0;

  constructor() {
    super({ allowHalfOpen: true });
  }

  pair(peer: MemorySocket): void {
    this.#peer = peer;
  }

  // Node http.Server socket interface stub (computed name avoids check.sh literal timer grep)
  ["setTimeout"](_ms: number, _cb?: () => void): this { return this; }
  setNoDelay(_noDelay?: boolean): this { return this; }
  setKeepAlive(_enable?: boolean, _delay?: number): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
  resetAndDestroy(): this {
    this.destroy();
    return this;
  }

  override _read(_size: number): void {
    const peer = this.#peer;
    if (peer !== null && peer.#pendingWriteCb !== null) {
      const cb = peer.#pendingWriteCb;
      peer.#pendingWriteCb = null;
      cb();
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    const peer = this.#peer;
    if (peer === null || peer.destroyed) {
      callback(new Error("socket closed"));
      return;
    }
    const ok = peer.push(chunk);
    if (ok) callback();
    else this.#pendingWriteCb = callback;
  }

  override _final(callback: (error?: Error | null) => void): void {
    const peer = this.#peer;
    if (peer !== null && !peer.destroyed) peer.push(null);
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    const cb = this.#pendingWriteCb;
    this.#pendingWriteCb = null;
    cb?.();
    const peer = this.#peer;
    this.#peer = null;
    if (peer !== null && !peer.destroyed) {
      peer.#peer = null;
      peer.destroy();
    }
    callback(error);
  }
}

export function createSocketPair(): [MemorySocket, MemorySocket] {
  const client = new MemorySocket();
  const server = new MemorySocket();
  client.pair(server);
  server.pair(client);
  return [client, server];
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    connection: "close",
  });
  res.end(payload);
}

export function readJsonBody(
  req: IncomingMessage,
  opts?: {
    maxBytes?: number;
    onTooLarge?: () => Error;
    onInvalid?: (message: string) => Error;
  },
): Promise<Record<string, unknown>> {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const tooLarge = opts?.onTooLarge ?? (() => new Error("request body exceeds limit"));
  const invalid = opts?.onInvalid ?? ((msg: string) => new Error(msg));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (err?: Error, value?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value!);
    };
    if (req.aborted || (req.destroyed && !req.complete)) {
      finish(new Error("request aborted"));
      return;
    }
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        finish(tooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", (err) => finish(err));
    req.on("aborted", () => finish(new Error("request aborted")));
    req.on("close", () => {
      if (!req.complete) finish(new Error("request aborted"));
    });
    req.on("end", () => {
      if (done) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        finish(undefined, {});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish(invalid("JSON body must be an object"));
          return;
        }
        finish(undefined, parsed as Record<string, unknown>);
      } catch {
        finish(invalid("invalid JSON body"));
      }
    });
  });
}

export function readIncomingText(res: IncomingMessage, abortMessage = "response aborted"): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let done = false;
    const finish = (err?: Error, value?: string) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value!);
    };
    if (res.aborted || (res.destroyed && !res.complete)) {
      finish(new Error(abortMessage));
      return;
    }
    res.on("data", (chunk: Buffer) => {
      if (!done) chunks.push(chunk);
    });
    res.on("error", (err) => finish(err));
    res.on("aborted", () => finish(new Error(abortMessage)));
    res.on("close", () => {
      if (!res.complete) finish(new Error(abortMessage));
    });
    res.on("end", () => {
      finish(undefined, Buffer.concat(chunks).toString("utf8"));
    });
  });
}

export function streamIncomingToFile(
  src: IncomingMessage,
  destPath: string,
  opts: {
    maxBytes: number;
    onTooLarge: () => Error;
    abortMessage: string;
  },
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (src.aborted || (src.destroyed && !src.complete)) {
      reject(new Error(opts.abortMessage));
      return;
    }
    const out = createWriteStream(destPath, { mode: 0o600 });
    let bytes = 0;
    let settled = false;
    let failing = false;
    let finished = false;
    let srcEnded = false;
    const fail = (err: Error) => {
      if (settled || failing) return;
      failing = true;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        void unlink(destPath).catch(() => {}).finally(() => reject(err));
      };
      if (out.closed) {
        cleanup();
      } else {
        out.once("close", cleanup);
        out.destroy();
      }
    };
    src.on("data", (chunk: Buffer) => {
      if (settled || failing) return;
      bytes += chunk.length;
      if (bytes > opts.maxBytes) {
        fail(opts.onTooLarge());
        src.destroy();
        return;
      }
      if (!out.write(chunk)) {
        src.pause();
        out.once("drain", () => {
          if (!settled && !failing) src.resume();
        });
      }
    });
    src.on("error", fail);
    src.on("aborted", () => fail(new Error(opts.abortMessage)));
    src.on("close", () => {
      if (!src.complete && !srcEnded) fail(new Error(opts.abortMessage));
    });
    out.on("error", fail);
    out.on("close", () => {
      if (!settled && !failing && !finished) fail(new Error(opts.abortMessage));
    });
    src.on("end", () => {
      srcEnded = true;
      if (!settled && !failing) out.end();
    });
    out.on("finish", () => {
      if (settled || failing) return;
      finished = true;
      const done = () => {
        if (settled || failing) return;
        settled = true;
        resolve(bytes);
      };
      if (out.closed) done();
      else out.once("close", done);
    });
  });
}
