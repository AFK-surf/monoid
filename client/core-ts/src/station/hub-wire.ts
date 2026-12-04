// User-client Monoid Hub wire (`role: "client"`): multiplexes RPCs (`client.req`/`client.res`) and every station's
// `/admin/api/events` SSE stream in a workspace over ONE single bidirectional WebSocket per Hub URL, authenticated
// with pure post-quantum ML-DSA-87 (`@noble/post-quantum/ml-dsa.js`, zero Ed25519/ECC/RSA).
//
// Wraps `MeshWire` as a `StationWire`: workspaces without a Hub URL pass straight through with zero overhead; bulk
// transfers, screens, terminals, previews, workspace-lock routes, and stations not connected to the Hub fall back
// transparently to `MeshWire`.
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Deferred, Effect, Fiber, Queue, Scope } from "effect";
import { CoreError, asCoreError } from "../error.ts";
import type { DuplexSocket, Host, Pull } from "../host.ts";
import { t } from "../i18n.ts";
import { laterSleep, type Runner } from "../runtime.ts";
import { utf8 } from "../util.ts";
import type { StationAddr } from "./addr.ts";
import { BULK, BULK_LANE, NO_HEDGE } from "./requests.ts";
import type { LinkNet, PeerDiag, RequestHead, ScreenAsk, StationWire, TerminalAsk, WireReply, WireSocket } from "./wire.ts";

// deno-lint-ignore no-explicit-any
type J = any;

export const HUB_PROTOCOL = 1;
/// Maximum raw request body bytes carried in a `client.req` frame (base64 + JSON envelope stays under 256 KiB).
export const HUB_CLIENT_REQ_MAX_BYTES = 180 * 1024;
/// Single WebSocket keepalive interval shared across all stations on one Hub.
export const HUB_PING_MS = 25_000;
/// Local SSE keepalive comment cadence for virtual per-station streams (zero network bytes).
export const HUB_LOCAL_SSE_KEEPALIVE_MS = 20_000;
const LOCAL_KEEPALIVE_CHUNK = utf8(": keepalive\n\n");
/// Default RPC deadline over the Hub.
export const HUB_REQ_TIMEOUT_MS = 30_000;
/// Storage key for the client's 32-byte ML-DSA-87 identity seed.
const HUB_PQ_SEED_KEY = "hub-mldsa87-seed";

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHA.length; i++) B64_REV[B64_ALPHA.charCodeAt(i)] = i;
B64_REV[45] = 62; // '-'
B64_REV[95] = 63; // '_'

/// Hermes-safe standard base64 encoder (no Node `Buffer` or `btoa` dependency).
export function toBase64(bytes: Uint8Array, urlSafe = false): string {
  const len = bytes.length;
  let out = "";
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < len ? bytes[i + 1]! : 0;
    const c = i + 2 < len ? bytes[i + 2]! : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64_ALPHA[(n >> 18) & 63]! + B64_ALPHA[(n >> 12) & 63]!;
    out += i + 1 < len ? B64_ALPHA[(n >> 6) & 63]! : (urlSafe ? "" : "=");
    out += i + 2 < len ? B64_ALPHA[n & 63]! : (urlSafe ? "" : "=");
  }
  return urlSafe ? out.replace(/\+/g, "-").replace(/\//g, "_") : out;
}

/// Hermes-safe base64 / base64url decoder.
export function fromBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let j = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = i + 1 < clean.length ? clean.charCodeAt(i + 1) : 65;
    const c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : 65;
    const c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : 65;
    const v0 = c0 < 128 ? B64_REV[c0]! : -1;
    const v1 = c1 < 128 ? B64_REV[c1]! : -1;
    const v2 = c2 < 128 ? B64_REV[c2]! : -1;
    const v3 = c3 < 128 ? B64_REV[c3]! : -1;
    if (v0 < 0 || v1 < 0) break;
    const n = (v0 << 18) | (v1 << 12) | ((v2 < 0 ? 0 : v2) << 6) | (v3 < 0 ? 0 : v3);
    out[j++] = (n >> 16) & 0xff;
    if (i + 2 < clean.length && v2 >= 0) out[j++] = (n >> 8) & 0xff;
    if (i + 3 < clean.length && v3 >= 0) out[j++] = n & 0xff;
  }
  return out.subarray(0, j);
}

function toHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += bytes[i]!.toString(16).padStart(2, "0");
  return s;
}

/// Pure post-quantum ML-DSA-87 client identity (FIPS 204 / CNSA 2.0).
export type ClientHubPqKey = {
  /// Base64url-encoded raw 2592-byte ML-DSA-87 public key.
  readonly publicKey: string;
  /// Lowercase hex SHA-256 of the raw 2592-byte public key.
  readonly pkSha256: string;
  /// Signs a UTF-8 message with ML-DSA-87, returning the base64url-encoded 4627-byte signature.
  sign(message: string): string;
};

export function makeClientHubPqKey(seed: Uint8Array): ClientHubPqKey {
  const { publicKey, secretKey } = ml_dsa87.keygen(seed);
  const pubB64 = toBase64(publicKey, true);
  const pkSha256 = toHex(sha256(publicKey));
  return {
    publicKey: pubB64,
    pkSha256,
    sign: (message: string) => toBase64(ml_dsa87.sign(utf8(message), secretKey), true),
  };
}

