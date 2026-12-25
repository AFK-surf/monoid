// A connection to Chrome's DevTools protocol (CDP) over its WebSocket: requests answered by id, events heard, sessions
// of targets flattened onto it (`sessionId`). The station's browser holds one to watch the tabs, and each screen view
// one of its own, so neither is in the way of the agents' own connections.
import WebSocket from "ws";
import { wall } from "../ops/fibers.ts";

export type CdpEvent = { method: string; params: any; sessionId?: string };

export type CdpSendOptions = { signal?: AbortSignal; timeoutMs?: number };

export interface Cdp {
  /// A command's result; fails with Chrome's error message, or when the connection is gone.
  send(method: string, params?: object, sessionId?: string, options?: CdpSendOptions): Promise<any>;
  /// Hears every event; the returned function stops hearing.
  on(listener: (event: CdpEvent) => void): () => void;
  /// Settled once the connection is gone, whichever side ended it.
  readonly closed: Promise<void>;
  close(): void;
}

/// How long a connection is given to open, and a command to be answered (Chrome's time: the machine's clock).
const OPEN_MS = 10_000;
const ANSWER_MS = 30_000;

export async function connectCdp(url: string): Promise<Cdp> {
  const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  let next = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(event: CdpEvent) => void>();
  let gone = false;
  let ended!: () => void;
  const closed = new Promise<void>((r) => (ended = r));
  const end = () => {
    if (gone) return;
    gone = true;
    for (const p of pending.values()) p.reject(new Error("the browser's DevTools connection closed"));
    pending.clear();
    listeners.clear();
    ended();
  };
  await wall.within(
    OPEN_MS,
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
        if (err) reject(err);
        else resolve();
      };
      const onOpen = () => {
        // Attach terminal listeners synchronously on `open` so a Close frame arriving in the same chunk as HTTP 101 cannot be missed.
        ws.on("close", end);
        ws.on("error", end);
        done();
      };
      const onError = (err: Error) => done(err);
      const onClose = () => done(new Error(`the browser's DevTools connection closed while opening ${url}`));
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    }),
    `the browser's DevTools did not answer at ${url}`,
  ).catch((e) => {
    ws.on("error", () => {});
    ws.terminate();
    end();
    throw e;
  });
  if (ws.readyState === WebSocket.CLOSED) end();
  ws.on("message", (raw) => {
    let message: any;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const p = pending.get(message.id);
      if (p === undefined) return;
      pending.delete(message.id);
      if (message.error) p.reject(new Error(`${message.error.message ?? "CDP error"}${message.error.data ? `: ${message.error.data}` : ""}`));
      else p.resolve(message.result ?? {});
    } else if (typeof message.method === "string") {
      for (const listener of [...listeners]) listener({ method: message.method, params: message.params ?? {}, sessionId: message.sessionId });
    }
  });
  return {
    send(method, params = {}, sessionId, options) {
      if (gone || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("the browser's DevTools connection closed"));
      }
      if (options?.signal?.aborted) return Promise.reject(new Error(`the browser command ${method} was aborted`));
      const id = ++next;
      let payload: string;
      try {
        payload = JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId });
      } catch (e) {
        return Promise.reject(e);
      }
      const timeoutMs = options?.timeoutMs ?? ANSWER_MS;
      const signal = options?.signal;
      let cancelTimer = () => {};
      let onAbort = () => {};
      let rejectPending!: (e: Error) => void;
      const answer = new Promise<any>((resolve, reject) => {
        rejectPending = reject;
        pending.set(id, { resolve, reject });
        // timer: per-request CDP response deadline (defaults to ANSWER_MS)
        cancelTimer = wall.after(timeoutMs, () => {
          pending.delete(id);
          reject(new Error(`the browser did not answer ${method}`));
        });
        if (signal !== undefined) {
          onAbort = () => {
            pending.delete(id);
            reject(new Error(`the browser command ${method} was aborted`));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      const settled = answer.finally(() => {
        pending.delete(id);
        cancelTimer();
        signal?.removeEventListener("abort", onAbort);
      });
      try {
        ws.send(payload, (err) => {
          if (err) {
            pending.delete(id);
            rejectPending(err);
          }
        });
      } catch (e) {
        pending.delete(id);
        rejectPending(e instanceof Error ? e : new Error(String(e)));
      }
      return settled;
    },
    on(listener) {
      if (gone) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    closed,
    close() {
      if (!gone && ws.readyState === WebSocket.OPEN) ws.close();
      end();
    },
  };
}
