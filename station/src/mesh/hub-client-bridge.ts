// Bridges user clients connected to a workspace's Monoid Hub (`role: "client"`) onto this station's existing Admin API
// and Events stream (`station/src/api/admin.ts`, `station/src/api/events.ts`):
// - `client.req.in` -> `Admin.handle` (and `/ways`, `/station-marks`), returning `client.res.out` up to
//   `CLIENT_RES_MAX_BYTES` (larger or streaming responses return `too_large` so the client falls back to iroh).
// - One internal `Events.open(...)` stream per unlocked workspace -> `station.event` (workspace-wide updates pushed
//   once to the hub for fan-out to all M clients) and `station.live` (focus-gated `live`/`host`/`job-log` deltas
//   opened only while `client.watch` names them).
//
// Security: when a workspace's safe-mode lock is active (`cloud.locked(ws) !== null`), this bridge fails closed
// (`no_link` on `client.req.in`, no `station.event`/`station.live` published) so clients verify directly over iroh.
import type { Admin } from "../api/admin.ts";
import type { Events } from "../api/events.ts";
import { langOfCore, queryPairs } from "../api/request.ts";
import type { Cloud } from "../cloud/state.ts";
import { type Accepted, STILLFAIL } from "../cloud/provider.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { verifyMember, type Viewer } from "./credential.ts";
import type { ClientReqReply, HubClient } from "./hub-client.ts";
import { CLIENT_RES_MAX_BYTES, MSG_MAX_BYTES, type ClientReqIn, type ClientWatch } from "./hub-protocol.ts";
import { stationMarksRoute, waysRoute } from "./serve.ts";

/// Events that carry viewer-private or stream-control state and must never be fanned out workspace-wide.
const PRIVATE_OR_CONTROL_EVENTS = new Set(["made", "missed", "stars", "progress", "login-screen"]);

/// Paths that must stay on direct iroh (event streams, lock proofs, bulk drive transfers, previews).
export function isClientHubIrohOnlyPath(path: string): boolean {
  const clean = stripAdminPrefix(path);
  const route = clean.indexOf("?") < 0 ? clean : clean.slice(0, clean.indexOf("?"));
  if (route === "/events") return true;
  if (route === "/lock" || route.startsWith("/lock/")) return true;
  if (route === "/drive/read" || route === "/drive/upload") return true;
  if (route.startsWith("/preview/")) return true;
  return false;
}