/// Canonical string signed by a client's ML-DSA-87 key over the Hub's challenge nonce (`epoch = 0`).
export function hubClientHelloSignMessage(nonce: string, clientId: string, workspaces: readonly string[]): string {
  const uniq = [...new Set(workspaces)];
  uniq.sort();
  return `monoid-hub:v1:${nonce}:${clientId}:0:${uniq.join(",")}`;
}

export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") url.protocol = "wss:";
  if (url.protocol === "http:") url.protocol = "ws:";
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback))) return null;
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/hub/ws";
  return url.href;
}

/// Whether a station request must stay on direct iroh rather than going through the Hub.
export function isClientHubIrohOnly(head: RequestHead, bodyLength: number): boolean {
  if (bodyLength > HUB_CLIENT_REQ_MAX_BYTES) return true;
  if (head.headers.some(([k]) => { const low = k.toLowerCase(); return low === BULK || low === BULK_LANE; })) return true;
  const raw = head.path.startsWith("/admin/api/") ? head.path.slice("/admin/api".length) : head.path;
  const route = raw.indexOf("?") < 0 ? raw : raw.slice(0, raw.indexOf("?"));
  if (route === "/lock" || route.startsWith("/lock/")) return true;
  if (route === "/drive/read" || route === "/drive/upload") return true;
  if (route.startsWith("/preview/")) return true;
  return false;
}

function isEventsRequest(head: RequestHead): boolean {
  if (head.method.toUpperCase() !== "GET") return false;
  const raw = head.path.startsWith("/admin/api/") ? head.path.slice("/admin/api".length) : head.path;
  const route = raw.indexOf("?") < 0 ? raw : raw.slice(0, raw.indexOf("?"));
  return route === "/events";
}

type EventsFocus = { open: string[]; host: boolean; job: string[] };

function parseEventsFocus(path: string): EventsFocus {
  const at = path.indexOf("?");
  if (at < 0) return { open: [], host: false, job: [] };
  const open: string[] = [];
  const job: string[] = [];
  let host = false;
  for (const part of path.slice(at + 1).split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const k = decodeURIComponent(eq < 0 ? part : part.slice(0, eq));
    const v = eq < 0 ? "" : decodeURIComponent(part.slice(eq + 1));
    if (k === "open" && v !== "" && !open.includes(v)) open.push(v);
    else if (k === "job" && v !== "" && !job.includes(v)) job.push(v);
    else if (k === "host" && v === "1") host = true;
  }
  open.sort();
  job.sort();
  return { open, host, job };
}

export type WorkspaceHubConfig = {
  url: string;
  token?: string;
  account?: string;
  readOnly?: boolean;
  /// When true (default), falls back to direct iroh `MeshWire` if Hub is down, station is offline, or payload is too large.
  fallback?: boolean;
};

export type HubStationWireEnv = {
  host: Host;
  runner: Runner;
  /// Returns the Hub config for `workspace`, or null if this workspace does not use a Hub.
  hubFor: (workspace: string) => WorkspaceHubConfig | null;
  /// All workspaces sharing `url` (sent in `hello.workspaces` so 1 Hub WS serves all of them).
  workspacesForUrl?: (url: string) => string[];
  /// Optional member credential for `workspace` (passed in `client.req.credential` when already cached).
  credential?: (workspace: string) => string | undefined;
  /// Fetches (or reads from cache) a Cloud-signed member credential JWT for `workspace` bound to `device` (`pkSha256`).
  fetchCredential?: (workspace: string, device: string, fresh: boolean) => Effect.Effect<string | undefined, CoreError>;
  /// Returns true when `workspace` has a workspace lock active (safe mode stays on direct iroh).
  lockActive?: (workspace: string) => boolean;
  /// Fetches a Cloud-signed ML-DSA-87 `monoid-hub+jwt` bound to `pkSha256` when `hubFor` has no static token.
  fetchHubToken?: (workspace: string, pkSha256: string) => Effect.Effect<{ token: string; expiresAt: number } | null, CoreError>;
  /// Optional pre-generated ML-DSA-87 key (tests).
  pqKey?: ClientHubPqKey;
};

type VirtualSub = {
  id: number;
  workspace: string;
  station: string;
  focus: EventsFocus;
  queue: Queue.Queue<Uint8Array | null>;
};

type PendingRes =
  | { ok: true; status: number; headers: [string, string][]; body: Uint8Array }
  | { ok: false; code: string; error: string };

/// One shared bidirectional WebSocket connection to a Monoid Hub URL (`role: "client"`).
class SharedHubLink {
  readonly url: string;
  readonly host: string;
  readonly #host: Host;
  readonly #runner: Runner;
  readonly #pqKey: ClientHubPqKey;
  readonly #clientId: string;
  #workspaces: string[];
  #token: string | undefined;
  #account: string;
  #readOnly: boolean;

  #socket: DuplexSocket | null = null;
  #welcomed = false;
  #connecting: Deferred.Deferred<void, CoreError> | null = null;
  #fiber: Fiber.Fiber<void, never> | null = null;
  #ids = 0;
  #heardAt = 0;
  #helloSentAt: number | null = null;
  #rttMs: number | null = null;
  #rxBytes = 0;
  #txBytes = 0;
  readonly #pingSent = new Map<string, number>();
  readonly #pending = new Map<string, Deferred.Deferred<PendingRes, never>>();
  readonly #stationsReq = new Map<string, Deferred.Deferred<Set<string>, never>>();
  /// Online stations per workspace (`workspace -> Set<stationId>`).
  readonly #online = new Map<string, Set<string>>();
  readonly #subs = new Map<number, VirtualSub>();
  /// O(1) lookup index (`workspace\0station -> Set<VirtualSub>`) so 100-station event fanout never scans linearly.
  readonly #subsByStation = new Map<string, Set<VirtualSub>>();
  /// Active subscriptions with non-empty focus (`open`, `host`, or `job`) for O(1) focus computation.
  readonly #focusedSubs = new Set<VirtualSub>();
  /// The station given the one Hub focus (`workspace\0station`), kept while a focused stream of it stays open.
  #focusStation: string | null = null;
  #lastFocusKey = "";

  /// Counters for diagnostics and tests.
  readonly counts = { dials: 0, sent: 0, heard: 0, clientEvents: 0, clientLives: 0 };

  constructor(
    url: string,
    host: Host,
    runner: Runner,
    pqKey: ClientHubPqKey,
    workspaces: string[],
    opts: { token?: string; account?: string; readOnly?: boolean },
  ) {
    this.url = url;
    let parsedHost = "";
    try {
      parsedHost = new URL(url).host;
    } catch {}
    this.host = parsedHost;
    this.#host = host;
    this.#runner = runner;
    this.#pqKey = pqKey;
    this.#clientId = `cli-${pqKey.pkSha256.slice(0, 16)}`;
    this.#workspaces = [...new Set(workspaces)].sort();
    this.#token = opts.token;
    this.#account = opts.account ?? this.#clientId;
    this.#readOnly = opts.readOnly === true;
  }

  connected(): boolean {
    return this.#welcomed && this.#socket !== null;
  }

  net(): LinkNet {
    return {
      path: "hub",
      relay: this.host !== "" ? this.host : null,
      rttMs: this.#rttMs,
      measured: null,
      today: null,
      rxBytes: this.#rxBytes,
      txBytes: this.#txBytes,
      packets: null,
    };
  }

  isStationOnline(workspace: string, station: string): boolean {
    return this.#online.get(workspace)?.has(station) === true;
  }

  updateConfig(workspaces: string[], opts: { token?: string; account?: string; readOnly?: boolean }): void {
    const next = [...new Set(workspaces)].sort();
    const changed = next.join(",") !== this.#workspaces.join(",");
    this.#workspaces = next;
    if (opts.token !== undefined) this.#token = opts.token;
    if (opts.account !== undefined) this.#account = opts.account;
    if (opts.readOnly !== undefined) this.#readOnly = opts.readOnly;
    if (changed && this.#fiber !== null) {
      // Reconnect so `hello` announces the updated workspace list.
      this.close();
    }
  }

  close(): void {
    const fiber = this.#fiber;
    this.#fiber = null;
    this.#socket = null;
    this.#welcomed = false;
    this.#lastFocusKey = "";
    if (fiber !== null) {
      this.#runner.fork(Fiber.interrupt(fiber));
    }
    this.#failAll("hub link closed");
  }