function stripAdminPrefix(path: string): string {
  if (path.startsWith("/admin/api/")) return path.slice("/admin/api".length);
  if (path === "/admin/api") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

export type WatchSet = { open: string[]; host: boolean; logs: [string, number][] };

const EMPTY_WATCH: WatchSet = { open: [], host: false, logs: [] };

const WATCH_DEBOUNCE_MS = 50;

export type HubClientBridgeDeps = {
  cloud: Cloud;
  admin: Admin;
  events: Events;
  /// Authoritative list of workspaces carried by this hub (defaults to unlocked full memberships).
  workspaces?: () => string[];
  up?: () => boolean;
  accepted?: () => Accepted;
  after?: (ms: number, f: () => void) => () => void;
};

type ActiveStream = {
  ws: string;
  watchKey: string;
  /// The sessions some client watches (`client.watch` open): only their `live` deltas are focus-gated.
  open: ReadonlySet<string>;
  closed: boolean;
  cancel: () => void;
};

/// Connects `HubClient` client-gateway frames (`client.req.in`, `client.watch`, `station.event`, `station.live`)
/// to this station's `Admin` and `Events`.
export class HubClientBridge {
  readonly #hub: HubClient;
  readonly #deps: HubClientBridgeDeps;
  readonly #after: (ms: number, f: () => void) => () => void;
  /// Per-workspace, per-client watch declarations (unioned when opening the 1 internal events stream).
  readonly #clientWatches = new Map<string, Map<string, WatchSet>>();
  readonly #streams = new Map<string, ActiveStream>();
  readonly #lastEventId = new Map<string, string>();
  readonly #reopenTimers = new Map<string, () => void>();
  #offs: (() => void)[] = [];
  #stopped = true;

  constructor(hub: HubClient, deps: HubClientBridgeDeps) {
    this.#hub = hub;
    this.#deps = deps;
    this.#after = deps.after ?? wall.after;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#hub.onClientReq((req) => this.handleClientReq(req));
    this.#hub.onClientWatch((watch) => this.#onWatch(watch));
    this.#offs.push(
      this.#hub.onConnected(() => this.#syncStreams()),
      this.#hub.onDisconnected(() => this.#closeAllStreams()),
      this.#deps.cloud.listen(() => this.#syncStreams()),
    );
    if (this.#hub.connected()) this.#syncStreams();
  }

  stop(): void {
    this.#stopped = true;
    this.#hub.onClientReq(null);
    this.#hub.onClientWatch(null);
    for (const off of this.#offs) off();
    this.#offs = [];
    for (const cancel of this.#reopenTimers.values()) cancel();
    this.#reopenTimers.clear();
    this.#closeAllStreams();
  }

  /// Handles one inbound `client.req.in` frame from the Hub.
  async handleClientReq(req: ClientReqIn): Promise<ClientReqReply> {
    if (this.#deps.up && !this.#deps.up()) {
      return { code: "no_link", error: "station unreachable: not started" };
    }
    const { cloud, admin } = this.#deps;
    const membership = cloud.membership(req.workspace);
    if (membership === null || cloud.rigIn(req.workspace) !== null) {
      return { code: "refused", error: "station is not a full member of this workspace" };
    }
    const wsKey = req.workspace === cloud.home() ? null : req.workspace;
    // Fail closed when workspace safe-mode lock is active: direct iroh carries device lock proofs.
    if (cloud.locked(wsKey) !== null) {
      return { code: "no_link", error: "workspace lock active; use direct iroh link" };
    }
    if (this.#deps.workspaces && !this.#deps.workspaces().includes(req.workspace)) {
      return { code: "refused", error: "workspace is not enabled on this hub" };
    }
    if (isClientHubIrohOnlyPath(req.path)) {
      return { code: "too_large", error: "path requires direct iroh stream" };
    }
    const viewer = this.#resolveViewer(req, membership);
    if ("code" in viewer) return viewer;

    const method = req.method.toUpperCase();
    const clean = stripAdminPrefix(req.path);
    const at = clean.indexOf("?");
    const route = at < 0 ? clean : clean.slice(0, at);
    const search = at < 0 ? "" : clean.slice(at);
    const query = at < 0 ? [] : queryPairs(clean.slice(at + 1));

    const headers: Record<string, string> = {};
    if (Array.isArray(req.headers)) {
      for (const pair of req.headers) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          headers[pair[0].toLowerCase()] = pair[1];
        }
      }
    }

    let body = Buffer.alloc(0);
    if (typeof req.bodyB64 === "string" && req.bodyB64 !== "") {
      body = Buffer.from(req.bodyB64, "base64");
      if (body.length > MSG_MAX_BYTES) {
        return { code: "too_large", error: "request body exceeds hub frame limit" };
      }
    }

    if (route === "/ways") {
      const [status, said] = waysRoute(cloud, method, body, viewer);
      const out = Buffer.from(JSON.stringify(said));
      return { status, headers: [["content-type", "application/json"], ["cache-control", "no-store"]], bodyB64: out.toString("base64") };
    }
    if (route === "/station-marks" || route === "/station-mark") {
      const [status, said] = stationMarksRoute(cloud, method, body, viewer, route === "/station-mark");
      const out = Buffer.from(JSON.stringify(said));
      return { status, headers: [["content-type", "application/json"], ["cache-control", "no-store"]], bodyB64: out.toString("base64") };
    }

    const answer = await admin.handle({
      method,
      path: route,
      query,
      search,
      headers,
      body,
      viewer,
      lang: langOfCore(headers),
    });

    const outBuf = await bufferCapped(answer.body, CLIENT_RES_MAX_BYTES);
    if (outBuf === null) {
      return { code: "too_large", error: `response exceeds ${CLIENT_RES_MAX_BYTES} byte hub cap` };
    }
    const outHeaders: [string, string][] = Object.entries(answer.headers).map(([k, v]) => [k, String(v)]);
    return { status: answer.status, headers: outHeaders, bodyB64: outBuf.toString("base64") };
  }

  #resolveViewer(req: ClientReqIn, membership: { workspace: string; revocations: any[] }): Viewer | { code: "refused"; error: string } {
    const { cloud } = this.#deps;
    const isHome = req.workspace === cloud.home();
    if (typeof req.credential === "string" && req.credential !== "") {
      try {
        const payload = JSON.parse(Buffer.from(req.credential.split(".")[1] ?? "", "base64url").toString("utf8"));
        const device = typeof payload?.device === "string" ? payload.device : "";
        const keys = cloud.state?.grant_keys;
        if (!keys) return { code: "refused", error: "station has no grant keys yet" };
        const admitted = verifyMember(req.credential, keys, req.workspace, device, membership.revocations ?? [], this.#deps.accepted?.() ?? STILLFAIL.credential);
        if (req.account && admitted.viewer.sub !== req.account) {
          return { code: "refused", error: "member credential does not match hub account" };
        }
        const role = req.readOnly === true ? "viewer" : admitted.viewer.role;
        return { ...admitted.viewer, role, home: isHome };
      } catch (e) {
        return { code: "refused", error: `invalid member credential: ${(e as Error).message}` };
      }
    }
    // Fail closed whenever Cloud grant_keys are present: require a signed member credential so station enforces
    // full `verifyMember` (signature, role, real email/name/sub, and `iat <= r.at` sub/sid revocation checks).
    const hasGrantKeys = Array.isArray(cloud.state?.grant_keys?.keys) && cloud.state.grant_keys.keys.length > 0;
    if (hasGrantKeys) {
      return { code: "refused", error: "member credential required" };
    }
    if (!req.account) return { code: "refused", error: "missing authenticated account" };
    if (Array.isArray(membership.revocations) && membership.revocations.some((r) => r?.kind === "sub" && r?.id === req.account)) {
      return { code: "refused", error: "account credential revoked" };
    }
    return {
      sub: req.account,
      email: req.account,
      name: req.account,
      role: req.readOnly === true ? "viewer" : "member",
      workspace: req.workspace,
      device: "hub-client",
      home: isHome,
    };
  }

  #onWatch(watch: ClientWatch): void {
    if (this.#stopped) return;
    const ws = watch.workspace;
    const clientKey = typeof watch.client === "string" && watch.client !== "" ? watch.client : "*";
    const open = [...new Set((watch.open ?? []).filter((s) => typeof s === "string" && s !== ""))].sort().slice(0, 16);
    const host = watch.host === true;
    const logsMap = new Map<string, number>();
    for (const pair of Array.isArray(watch.logs) ? watch.logs : []) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && pair[0] !== "") {
        const lines = Number.isInteger(pair[1]) ? Math.min(1000, Math.max(1, pair[1])) : 200;
        logsMap.set(pair[0], Math.max(logsMap.get(pair[0]) ?? 0, lines));
      }
    }
    const logs = [...logsMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 8);
    let byClient = this.#clientWatches.get(ws);
    if (byClient === undefined) this.#clientWatches.set(ws, (byClient = new Map()));
    if (open.length === 0 && !host && logs.length === 0) {
      byClient.delete(clientKey);
    } else {
      byClient.set(clientKey, { open, host, logs });
    }
    const union = this.#unionWatch(ws);
    const nextKey = watchKeyOf(union);
    const cur = this.#streams.get(ws);
    if (cur !== undefined && cur.watchKey === nextKey) return;
    this.#reopenTimers.get(ws)?.();
    this.#reopenTimers.delete(ws);
    if (!this.#allowedWorkspaces().has(ws)) return;
    // Cold focus open (idle -> focused): reopen immediately (0ms) for snappy chat switching;
    // debounce subsequent rapid switches or teardown while already streaming live.
    const emptyKey = watchKeyOf(EMPTY_WATCH);
    if ((cur === undefined || cur.watchKey === emptyKey) && nextKey !== emptyKey) {
      if (!this.#stopped && this.#hub.connected()) this.#ensureStream(ws);
      return;
    }
    this.#reopenTimers.set(
      ws,
      this.#after(WATCH_DEBOUNCE_MS, () => { // timer: debounce rapid client.watch focus switches before reopening internal events stream
        this.#reopenTimers.delete(ws);
        if (!this.#stopped && this.#hub.connected()) this.#ensureStream(ws);
      }),
    );
  }

  #allowedWorkspaces(): Set<string> {
    const cloud = this.#deps.cloud;
    const wanted = new Set<string>();
    if (this.#deps.workspaces) {
      for (const ws of this.#deps.workspaces()) wanted.add(ws);
    } else if (cloud.state && cloud.peersCurrent) {
      for (const m of cloud.fullMemberships()) {
        const wsKey = m.workspace === cloud.home() ? null : m.workspace;
        if (cloud.locked(wsKey) === null) wanted.add(m.workspace);
      }
    }
    return wanted;
  }

  #unionWatch(ws: string): WatchSet {
    const byClient = this.#clientWatches.get(ws);
    if (byClient === undefined || byClient.size === 0) return EMPTY_WATCH;
    const open = new Set<string>();
    const logsMap = new Map<string, number>();
    let host = false;
    for (const w of byClient.values()) {
      for (const k of w.open) open.add(k);
      if (w.host) host = true;
      for (const [id, lines] of w.logs) logsMap.set(id, Math.max(logsMap.get(id) ?? 0, lines));
    }
    return {
      open: [...open].sort().slice(0, 16),
      host,
      logs: [...logsMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 8),
    };
  }

  #syncStreams(): void {
    if (this.#stopped || !this.#hub.connected()) {
      this.#closeAllStreams();
      return;
    }
    const wanted = this.#allowedWorkspaces();
    for (const [ws, stream] of this.#streams) {
      if (!wanted.has(ws)) {
        stream.cancel();
        this.#streams.delete(ws);
      }
    }
    for (const ws of wanted) this.#ensureStream(ws);
  }

  #ensureStream(ws: string): void {
    if (!this.#allowedWorkspaces().has(ws)) return;
    const watch = this.#unionWatch(ws);
    const key = watchKeyOf(watch);
    const existing = this.#streams.get(ws);
    if (existing !== undefined) {
      if (existing.watchKey === key && !existing.closed) return;
      existing.cancel();
      this.#streams.delete(ws);
    }
    const cloud = this.#deps.cloud;
    const viewer: Viewer = {
      sub: "hub-fanout",
      email: "hub-fanout",
      name: "Hub",
      role: "member",
      workspace: ws,
      device: "hub",
      home: ws === cloud.home(),
    };
    let closed = false;
    let bodyIter: AsyncIterator<Buffer> | null = null;
    const stream: ActiveStream = {
      ws,
      watchKey: key,
      open: new Set(watch.open),
      closed: false,
      cancel: () => {
        if (closed) return;
        closed = true;
        stream.closed = true;
        void bodyIter?.return?.().catch(() => {});
      },
    };
    this.#streams.set(ws, stream);

    const since = this.#lastEventId.get(ws) ?? null;
    void this.#deps.events
      .open(viewer, "en", watch.host, [], watch.logs, since, false, [], true, watch.open, true)
      .then(async (answer) => {
        if (closed || this.#streams.get(ws) !== stream) {
          if (!Buffer.isBuffer(answer.body)) {
            const it = answer.body[Symbol.asyncIterator]();
            await it.return?.().catch(() => {});
          }
          return;
        }
        if (Buffer.isBuffer(answer.body)) return;
        bodyIter = answer.body[Symbol.asyncIterator]();
        let carry = "";
        for (;;) {
          const next = await bodyIter.next();
          if (next.done || closed || this.#streams.get(ws) !== stream) break;
          carry += Buffer.from(next.value).toString("utf8");
          let split = carry.indexOf("\n\n");
          while (split >= 0) {
            const block = carry.slice(0, split);
            carry = carry.slice(split + 2);
            this.#forwardSseBlock(ws, block);
            split = carry.indexOf("\n\n");
          }
        }
      })
      .catch((e) => {
        if (!closed) log.warn("hub", "hub client-event stream ended", { workspace: ws, error: (e as Error).message });
      })
      .finally(() => {
        stream.closed = true;
        if (this.#streams.get(ws) === stream) this.#streams.delete(ws);
      });
  }

  #forwardSseBlock(ws: string, block: string): void {
    if (!this.#hub.connected()) return;
    let event = "";
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const raw of block.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "" || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let val = colon < 0 ? "" : line.slice(colon + 1);
      if (val.startsWith(" ")) val = val.slice(1);
      if (field === "event") event = val;
      else if (field === "id") id = val;
      else if (field === "data") dataLines.push(val);
    }
    if (id !== undefined && id !== "") this.#lastEventId.set(ws, id);
    if (event === "" || PRIVATE_OR_CONTROL_EVENTS.has(event) || dataLines.length === 0) return;
    let data: any;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const channel = liveChannelOf(event, data, this.#streams.get(ws)?.open ?? new Set());
    if (channel !== null) {
      this.#hub.sendStationLive(ws, channel, event, data, id);
    } else {
      const coalesceKey = coalesceKeyOf(event, data);
      this.#hub.sendStationEvent(ws, event, data, id, coalesceKey);
    }
  }

  #closeAllStreams(): void {
    this.#clientWatches.clear();
    for (const stream of this.#streams.values()) stream.cancel();
    this.#streams.clear();
  }
}

/// Optional coalescing key for background Hub coalescing (`session`/`chat` by key/id; `overview`/`overview-patch` as `""`).
function coalesceKeyOf(event: string, data: any): string {
  if (event === "session" && typeof data?.key === "string") return data.key;
  if (event === "chat" && (typeof data?.id === "string" || typeof data?.id === "number")) return String(data.id);
  return "";
}

/// Classifies an SSE event as a focus-gated live channel (`open:<key>`, `host`, `job:<id>`) or null (workspace-wide).
/// A `live` delta is gated only for a session in `watched`. The stream also follows every running session (`running`),
/// as a direct `/events` stream does, and a client names in `open` only shown sessions that are not running: a running
/// session's deltas go to every client, else no client would get them.
export function liveChannelOf(event: string, data: any, watched: ReadonlySet<string>): string | null {
  if (event === "live" && typeof data?.key === "string" && data.key !== "") return watched.has(data.key) ? `open:${data.key}` : null;
  if (event === "host") return "host";
  if (event === "job-log" && typeof data?.id === "string" && data.id !== "") return `job:${data.id}`;
  return null;
}

function watchKeyOf(w: WatchSet): string {
  return `${w.host ? "1" : "0"}|${w.open.join(",")}|${w.logs.map(([id, n]) => `${id}:${n}`).join(",")}`;
}

async function bufferCapped(body: Buffer | AsyncIterable<Buffer>, cap: number): Promise<Buffer | null> {
  if (Buffer.isBuffer(body)) return body.length <= cap ? body : null;
  const parts: Buffer[] = [];
  let total = 0;
  const iter = body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await iter.next();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      total += chunk.length;
      if (total > cap) {
        await iter.return?.().catch(() => {});
        return null;
      }
      parts.push(chunk);
    }
  } catch (e) {
    await iter.return?.().catch(() => {});
    throw e;
  }
  return Buffer.concat(parts, total);
}