  /// Ensures the single shared Hub WS is connected and welcomed, returning once ready (or failing on dial/auth error).
  ensureConnected(): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      if (this.connected()) return Effect.void;
      if (this.#connecting !== null) return Deferred.await(this.#connecting);
      const duplex = this.#host.websocketDuplex;
      if (duplex === undefined) return Effect.fail(new CoreError("unsupported", "host has no bidirectional websocket"));
      const ready = Deferred.makeUnsafe<void, CoreError>();
      this.#connecting = ready;
      this.counts.dials++;
      const self = this;
      this.#fiber = this.#runner.fork(
        Effect.scoped(
          Effect.gen(function* () {
            const sock = yield* Effect.mapError(duplex.call(self.#host, self.url, []), asCoreError);
            self.#socket = sock;
            self.#heardAt = self.#host.monotonicMs();
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                if (self.#socket === sock) {
                  self.#socket = null;
                  self.#welcomed = false;
                  self.#lastFocusKey = "";
                }
                self.#failAll("hub disconnected");
              }),
            );
            // Single shared keepalive fiber for the whole Hub WS (zero per-station pings).
            yield* Effect.forkScoped(
              Effect.forever( // timer: single shared hub websocket keepalive ping
                laterSleep(HUB_PING_MS).pipe( // timer: single shared hub websocket keepalive ping
                  Effect.andThen(
                    Effect.suspend(() => {
                      if (!self.connected()) return Effect.void;
                      if (self.#host.monotonicMs() - self.#heardAt > 2 * HUB_PING_MS) {
                        return Effect.fail(new CoreError("hub_timeout", "hub ping timeout"));
                      }
                      const pid = `p${++self.#ids}`;
                      self.#pingSent.set(pid, self.#host.monotonicMs());
                      return self.#sendFrame({ type: "ping", id: pid });
                    }),
                  ),
                ),
              ),
            );
            // Single shared local SSE keepalive fiber across ALL N virtual station streams (1 timer instead of N).
            yield* Effect.forkScoped(
              Effect.forever( // timer: single shared local virtual SSE keepalive comment (zero network bytes)
                laterSleep(HUB_LOCAL_SSE_KEEPALIVE_MS).pipe( // timer: single shared local virtual SSE keepalive comment (zero network bytes)
                  Effect.andThen(
                    Effect.sync(() => {
                      if (!self.connected()) return;
                      for (const sub of self.#subs.values()) {
                        Queue.offerUnsafe(sub.queue, LOCAL_KEEPALIVE_CHUNK);
                      }
                    }),
                  ),
                ),
              ),
            );
            let helloSent = false;
            for (;;) {
              const text = yield* Effect.mapError(sock.take, asCoreError);
              if (text === null) break;
              if (typeof text !== "string") continue;
              self.counts.heard++;
              self.#rxBytes += utf8(text).length;
              self.#heardAt = self.#host.monotonicMs();
              let frame: J;
              try {
                frame = JSON.parse(text);
              } catch {
                continue;
              }
              if (!frame || typeof frame.type !== "string") continue;
              if (frame.type === "challenge" && typeof frame.nonce === "string" && !helloSent) {
                helloSent = true;
                self.#helloSentAt = self.#host.monotonicMs();
                const subject = self.#helloSubject();
                const msg = hubClientHelloSignMessage(frame.nonce, subject, self.#workspaces);
                yield* self.#sendFrame({
                  type: "hello",
                  protocol: HUB_PROTOCOL,
                  role: "client",
                  station: subject,
                  account: self.#account,
                  readOnly: self.#readOnly,
                  workspaces: self.#workspaces,
                  epoch: 0,
                  publicKey: self.#pqKey.publicKey,
                  signature: self.#pqKey.sign(msg),
                  ...(self.#token ? { token: self.#token } : {}),
                });
                continue;
              }
              if (frame.type === "welcome") {
                self.#welcomed = true;
                if (self.#helloSentAt !== null) {
                  self.#rttMs = Math.max(1, Math.round(self.#host.monotonicMs() - self.#helloSentAt));
                }
                // Fetch initial online station roster for each workspace before marking ready.
                const queries = self.#workspaces.map((ws) => {
                  const id = `s${++self.#ids}`;
                  const d = Deferred.makeUnsafe<Set<string>, never>();
                  self.#stationsReq.set(id, d);
                  return { ws, id, d };
                });
                for (const q of queries) {
                  yield* self.#sendFrame({ type: "client.stations", id: q.id, workspace: q.ws });
                }
                // Resolve `ready` once all `client.stations.ok` replies arrive (handled inline below).
                if (queries.length === 0) {
                  self.#connecting = null;
                  Deferred.doneUnsafe(ready, Effect.void);
                } else {
                  yield* Effect.forkScoped(
                    Effect.gen(function* () {
                      for (const q of queries) {
                        const set = yield* Deferred.await(q.d);
                        self.#online.set(q.ws, set);
                      }
                      if (self.#connecting === ready) self.#connecting = null;
                      Deferred.doneUnsafe(ready, Effect.void);
                    }),
                  );
                }
                continue;
              }
              self.#dispatch(frame);
            }
            if (self.#connecting === ready) {
              self.#connecting = null;
              Deferred.doneUnsafe(ready, Effect.fail(new CoreError("hub_down", "hub websocket closed before welcome")));
            }
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (self.#connecting === ready) {
                self.#connecting = null;
                const err = new CoreError("hub_down", `hub connect failed: ${String(cause)}`);
                Deferred.doneUnsafe(ready, Effect.fail(err));
              }
              self.#failAll("hub failed");
            }),
          ),
        ),
      );
      return Deferred.await(ready);
    });
  }

  /// Sends one multiplexed `client.req` and awaits `client.res` or `client.res.err`.
  request(
    workspace: string,
    to: string,
    head: RequestHead,
    body: Uint8Array,
    credential?: string,
  ): Effect.Effect<PendingRes, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.ensureConnected();
      const id = `r${++self.#ids}`;
      const d = Deferred.makeUnsafe<PendingRes, never>();
      self.#pending.set(id, d);
      const cleanHeaders = head.headers.filter(([k]) => k.toLowerCase() !== NO_HEDGE);
      const sent = yield* Effect.result(
        self.#sendFrame({
          type: "client.req",
          id,
          workspace,
          to,
          method: head.method.toUpperCase(),
          path: head.path,
          ...(cleanHeaders.length > 0 ? { headers: cleanHeaders } : {}),
          ...(body.length > 0 ? { bodyB64: toBase64(body) } : {}),
          ...(credential ? { credential } : {}),
          timeoutMs: HUB_REQ_TIMEOUT_MS,
        }),
      );
      if (sent._tag === "Failure") {
        self.#pending.delete(id);
        return yield* Effect.fail(sent.failure);
      }
      return yield* Deferred.await(d).pipe(
        Effect.onInterrupt(() => Effect.sync(() => { self.#pending.delete(id); })),
      );
    });
  }

  /// Opens a virtual SSE stream for `(workspace, station)` multiplexed on this 1 shared Hub WS.
  openEvents(workspace: string, station: string, path: string): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    return Effect.gen(function* () {
      yield* self.ensureConnected();
      if (!self.isStationOnline(workspace, station)) {
        return yield* Effect.fail(new CoreError("no_link", `station ${station} not online on hub`));
      }
      const queue = yield* Queue.unbounded<Uint8Array | null>();
      const focus = parseEventsFocus(path);
      const sub: VirtualSub = { id: ++self.#ids, workspace, station, focus, queue };
      const stKey = `${workspace}\0${station}`;
      const hasFocus = focus.open.length > 0 || focus.host || focus.job.length > 0;
      self.#subs.set(sub.id, sub);
      let bucket = self.#subsByStation.get(stKey);
      if (bucket === undefined) self.#subsByStation.set(stKey, (bucket = new Set()));
      bucket.add(sub);
      if (hasFocus) {
        // A station without a focused stream is what the viewer turned to; another stream of one that has one (its
        // stream reopened, a second view of it) moves no focus.
        if (![...self.#focusedSubs].some((s) => s.workspace === workspace && s.station === station)) self.#focusStation = stKey;
        self.#focusedSubs.add(sub);
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          self.#subs.delete(sub.id);
          const b = self.#subsByStation.get(stKey);
          if (b !== undefined) {
            b.delete(sub);
            if (b.size === 0) self.#subsByStation.delete(stKey);
          }
          if (hasFocus) self.#focusedSubs.delete(sub);
          Queue.offerUnsafe(queue, null);
          self.#syncFocus();
        }),
      );
      // Initial SSE framing matching station/src/api/events.ts so `link.ts` enters online state immediately.
      Queue.offerUnsafe(queue, utf8("retry: 3000\n\n"));
      Queue.offerUnsafe(queue, utf8('event: made\ndata: {"rows":true,"marks":true,"shared":true}\n\n'));
      self.#syncFocus();
      const pull: Pull<Uint8Array> = {
        take: Queue.take(queue),
      };
      return {
        status: 200,
        headers: [
          ["content-type", "text/event-stream"],
          ["cache-control", "no-store"],
          ["stillfail-follows", "1"],
          ["stillfail-spared", "1"],
          ["stillfail-live-rates", "1"],
          // No `stillfail-idempotent` (a stream is no write) and no build (the Hub does not know it): with the one and
          // not the other, Requests.stream's version check (oldest.ts) takes the reply for a station from before build
          // numbers and fails the stream as station_too_old. Answers the station gives itself say both.
        ],
        body: pull,
        via: "hub",
        relay: null,
      };
    });
  }

  #helloSubject(): string {
    if (this.#token !== undefined) {
      const parts = this.#token.split(".");
      if (parts.length === 3) {
        try {
          const payload = JSON.parse(new TextDecoder().decode(fromBase64(parts[1]!)));
          if (payload && typeof payload.sub === "string" && payload.sub !== "") return payload.sub;
        } catch {}
      }
    }
    return this.#clientId;
  }

  #sendFrame(frame: Record<string, unknown>): Effect.Effect<void, CoreError> {
    const sock = this.#socket;
    if (sock === null) return Effect.fail(new CoreError("hub_down", "hub websocket not open"));
    this.counts.sent++;
    const encoded = JSON.stringify(frame);
    this.#txBytes += utf8(encoded).length;
    return Effect.mapError(sock.send(encoded), asCoreError);
  }

  #syncFocus(): void {
    if (!this.connected()) return;
    // The Hub takes one focused station per client: the one turned to last, kept while a focused stream of it is open,
    // else the station of the newest focused stream. Giving it to whichever stream opened last moved it between
    // stations several times a second, as every station card asks for host samples and streams reopen.
    const keyOf = (sub: VirtualSub) => `${sub.workspace}\0${sub.station}`;
    let last: VirtualSub | null = null;
    let kept = false;
    for (const sub of this.#focusedSubs) {
      last = sub;
      if (keyOf(sub) === this.#focusStation) kept = true;
    }
    if (!kept) this.#focusStation = last === null ? null : keyOf(last);
    let chosen: { workspace: string; station: string; open: Set<string>; host: boolean; job: Set<string> } | null = null;
    for (const sub of this.#focusedSubs) {
      if (keyOf(sub) !== this.#focusStation) continue;
      if (chosen === null) chosen = { workspace: sub.workspace, station: sub.station, open: new Set(), host: false, job: new Set() };
      for (const k of sub.focus.open) chosen.open.add(k);
      for (const j of sub.focus.job) chosen.job.add(j);
      if (sub.focus.host) chosen.host = true;
    }
    const ws = chosen?.workspace ?? (this.#workspaces[0] ?? "");
    if (ws === "") return;
    const st = chosen?.station ?? "";
    const open = chosen ? [...chosen.open].sort() : [];
    const host = chosen?.host ?? false;
    const logs = chosen ? [...chosen.job].sort().map((j) => ({ job: j, lines: 200 })) : [];
    const key = `${ws}|${st}|${host ? "1" : "0"}|${open.join(",")}|${logs.map((l) => l.job).join(",")}`;
    if (key === this.#lastFocusKey) return;
    this.#lastFocusKey = key;
    this.#runner.fork(
      Effect.ignore(this.#sendFrame({ type: "client.focus", workspace: ws, station: st, open, host, logs })),
    );
  }

  #dispatch(frame: J): void {
    switch (frame.type) {
      case "ping":
        if (typeof frame.id === "string") {
          this.#runner.fork(Effect.ignore(this.#sendFrame({ type: "pong", id: frame.id })));
        }
        return;
      case "pong": {
        if (typeof frame.id === "string") {
          const sentAt = this.#pingSent.get(frame.id);
          if (sentAt !== undefined) {
            this.#pingSent.delete(frame.id);
            this.#rttMs = Math.max(1, Math.round(this.#host.monotonicMs() - sentAt));
          }
        }
        return;
      }
      case "client.stations.ok": {
        const d = this.#stationsReq.get(frame.id);
        const set = new Set<string>();
        if (Array.isArray(frame.stations)) {
          for (const st of frame.stations) {
            if (st && typeof st.station === "string" && st.status === "online") set.add(st.station);
          }
        }
        if (typeof frame.workspace === "string") this.#online.set(frame.workspace, set);
        if (d !== undefined) {
          this.#stationsReq.delete(frame.id);
          Deferred.doneUnsafe(d, Effect.succeed(set));
        }
        return;
      }
      case "client.life": {
        const ws = String(frame.workspace ?? "");
        const st = String(frame.station ?? "");
        const status = String(frame.status ?? "");
        if (ws === "" || st === "") return;
        let set = this.#online.get(ws);
        if (set === undefined) this.#online.set(ws, (set = new Set()));
        if (status === "online") {
          set.add(st);
        } else {
          set.delete(st);
          // End any virtual SSE streams for this station so `link.ts` marks it offline/reconnecting.
          const bucket = this.#subsByStation.get(`${ws}\0${st}`);
          if (bucket !== undefined) {
            for (const sub of bucket) Queue.offerUnsafe(sub.queue, null);
          }
        }
        return;
      }
      case "client.res": {
        const d = this.#pending.get(frame.id);
        if (d === undefined) return;
        this.#pending.delete(frame.id);
        const headers: [string, string][] = Array.isArray(frame.headers)
          ? frame.headers.filter((h: unknown): h is [string, string] => Array.isArray(h) && typeof h[0] === "string" && typeof h[1] === "string")
          : [];
        const rawB64 = typeof frame.bodyB64 === "string" ? frame.bodyB64 : (typeof frame.body === "string" ? frame.body : "");
        const body = rawB64 !== "" ? fromBase64(rawB64) : new Uint8Array(0);
        Deferred.doneUnsafe(d, Effect.succeed({ ok: true, status: Number(frame.status ?? 200), headers, body }));
        return;
      }
      case "client.res.err": {
        const d = this.#pending.get(frame.id);
        if (d === undefined) return;
        this.#pending.delete(frame.id);
        Deferred.doneUnsafe(d, Effect.succeed({ ok: false, code: String(frame.code ?? "error"), error: String(frame.error ?? frame.code ?? "error") }));
        return;
      }
      case "client.event": {
        this.counts.clientEvents++;
        const ws = String(frame.workspace ?? "");
        const st = String(frame.station ?? "");
        const ev = String(frame.event ?? "");
        if (ws === "" || st === "" || ev === "") return;
        const bucket = this.#subsByStation.get(`${ws}\0${st}`);
        if (bucket === undefined) return;
        const evId = typeof frame.eventId === "string" && frame.eventId !== "" ? frame.eventId : (typeof frame.id === "string" && frame.id !== "" ? frame.id : "");
        const idLine = evId !== "" ? `id: ${evId}\n` : "";
        const chunk = utf8(`${idLine}event: ${ev}\ndata: ${JSON.stringify(frame.data)}\n\n`);
        for (const sub of bucket) Queue.offerUnsafe(sub.queue, chunk);
        return;
      }
      case "client.live": {
        this.counts.clientLives++;
        const ws = String(frame.workspace ?? "");
        const st = String(frame.station ?? "");
        const ev = String(frame.event ?? "");
        const ch = String(frame.channel ?? "");
        if (ws === "" || st === "" || ev === "") return;
        const bucket = this.#subsByStation.get(`${ws}\0${st}`);
        if (bucket === undefined) return;
        const chunk = utf8(`event: ${ev}\ndata: ${JSON.stringify(frame.data)}\n\n`);
        for (const sub of bucket) {
          const wants =
            (ch === "host" && sub.focus.host) ||
            (ch.startsWith("open:") && sub.focus.open.includes(ch.slice(5))) ||
            (ch.startsWith("job:") && sub.focus.job.includes(ch.slice(4)));
          if (wants) Queue.offerUnsafe(sub.queue, chunk);
        }
        return;
      }
      case "error": {
        if (!this.#welcomed && this.#connecting !== null) {
          const ready = this.#connecting;
          this.#connecting = null;
          Deferred.doneUnsafe(ready, Effect.fail(new CoreError(String(frame.code ?? "hub_error"), String(frame.error ?? frame.code ?? "hub error"))));
          return;
        }
        if (typeof frame.id === "string") {
          const d = this.#pending.get(frame.id);
          if (d !== undefined) {
            this.#pending.delete(frame.id);
            Deferred.doneUnsafe(d, Effect.succeed({ ok: false, code: String(frame.code ?? "error"), error: String(frame.error ?? frame.code ?? "error") }));
          }
          const sd = this.#stationsReq.get(frame.id);
          if (sd !== undefined) {
            this.#stationsReq.delete(frame.id);
            Deferred.doneUnsafe(sd, Effect.succeed(new Set<string>()));
          }
        }
        return;
      }
    }
  }

  #failAll(reason: string): void {
    for (const [id, d] of this.#pending) {
      this.#pending.delete(id);
      Deferred.doneUnsafe(d, Effect.succeed({ ok: false, code: "hub_down", error: reason }));
    }
    for (const [id, d] of this.#stationsReq) {
      this.#stationsReq.delete(id);
      Deferred.doneUnsafe(d, Effect.succeed(new Set<string>()));
    }
    for (const sub of this.#subs.values()) {
      Queue.offerUnsafe(sub.queue, null);
    }
    this.#subs.clear();
    this.#subsByStation.clear();
    this.#focusedSubs.clear();
    this.#focusStation = null;
  }
}

/// A `StationWire` that routes Hub-configured workspaces through ONE shared ML-DSA-87 WebSocket per Hub URL,
/// falling back transparently to `inner` (`MeshWire`) for bulk/media/lock traffic or stations outside the Hub.
export class HubStationWire implements StationWire {
  readonly #inner: StationWire;
  readonly #env: HubStationWireEnv;
  readonly #links = new Map<string, SharedHubLink>();
  readonly #tokens = new Map<string, { token: string; expiresAt: number }>();
  #pqKey: ClientHubPqKey | null;
  #pqLoading: Deferred.Deferred<ClientHubPqKey, CoreError> | null = null;

  constructor(inner: StationWire, env: HubStationWireEnv) {
    this.#inner = inner;
    this.#env = env;
    this.#pqKey = env.pqKey ?? null;
  }

  /// Diagnostics (tests): number of active Hub links and frame counts for a Hub URL.
  linkStats(url?: string): { links: number; dials: number; sent: number; heard: number; clientEvents: number; clientLives: number } {
    const targets = url !== undefined ? (this.#links.has(url) ? [this.#links.get(url)!] : []) : [...this.#links.values()];
    return targets.reduce(
      (acc, l) => ({
        links: acc.links + 1,
        dials: acc.dials + l.counts.dials,
        sent: acc.sent + l.counts.sent,
        heard: acc.heard + l.counts.heard,
        clientEvents: acc.clientEvents + l.counts.clientEvents,
        clientLives: acc.clientLives + l.counts.clientLives,
      }),
      { links: 0, dials: 0, sent: 0, heard: 0, clientEvents: 0, clientLives: 0 },
    );
  }

  closeAll(): void {
    for (const link of this.#links.values()) link.close();
    this.#links.clear();
  }

  #getPqKey(): Effect.Effect<ClientHubPqKey, CoreError> {
    const self = this;
    return Effect.suspend(() => {
      if (self.#pqKey !== null) return Effect.succeed(self.#pqKey);
      if (self.#pqLoading !== null) return Deferred.await(self.#pqLoading);
      const d = Deferred.makeUnsafe<ClientHubPqKey, CoreError>();
      self.#pqLoading = d;
      self.#env.runner.fork(
        Effect.gen(function* () {
          let seed = yield* Effect.catch(self.#env.host.storageGet(HUB_PQ_SEED_KEY), () => Effect.succeed(null));
          if (seed === null || seed.length !== 32) {
            seed = new Uint8Array(32);
            self.#env.host.randomBytes(seed);
            yield* Effect.ignore(self.#env.host.storageSet(HUB_PQ_SEED_KEY, seed));
          }
          const key = makeClientHubPqKey(seed);
          self.#pqKey = key;
          self.#pqLoading = null;
          Deferred.doneUnsafe(d, Effect.succeed(key));
        }),
      );
      return Deferred.await(d);
    });
  }

  #linkFor(workspace: string, cfg: WorkspaceHubConfig): Effect.Effect<SharedHubLink, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const normalized = normalizeHubUrl(cfg.url);
      if (normalized === null) return yield* Effect.fail(new CoreError("bad_hub_url", `invalid hub url: ${cfg.url}`));
      const workspaces = self.#env.workspacesForUrl?.(normalized) ?? [workspace];
      if (!workspaces.includes(workspace)) workspaces.push(workspace);
      const pqKey = yield* self.#getPqKey();
      let token = cfg.token;
      if (token === undefined && self.#env.fetchHubToken !== undefined) {
        const cached = self.#tokens.get(normalized);
        const nowSec = Math.floor(self.#env.host.nowMs() / 1000);
        if (cached !== undefined && cached.expiresAt - nowSec > 300) {
          token = cached.token;
        } else {
          const fetched = yield* Effect.catch(self.#env.fetchHubToken(workspace, pqKey.pkSha256), () => Effect.succeed(null));
          if (fetched !== null) {
            self.#tokens.set(normalized, fetched);
            token = fetched.token;
          }
        }
      }
      let link = self.#links.get(normalized);
      if (link === undefined) {
        link = new SharedHubLink(normalized, self.#env.host, self.#env.runner, pqKey, workspaces, {
          ...(token !== undefined ? { token } : {}),
          ...(cfg.account !== undefined ? { account: cfg.account } : {}),
          ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
        });
        self.#links.set(normalized, link);
      } else {
        link.updateConfig(workspaces, {
          ...(token !== undefined ? { token } : {}),
          ...(cfg.account !== undefined ? { account: cfg.account } : {}),
          ...(cfg.readOnly !== undefined ? { readOnly: cfg.readOnly } : {}),
        });
      }
      return link;
    });
  }

  request(
    station: StationAddr,
    head: RequestHead,
    body: Uint8Array,
    wrote?: (sent: number) => void,
    guard?: () => boolean,
  ): Effect.Effect<WireReply, CoreError, Scope.Scope> {
    const self = this;
    const cfg = this.#env.hubFor(station.workspace);
    if (
      cfg === null ||
      this.#env.host.websocketDuplex === undefined ||
      this.#env.lockActive?.(station.workspace) === true ||
      isClientHubIrohOnly(head, body.length)
    ) {
      return this.#inner.request(station, head, body, wrote, guard);
    }
    const fallback = cfg.fallback !== false;
    return Effect.gen(function* () {
      if (guard && !guard()) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      const linkRes = yield* Effect.result(self.#linkFor(station.workspace, cfg));
      if (linkRes._tag === "Failure") {
        if (fallback) return yield* self.#inner.request(station, head, body, wrote, guard);
        return yield* Effect.fail(linkRes.failure);
      }
      const link = linkRes.success;
      if (isEventsRequest(head)) {
        const ev = yield* Effect.result(link.openEvents(station.workspace, station.station, head.path));
        if (ev._tag === "Success") return ev.success;
        if (fallback) return yield* self.#inner.request(station, head, body, wrote, guard);
        return yield* Effect.fail(ev.failure);
      }
      const pqKey = yield* self.#getPqKey();
      let cred = self.#env.credential?.(station.workspace);
      if (cred === undefined && self.#env.fetchCredential !== undefined) {
        cred = yield* Effect.catch(self.#env.fetchCredential(station.workspace, pqKey.pkSha256, false), () => Effect.succeed(undefined));
      }
      let ans = yield* Effect.result(link.request(station.workspace, station.station, head, body, cred));
      if (
        ans._tag === "Success" &&
        !ans.success.ok &&
        ans.success.code === "refused" &&
        self.#env.fetchCredential !== undefined &&
        ans.success.error.includes("credential")
      ) {
        const freshCred = yield* Effect.catch(self.#env.fetchCredential(station.workspace, pqKey.pkSha256, true), () => Effect.succeed(undefined));
        if (freshCred !== undefined && freshCred !== cred) {
          ans = yield* Effect.result(link.request(station.workspace, station.station, head, body, freshCred));
        }
      }
      if (ans._tag === "Failure") {
        if (fallback) return yield* self.#inner.request(station, head, body, wrote, guard);
        return yield* Effect.fail(ans.failure);
      }
      const res = ans.success;
      if (!res.ok) {
        if (fallback && (res.code === "no_link" || res.code === "too_large" || res.code === "hub_down" || res.code === "sleeping")) {
          return yield* self.#inner.request(station, head, body, wrote, guard);
        }
        return yield* Effect.fail(new CoreError(res.code, res.error));
      }
      wrote?.(body.length);
      let done = false;
      const pull: Pull<Uint8Array> = {
        take: Effect.sync(() => {
          if (done) return null;
          done = true;
          return res.body;
        }),
      };
      return { status: res.status, headers: res.headers, body: pull, via: "hub", relay: null };
    });
  }

  reset(station: StationAddr): void {
    this.#inner.reset?.(station);
  }
  races(): boolean {
    return this.#inner.races?.() ?? false;
  }
  replaced(station: StationAddr): Effect.Effect<void> {
    return this.#inner.replaced ? this.#inner.replaced(station) : Effect.never;
  }
  standing(station: StationAddr): boolean {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) return true;
    }
    return this.#inner.standing?.(station) ?? false;
  }
  healthChange(station: StationAddr, was: boolean): Effect.Effect<boolean> {
    return this.#inner.healthChange ? this.#inner.healthChange(station, was) : Effect.never;
  }
  net(station: StationAddr): LinkNet | null {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) {
        return link.net();
      }
    }
    return this.#inner.net?.(station) ?? null;
  }
  way(station: StationAddr): { path: string | null; relay: string | null } | null {
    const cfg = this.#env.hubFor(station.workspace);
    if (cfg !== null) {
      const norm = normalizeHubUrl(cfg.url);
      const link = norm ? this.#links.get(norm) : undefined;
      if (link?.connected() && link.isStationOnline(station.workspace, station.station)) {
        return { path: "hub", relay: link.host !== "" ? link.host : null };
      }
    }
    return this.#inner.way?.(station) ?? null;
  }
  bulkLanes(station: StationAddr): number {
    return this.#inner.bulkLanes?.(station) ?? 1;
  }
  diag(station: StationAddr): PeerDiag | null {
    return this.#inner.diag?.(station) ?? null;
  }
  measure(station: StationAddr): Effect.Effect<void, CoreError> {
    return this.#inner.measure ? this.#inner.measure(station) : Effect.void;
  }
  socket(station: StationAddr, head: RequestHead): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.socket) return this.#inner.socket(station, head);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  screen(station: StationAddr, head: RequestHead, screen: ScreenAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.screen) return this.#inner.screen(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  terminal(station: StationAddr, head: RequestHead, terminal: TerminalAsk): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.terminal) return this.#inner.terminal(station, head, terminal);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
  farview(station: StationAddr, head: RequestHead, screen: string): Effect.Effect<WireSocket, CoreError, Scope.Scope> {
    if (this.#inner.farview) return this.#inner.farview(station, head, screen);
    return Effect.fail(new CoreError("unsupported", t("station.core.previewNoSocket")));
  }
}
