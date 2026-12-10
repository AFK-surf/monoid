// Station-managed third-party MCP servers lifecycle manager:
// starts enabled servers after handover, reconnects with exponential backoff and circuit breaker on unexpected exits,
// persists local and peer-shared tool catalogs to `<data>/mcp-catalog.json` so `tools/list` is pure snapshot reads
// (zero RPCs, zero waits, never blanking tools on transient disconnects), and syncs cross-station catalogs over mesh
// digest events (`mcp.digest` / `mcp.changed` / per-server `mcp.list`).
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Clock } from "effect";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { Content, Tool, ToolReply } from "./mcp.ts";
import { type FetchLike, type McpClient, type McpClientEvents, type UpstreamTool, createMcpClient } from "./managed-mcp-client.ts";
import {
  type ManagedMcpServerConfig,
  type ManagedMcpServerView,
  type ManagedMcpStatus,
  type RemoteMcpServerConfig,
  canonicalJson,
  exportedToolNames,
  managedMcpConfig,
  maskServerView,
  truncateContent,
} from "./managed-mcp-config.ts";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_CONSECUTIVE_FAILURES = 5;
const STABLE_RUN_MS = 60_000;
const SHORT_CRASH_MS = 10_000;
const PEER_LIST_TIMEOUT_MS = 2_000;

export const MCP_CATALOG_FILE = "mcp-catalog.json";

export type ManagedMcpPeer = { id: string; name: string };

export type DynamicMcpSpec = {
  name: string;
  workspace: string | null;
  cfg: RemoteMcpServerConfig;
};

export type ManagedMcpDeps = {
  config: { raw(): unknown };
  /// Station data directory where `<data>/mcp-catalog.json` is persisted (optional in unit tests).
  dataDir?: string;
  clock?: Clock.Clock;
  /// Called whenever server status or tool list changes (e.g., to push `overviewChanged`).
  onStatusChanged?: () => void;
  /// Workspaces this station belongs to (used for background peer sync and `mcp.changed` broadcast).
  workspaces?: () => readonly string[];
  /// Other stations in a workspace (for cross-station shared MCP discovery).
  peers?: (workspace: string) => readonly ManagedMcpPeer[];
  /// Send a mesh peer RPC (`mcp.digest` / `mcp.list` / `mcp.changed` / `mcp.call`) to another station in the workspace.
  ask?: (station: string, request: Record<string, unknown>) => Promise<unknown>;
  /// Injectable client factory for deterministic tests.
  makeClient?: (name: string, cfg: ManagedMcpServerConfig, events: McpClientEvents) => McpClient;
  /// Injectable fetch for remote HTTP/SSE clients.
  fetchImpl?: FetchLike;
};

type ServerEntry = {
  name: string;
  configKey: string;
  cfg: ManagedMcpServerConfig;
  workspace: string | null;
  status: ManagedMcpStatus;
  client: McpClient | null;
  tools: UpstreamTool[];
  error: string | null;
  failures: number;
  connectedAt: number | null;
  cancelRetry: (() => void) | null;
  generation: number;
};

type ExposedEntry = {
  server: string;
  originalName: string;
  workspace: string | null;
  tool: Tool;
};

type CachedServerCatalog = {
  hash: string;
  tools: UpstreamTool[];
};

type PeerCatalogEntry = {
  peerName: string;
  servers: Map<string, CachedServerCatalog>;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseUpstreamTools(raw: unknown): UpstreamTool[] {
  if (!Array.isArray(raw)) return [];
  const out: UpstreamTool[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name) continue;
    const description = typeof item.description === "string" ? item.description : "";
    const schema = isRecord(item.inputSchema)
      ? { type: "object", ...item.inputSchema }
      : { type: "object", properties: {} };
    out.push({ name, description, inputSchema: schema });
  }
  return out;
}

/// Deterministic 16-hex SHA-256 digest of an upstream server's tool catalog.
export function toolsCatalogHash(tools: readonly UpstreamTool[]): string {
  const normalized = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex").slice(0, 16);
}

export class ManagedMcp {
  private readonly deps: ManagedMcpDeps;
  private readonly fibers: Fibers;
  private readonly servers = new Map<string, ServerEntry>();
  private readonly dynamicServers = new Map<string, DynamicMcpSpec>();
  private running = false;
  private closed = false;
  private exposedList: ExposedEntry[] = [];
  /// Last-known local tools per configured server name, persisted to `<data>/mcp-catalog.json`.
  private readonly localSnapshots = new Map<string, UpstreamTool[]>();
  /// Cached peer-shared catalogs strictly partitioned by `workspace -> peerId`.
  private readonly peerCatalog = new Map<string, Map<string, PeerCatalogEntry>>();
  /// Last shared digest broadcast per workspace so unchanged digests are not resent.
  private readonly lastBroadcastDigest = new Map<string, string>();
  /// Single-flight guard for background `syncPeer(ws, peer)`.
  private readonly peerSyncInFlight = new Map<string, Promise<void>>();
  private syncQueue: Promise<void> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();
  private persistDirty = false;
  private persistSeq = 0;

  constructor(deps: ManagedMcpDeps) {
    this.deps = deps;
    this.fibers = new Fibers("managed-mcp", deps.clock);
  }

  /// Loads cached tool catalogs from disk, starts managing enabled servers, and begins background peer sync.
  async start(): Promise<void> {
    if (this.closed) return;
    this.running = true;
    await this.loadCatalog();
    await this.syncConfig();
    this.schedulePeerSyncAll();
  }

  /// Stops all managed servers without permanently closing the manager (e.g. when station leaves workspace).
  async stop(): Promise<void> {
    this.running = false;
    await this.enqueue(async () => {
      const closes: Promise<void>[] = [];
      for (const entry of this.servers.values()) {
        entry.generation++;
        entry.cancelRetry?.();
        entry.cancelRetry = null;
        if (entry.client) {
          const c = entry.client;
          entry.client = null;
          closes.push(c.close().catch(() => {}));
        }
        entry.tools = [];
        entry.status = entry.cfg.enabled === false ? "disabled" : "stopped";
        entry.connectedAt = null;
      }
      await Promise.all(closes);
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Permanent shutdown (called in `AgentsLive` finalizer after `door.close`). Preserves disk snapshot across handovers.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.running = false;
    await this.fibers.close();
    const closes: Promise<void>[] = [];
    for (const entry of this.servers.values()) {
      entry.generation++;
      entry.cancelRetry?.();
      entry.cancelRetry = null;
      if (entry.client) {
        const c = entry.client;
        entry.client = null;
        closes.push(c.close().catch(() => {}));
      }
      entry.tools = [];
      entry.status = "stopped";
    }
    await Promise.all(closes);
    this.servers.clear();
    this.exposedList = [];
    await this.flushPersist();
  }

  /// Reconciles running servers against current `config.json` and active dynamic connect MCPs.
  /// Never restarts active agent sessions; chats discover updated tools on demand via `tools/list` or `station_tool`.
  async syncConfig(): Promise<void> {
    await this.enqueue(async () => {
      await this.reconcile(this.effectiveEntries(this.deps.config.raw()));
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Registers or updates an ephemeral in-memory MCP server owned by an active connect (e.g. Comma `connected.mcp`).
  /// Explicit `config.json` entries always take precedence on name collision; never persisted to `config.json`.
  async setDynamicServer(sourceKey: string, spec: DynamicMcpSpec): Promise<void> {
    if (this.closed) return;
    await this.enqueue(async () => {
      if (this.closed) return;
      this.dynamicServers.set(sourceKey, spec);
      await this.reconcile(this.effectiveEntries(this.deps.config.raw()));
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Removes an ephemeral connect-owned MCP server and tears down its upstream client immediately.
  async clearDynamicServer(sourceKey: string): Promise<void> {
    if (!this.dynamicServers.has(sourceKey)) return;
    await this.enqueue(async () => {
      if (!this.dynamicServers.delete(sourceKey)) return;
      await this.reconcile(this.effectiveEntries(this.deps.config.raw()));
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Manually reconnects one server (or all enabled servers), resetting circuit-breaker state.
  /// Marks targets as `connecting` synchronously so non-blocking callers (e.g. HTTP routes) immediately see it.
  /// Keeps last-known tools across reconnect until the fresh `tools/list` succeeds.
  reload(name?: string): Promise<void> {
    const cfgNow = managedMcpConfig(this.deps.config.raw());
    const initialTargets = name ? (cfgNow[name] ? [name] : []) : Object.keys(cfgNow);
    for (const n of initialTargets) {
      if (cfgNow[n]?.enabled === false) continue;
      const live = this.servers.get(n);
      if (live) {
        live.status = "connecting";
        live.error = null;
      }
    }
    return this.enqueue(async () => {
      const cfg = managedMcpConfig(this.deps.config.raw());
      const targets = name ? (cfg[name] ? [name] : []) : Object.keys(cfg);
      if (targets.length === 0) return;
      const tasks: Promise<void>[] = [];
      for (const n of targets) {
        const serverCfg = cfg[n]!;
        if (serverCfg.enabled === false) continue;
        const existing = this.servers.get(n);
        if (existing) {
          existing.failures = 0;
          existing.error = null;
          tasks.push(this.restartEntry(existing));
        } else if (this.running) {
          const created = this.makeEntry(n, serverCfg, null);
          this.servers.set(n, created);
          tasks.push(this.connectEntry(created));
        }
      }
      await Promise.all(tasks);
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
    });
  }

  /// Called when workspace membership or peer addresses change (e.g. `cloud.listen`).
  /// Triggers background digest sync and prunes peers that left a workspace.
  peersChanged(): void {
    if (this.closed || !this.running) return;
    this.schedulePeerSyncAll();
    this.broadcastChanged(true);
  }

  /// Synchronizes peer-shared MCP catalogs for `workspace` in the background (digest-first, per-server `mcp.list`).
  /// Never clears cached snapshots on RPC timeout or transient peer failure; only explicit removals or workspace
  /// departure drop cached entries.
  async syncWorkspace(workspace: string): Promise<void> {
    if (this.closed || !workspace || !this.deps.peers || !this.deps.ask) return;
    const peers = this.deps.peers(workspace);
    const liveIds = new Set(peers.map((p) => p.id));
    let pruned = false;
    const wsMap = this.peerCatalog.get(workspace);
    if (wsMap) {
      for (const peerId of [...wsMap.keys()]) {
        if (!liveIds.has(peerId)) {
          wsMap.delete(peerId);
          pruned = true;
        }
      }
      if (wsMap.size === 0) this.peerCatalog.delete(workspace);
    }
    if (pruned) this.persistSoon();
    if (peers.length === 0) return;
    await Promise.all(peers.map((peer) => this.syncPeer(workspace, peer)));
  }

  /// Tools currently exposed globally to `McpEndpoint` (station-wide local tools ONLY; workspace-scoped dynamic tools
  /// and peer-shared tools are strictly isolated per workspace via `exposedFor`).
  exposed(): readonly Tool[] {
    return this.exposedList.filter((e) => e.workspace === null).map((e) => e.tool);
  }

  /// Returns local + cached peer-shared tools for `workspace` directly from the in-memory/disk snapshot:
  /// zero mesh RPCs, zero blocking waits. Local servers always take precedence on collision.
  async exposedFor(workspace: string | null | undefined): Promise<readonly Tool[]> {
    const ws = typeof workspace === "string" && workspace !== "" ? workspace : null;
    const local = this.exposedList
      .filter((e) => e.workspace === null || (ws !== null && e.workspace === ws))
      .map((e) => e.tool);
    if (!ws) return local;
    const wsMap = this.peerCatalog.get(ws);
    if (!wsMap || wsMap.size === 0) return local;

    const currentPeers = this.deps.peers ? new Map(this.deps.peers(ws).map((p) => [p.id, p.name])) : null;
    const localServers = new Set<string>();
    for (const [name, entry] of this.servers) {
      if (entry.cfg.enabled !== false && (entry.workspace === null || entry.workspace === ws)) {
        localServers.add(name);
      }
    }

    const activePeers: Array<{ peerId: string; peerName: string; servers: Map<string, CachedServerCatalog> }> = [];
    for (const peerId of [...wsMap.keys()].sort()) {
      if (currentPeers !== null && !currentPeers.has(peerId)) continue;
      const entry = wsMap.get(peerId)!;
      if (entry.servers.size === 0) continue;
      activePeers.push({ peerId, peerName: currentPeers?.get(peerId) ?? entry.peerName, servers: entry.servers });
    }
    if (activePeers.length === 0) return local;

    // Count how many peers advertise each server name so collisions get deterministic peer-prefixed names.
    const serverCounts = new Map<string, number>();
    for (const { servers } of activePeers) {
      for (const [srvName, srv] of servers) {
        if (srv.tools.length > 0) serverCounts.set(srvName, (serverCounts.get(srvName) ?? 0) + 1);
      }
    }

    const remoteTools: Tool[] = [];
    for (const { peerId, peerName, servers } of activePeers) {
      const peerTag = peerId.slice(0, 6);
      for (const srvName of [...servers.keys()].sort()) {
        const srv = servers.get(srvName)!;
        if (srv.tools.length === 0) continue;
        const prefix = localServers.has(srvName) || (serverCounts.get(srvName) ?? 0) > 1 ? `${peerTag}_${srvName}` : srvName;
        const mapped = exportedToolNames(prefix, srv.tools.map((t) => t.name));
        for (const upstream of srv.tools) {
          const exported = mapped.get(upstream.name)!;
          const origName = upstream.name;
          remoteTools.push({
            name: exported,
            description: upstream.description
              ? `[${srvName} @ ${peerName}] ${upstream.description}`
              : `[${srvName} @ ${peerName}] ${origName}`,
            inputSchema: upstream.inputSchema,
            outward: true,
            run: async () => {
              throw new Error("remote managed MCP tools run via content()");
            },
            content: async (_session, args): Promise<ToolReply> => {
              if (!this.deps.ask) {
                return {
                  content: [{ type: "text", text: `Remote MCP call to ${srvName} on ${peerName} failed: mesh unavailable` }],
                  isError: true,
                };
              }
              try {
                const res = (await this.deps.ask(peerId, {
                  method: "mcp.call",
                  workspace: ws,
                  server: srvName,
                  tool: origName,
                  arguments: args,
                })) as { content?: Content[]; isError?: boolean } | null;
                const content = Array.isArray(res?.content) ? truncateContent(res!.content) : [{ type: "text" as const, text: "" }];
                return { content, ...(res?.isError === true ? { isError: true } : {}) };
              } catch (err) {
                return {
                  content: [{ type: "text", text: `Remote MCP call to ${srvName} on ${peerName} failed: ${(err as Error).message}` }],
                  isError: true,
                };
              }
            },
          });
        }
      }
    }
    return [...local, ...remoteTools];
  }

  /// Handles inbound mesh peer RPCs (`mcp.digest`, `mcp.list`, `mcp.changed`, `mcp.call`) from other stations in the
  /// same workspace. Workspace isolation is bound strictly to `authWorkspace` (verified by the mesh transport); a
  /// self-reported `request.workspace` that disagrees with `authWorkspace` is rejected.
  async handlePeer(peer: string, request: Record<string, unknown>, authWorkspace?: string): Promise<unknown> {
    const authedWs = typeof authWorkspace === "string" && authWorkspace !== "" ? authWorkspace : null;
    const bodyWs = typeof request.workspace === "string" && request.workspace !== "" ? request.workspace : null;
    const method = typeof request?.method === "string" ? request.method : "";
    if (authedWs !== null && bodyWs !== null && bodyWs !== authedWs) {
      if (method === "mcp.digest") return { servers: {} };
      if (method === "mcp.list") return { servers: [] };
      if (method === "mcp.changed") return { ok: false };
      if (method === "mcp.call") {
        return {
          content: [{ type: "text", text: "MCP workspace mismatch with authenticated mesh peer." }],
          isError: true,
        };
      }
    }
    const visibleInWs = (entry: ServerEntry): boolean => entry.workspace === null || (authedWs !== null && entry.workspace === authedWs);
    const sharedEntries = (): ServerEntry[] => {
      const out: ServerEntry[] = [];
      for (const name of [...this.servers.keys()].sort()) {
        const entry = this.servers.get(name)!;
        if (visibleInWs(entry) && entry.cfg.enabled !== false && entry.cfg.shared === true && entry.tools.length > 0) {
          out.push(entry);
        }
      }
      return out;
    };

    if (method === "mcp.digest") {
      const servers: Record<string, string> = {};
      for (const entry of sharedEntries()) {
        servers[entry.name] = toolsCatalogHash(entry.tools);
      }
      return { servers };
    }

    if (method === "mcp.list") {
      const only = typeof request.server === "string" && request.server !== "" ? request.server : null;
      const servers: { name: string; hash: string; status: ManagedMcpStatus; tools: UpstreamTool[] }[] = [];
      for (const entry of sharedEntries()) {
        if (only !== null && entry.name !== only) continue;
        servers.push({ name: entry.name, hash: toolsCatalogHash(entry.tools), status: entry.status, tools: entry.tools });
      }
      return { servers };
    }

    if (method === "mcp.changed") {
      if (!authedWs || !peer || !isRecord(request.servers)) return { ok: false };
      const ws = authedWs;
      const digest: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.servers)) {
        if (k && typeof v === "string" && v !== "") digest[k] = v;
      }
      const peerName = this.deps.peers?.(ws).find((p) => p.id === peer)?.name ?? peer;
      const toFetch = this.reconcilePeerDigest(ws, peer, peerName, digest);
      if (toFetch.length > 0 && !this.closed && this.deps.ask) {
        this.fibers.spawn(async () => {
          await this.fetchPeerServers(ws, peer, peerName, toFetch);
        });
      }
      return { ok: true };
    }

    if (method === "mcp.call") {
      const serverName = typeof request.server === "string" ? request.server : "";
      const toolName = typeof request.tool === "string" ? request.tool : "";
      const args = request.arguments && typeof request.arguments === "object" && !Array.isArray(request.arguments)
        ? (request.arguments as Record<string, unknown>)
        : {};
      const entry = this.servers.get(serverName);
      if (!entry || !visibleInWs(entry) || entry.cfg.enabled === false || entry.cfg.shared !== true || entry.status !== "ready" || !entry.client) {
        return {
          content: [{ type: "text", text: `MCP server ${serverName} is not shared or not ready on this station.` }],
          isError: true,
        };
      }
      return await this.callTool(serverName, toolName, args);
    }
    throw new Error(`unknown mcp peer method: ${method}`);
  }

  /// Masked config + live status view for `GET /overview` and `GET /mcp-servers`.
  view(): ManagedMcpServerView[] {
    const cfg = managedMcpConfig(this.deps.config.raw());
    return Object.keys(cfg)
      .sort()
      .map((name) => {
        const serverCfg = cfg[name]!;
        const live = this.servers.get(name);
        const status: ManagedMcpStatus = live
          ? live.status
          : serverCfg.enabled === false
            ? "disabled"
            : this.running
              ? "connecting"
              : "stopped";
        return maskServerView(name, serverCfg, {
          status,
          tools: live ? live.tools.map((t) => t.name) : [],
          error: live ? live.error : null,
        });
      });
  }

  // ── Disk snapshot persistence ──────────────────────────────────────────────

  private catalogPath(): string | null {
    return this.deps.dataDir ? join(this.deps.dataDir, MCP_CATALOG_FILE) : null;
  }

  private async loadCatalog(): Promise<void> {
    const file = this.catalogPath();
    if (!file) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {
      return;
    }
    if (!isRecord(parsed) || parsed.v !== 1) return;
    if (isRecord(parsed.local)) {
      for (const [name, entry] of Object.entries(parsed.local)) {
        if (!name || !isRecord(entry)) continue;
        const tools = parseUpstreamTools(entry.tools);
        if (tools.length > 0) this.localSnapshots.set(name, tools);
      }
    }
    if (isRecord(parsed.peers)) {
      for (const [ws, wsPeers] of Object.entries(parsed.peers)) {
        if (!ws || !isRecord(wsPeers)) continue;
        const peerMap = new Map<string, PeerCatalogEntry>();
        for (const [peerId, pEntry] of Object.entries(wsPeers)) {
          if (!peerId || !isRecord(pEntry) || !isRecord(pEntry.servers)) continue;
          const peerName = typeof pEntry.peerName === "string" && pEntry.peerName !== "" ? pEntry.peerName : peerId;
          const srvMap = new Map<string, CachedServerCatalog>();
          for (const [srvName, sEntry] of Object.entries(pEntry.servers)) {
            if (!srvName || !isRecord(sEntry)) continue;
            const tools = parseUpstreamTools(sEntry.tools);
            if (tools.length === 0) continue;
            const hash = typeof sEntry.hash === "string" && sEntry.hash !== "" ? sEntry.hash : toolsCatalogHash(tools);
            srvMap.set(srvName, { hash, tools });
          }
          if (srvMap.size > 0) peerMap.set(peerId, { peerName, servers: srvMap });
        }
        if (peerMap.size > 0) this.peerCatalog.set(ws, peerMap);
      }
    }
  }

  private serializeCatalog(): string {
    const local: Record<string, { tools: UpstreamTool[] }> = {};
    for (const name of [...this.localSnapshots.keys()].sort()) {
      const tools = this.localSnapshots.get(name)!;
      if (tools.length > 0) local[name] = { tools };
    }
    const peers: Record<string, Record<string, { peerName: string; servers: Record<string, CachedServerCatalog> }>> = {};
    for (const ws of [...this.peerCatalog.keys()].sort()) {
      const wsMap = this.peerCatalog.get(ws)!;
      const wsOut: Record<string, { peerName: string; servers: Record<string, CachedServerCatalog> }> = {};
      for (const peerId of [...wsMap.keys()].sort()) {
        const pEntry = wsMap.get(peerId)!;
        const srvOut: Record<string, CachedServerCatalog> = {};
        for (const srvName of [...pEntry.servers.keys()].sort()) {
          const s = pEntry.servers.get(srvName)!;
          if (s.tools.length > 0) srvOut[srvName] = { hash: s.hash, tools: s.tools };
        }
        if (Object.keys(srvOut).length > 0) wsOut[peerId] = { peerName: pEntry.peerName, servers: srvOut };
      }
      if (Object.keys(wsOut).length > 0) peers[ws] = wsOut;
    }
    return JSON.stringify({ v: 1, local, peers });
  }

  private persistSoon(): void {
    const file = this.catalogPath();
    if (!file) return;
    if (this.persistDirty) return;
    this.persistDirty = true;
    const run = async () => {
      while (this.persistDirty) {
        this.persistDirty = false;
        const payload = this.serializeCatalog();
        const tmp = `${file}.${process.pid}.${++this.persistSeq}.tmp`;
        try {
          await mkdir(dirname(file), { recursive: true });
          await writeFile(tmp, payload, "utf8");
          await rename(tmp, file);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {});
          log.warn("mcp", "failed to write MCP catalog snapshot", { error: String(err) });
        }
      }
    };
    this.persistQueue = this.persistQueue.then(run, run);
  }

  private async flushPersist(): Promise<void> {
    await this.persistQueue.catch(() => {});
  }

  // ── Background mesh peer sync ──────────────────────────────────────────────

  private schedulePeerSyncAll(): void {
    if (this.closed || !this.running || !this.deps.workspaces || !this.deps.peers || !this.deps.ask) return;
    const workspaces = [...this.deps.workspaces()];
    if (workspaces.length === 0) return;
    this.fibers.spawn(async () => {
      await Promise.all(workspaces.map((ws) => this.syncWorkspace(ws)));
    });
  }

  private sharedDigestFor(ws: string): Record<string, string> {
    const digest: Record<string, string> = {};
    for (const name of [...this.servers.keys()].sort()) {
      const entry = this.servers.get(name)!;
      if ((entry.workspace === null || entry.workspace === ws) && entry.cfg.enabled !== false && entry.cfg.shared === true && entry.tools.length > 0) {
        digest[name] = toolsCatalogHash(entry.tools);
      }
    }
    return digest;
  }

  private broadcastChanged(forceNonEmpty = false): void {
    if (this.closed || !this.deps.workspaces || !this.deps.peers || !this.deps.ask) return;
    const ask = this.deps.ask;
    for (const ws of this.deps.workspaces()) {
      const digest = this.sharedDigestFor(ws);
      const key = canonicalJson(digest);
      const prev = this.lastBroadcastDigest.get(ws);
      const isEmpty = Object.keys(digest).length === 0;
      if (prev === undefined && isEmpty) {
        this.lastBroadcastDigest.set(ws, key);
        continue;
      }
      if (!forceNonEmpty && prev === key) continue;
      if (forceNonEmpty && isEmpty && prev === key) continue;
      this.lastBroadcastDigest.set(ws, key);
      const peers = this.deps.peers(ws);
      if (peers.length === 0) continue;
      this.fibers.spawn(async () => {
        await Promise.all(
          peers.map(async (peer) => {
            try {
              await wall.within(
                PEER_LIST_TIMEOUT_MS,
                ask(peer.id, { method: "mcp.changed", workspace: ws, servers: digest }),
                `mcp.changed timed out for ${peer.name}`,
              );
            } catch {
              // Offline or legacy peer: it will pull via `mcp.digest` when reachable.
            }
          }),
        );
      });
    }
  }

  private reconcilePeerDigest(ws: string, peerId: string, peerName: string, digest: Record<string, string>): Array<{ server: string; hash: string }> {
    let wsMap = this.peerCatalog.get(ws);
    let pEntry = wsMap?.get(peerId);
    let changed = false;
    if (pEntry) {
      if (pEntry.peerName !== peerName) {
        pEntry.peerName = peerName;
        changed = true;
      }
      for (const srvName of [...pEntry.servers.keys()]) {
        if (!(srvName in digest)) {
          pEntry.servers.delete(srvName);
          changed = true;
        }
      }
      if (pEntry.servers.size === 0 && Object.keys(digest).length === 0) {
        wsMap!.delete(peerId);
        if (wsMap!.size === 0) this.peerCatalog.delete(ws);
      }
    }
    const toFetch: Array<{ server: string; hash: string }> = [];
    for (const srvName of Object.keys(digest).sort()) {
      const hash = digest[srvName]!;
      const cached = pEntry?.servers.get(srvName);
      if (!cached || cached.hash !== hash) toFetch.push({ server: srvName, hash });
    }
    if (changed) this.persistSoon();
    return toFetch;
  }

  private async fetchPeerServers(ws: string, peerId: string, peerName: string, targets: Array<{ server: string; hash: string }>): Promise<void> {
    if (!this.deps.ask || targets.length === 0) return;
    let changed = false;
    for (const { server, hash } of targets) {
      if (this.closed) return;
      try {
        const ans = (await wall.within(
          PEER_LIST_TIMEOUT_MS,
          this.deps.ask(peerId, { method: "mcp.list", workspace: ws, server }),
          `mcp.list(${server}) timed out for ${peerName}`,
        )) as { servers?: Array<{ name?: unknown; hash?: unknown; tools?: unknown }> } | null;
        if (!ans || !Array.isArray(ans.servers)) continue;
        const matched = ans.servers.find((s) => s?.name === server);
        const tools = matched ? parseUpstreamTools(matched.tools) : [];
        let wsMap = this.peerCatalog.get(ws);
        if (tools.length === 0) {
          if (wsMap?.get(peerId)?.servers.delete(server)) {
            if (wsMap.get(peerId)!.servers.size === 0) wsMap.delete(peerId);
            if (wsMap.size === 0) this.peerCatalog.delete(ws);
            changed = true;
          }
          continue;
        }
        if (!wsMap) {
          wsMap = new Map();
          this.peerCatalog.set(ws, wsMap);
        }
        let pEntry = wsMap.get(peerId);
        if (!pEntry) {
          pEntry = { peerName, servers: new Map() };
          wsMap.set(peerId, pEntry);
        } else {
          pEntry.peerName = peerName;
        }
        const effectiveHash = typeof matched?.hash === "string" && matched.hash !== "" ? matched.hash : hash || toolsCatalogHash(tools);
        pEntry.servers.set(server, { hash: effectiveHash, tools });
        changed = true;
      } catch {
        // Transient fetch failure: keep any prior cached entry for this server intact.
      }
    }
    if (changed) this.persistSoon();
  }

  private syncPeer(ws: string, peer: ManagedMcpPeer): Promise<void> {
    const flightKey = `${ws}:${peer.id}`;
    const existing = this.peerSyncInFlight.get(flightKey);
    if (existing) return existing;
    const task = (async () => {
      if (this.closed || !this.deps.ask) return;
      try {
        const ans = (await wall.within(
          PEER_LIST_TIMEOUT_MS,
          this.deps.ask(peer.id, { method: "mcp.digest", workspace: ws }),
          `mcp.digest timed out for ${peer.name}`,
        )) as { servers?: unknown } | null;
        if (ans && isRecord(ans.servers)) {
          const digest: Record<string, string> = {};
          for (const [k, v] of Object.entries(ans.servers)) {
            if (k && typeof v === "string" && v !== "") digest[k] = v;
          }
          const toFetch = this.reconcilePeerDigest(ws, peer.id, peer.name, digest);
          if (toFetch.length > 0) await this.fetchPeerServers(ws, peer.id, peer.name, toFetch);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/unknown mcp peer method/i.test(msg)) return;
        // Legacy peer that predates `mcp.digest`: fall back to full `mcp.list` once.
        try {
          const ans = (await wall.within(
            PEER_LIST_TIMEOUT_MS,
            this.deps.ask(peer.id, { method: "mcp.list", workspace: ws }),
            `mcp.list timed out for ${peer.name}`,
          )) as { servers?: Array<{ name?: unknown; hash?: unknown; tools?: unknown }> } | null;
          if (!ans || !Array.isArray(ans.servers)) return;
          const nextServers = new Map<string, CachedServerCatalog>();
          for (const s of ans.servers) {
            const srvName = typeof s?.name === "string" ? s.name : "";
            if (!srvName) continue;
            const tools = parseUpstreamTools(s.tools);
            if (tools.length === 0) continue;
            const hash = typeof s.hash === "string" && s.hash !== "" ? s.hash : toolsCatalogHash(tools);
            nextServers.set(srvName, { hash, tools });
          }
          if (nextServers.size === 0) {
            const wsMap = this.peerCatalog.get(ws);
            if (wsMap?.delete(peer.id)) {
              if (wsMap.size === 0) this.peerCatalog.delete(ws);
              this.persistSoon();
            }
          } else {
            let wsMap = this.peerCatalog.get(ws);
            if (!wsMap) {
              wsMap = new Map();
              this.peerCatalog.set(ws, wsMap);
            }
            wsMap.set(peer.id, { peerName: peer.name, servers: nextServers });
            this.persistSoon();
          }
        } catch {
          // Transient legacy fallback failure: keep existing cached snapshot intact.
        }
      }
    })().finally(() => {
      this.peerSyncInFlight.delete(flightKey);
    });
    this.peerSyncInFlight.set(flightKey, task);
    return task;
  }

  // ── Server lifecycle ───────────────────────────────────────────────────────

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.syncQueue.then(fn, fn);
    this.syncQueue = next.catch(() => {});
    return next;
  }

  private effectiveEntries(raw: unknown): Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }> {
    const out = new Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }>();
    const staticCfg = managedMcpConfig(raw);
    for (const [name, cfg] of Object.entries(staticCfg)) {
      out.set(name, { cfg, workspace: null });
    }
    const sortedDynamic = [...this.dynamicServers.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [sourceKey, spec] of sortedDynamic) {
      // Explicit config.json entry always wins over dynamic connect-provided MCP of the same name.
      if (spec.name in staticCfg) continue;
      let resolvedName = spec.name;
      if (out.has(resolvedName)) {
        const tag = createHash("sha256").update(sourceKey).digest("hex").slice(0, 6);
        const base = spec.name.slice(0, 57);
        resolvedName = `${base}_${tag}`;
      }
      out.set(resolvedName, { cfg: spec.cfg, workspace: spec.workspace });
    }
    return out;
  }

  private makeEntry(name: string, cfg: ManagedMcpServerConfig, workspace: string | null): ServerEntry {
    const cached = cfg.enabled !== false && workspace === null ? this.localSnapshots.get(name) : undefined;
    return {
      name,
      configKey: canonicalJson(cfg),
      cfg,
      workspace,
      status: cfg.enabled === false ? "disabled" : "stopped",
      client: null,
      tools: cached ? [...cached] : [],
      error: null,
      failures: 0,
      connectedAt: null,
      cancelRetry: null,
      generation: 0,
    };
  }

  private async reconcile(cfg: Map<string, { cfg: ManagedMcpServerConfig; workspace: string | null }>): Promise<void> {
    const ops: Promise<void>[] = [];
    let snapshotChanged = false;

    // Stop & remove deleted servers (explicit removal).
    for (const [name, entry] of [...this.servers.entries()]) {
      if (!cfg.has(name)) {
        this.servers.delete(name);
        if (this.localSnapshots.delete(name)) snapshotChanged = true;
        ops.push(this.teardownEntry(entry, true));
      }
    }
    // Also prune stale disk entries for servers no longer in config.json.
    for (const name of [...this.localSnapshots.keys()]) {
      const target = cfg.get(name);
      if (!target || target.cfg.enabled === false) {
        this.localSnapshots.delete(name);
        snapshotChanged = true;
      }
    }

    // Add or update configured servers.
    for (const [name, target] of cfg.entries()) {
      const serverCfg = target.cfg;
      const key = canonicalJson(serverCfg);
      const existing = this.servers.get(name);
      if (!existing) {
        const entry = this.makeEntry(name, serverCfg, target.workspace);
        this.servers.set(name, entry);
        if (this.running && serverCfg.enabled !== false) {
          ops.push(this.connectEntry(entry));
        }
        continue;
      }
      existing.workspace = target.workspace;
      if (existing.configKey !== key) {
        existing.cfg = serverCfg;
        existing.configKey = key;
        existing.failures = 0;
        existing.error = null;
        if (serverCfg.enabled === false) {
          if (this.localSnapshots.delete(name)) snapshotChanged = true;
          ops.push(
            this.teardownEntry(existing, true).then(() => {
              existing.status = "disabled";
            }),
          );
        } else if (this.running) {
          ops.push(this.restartEntry(existing));
        } else {
          ops.push(
            this.teardownEntry(existing, false).then(() => {
              existing.status = "stopped";
            }),
          );
        }
      } else if (this.running && serverCfg.enabled !== false && existing.status === "stopped") {
        ops.push(this.connectEntry(existing));
      }
    }

    if (snapshotChanged) this.persistSoon();
    // Expose seeded cached tools immediately before slow handshakes finish.
    this.rebuildExposed();
    await Promise.all(ops);
  }

  private async teardownEntry(entry: ServerEntry, clearTools: boolean): Promise<void> {
    entry.generation++;
    entry.cancelRetry?.();
    entry.cancelRetry = null;
    if (clearTools) entry.tools = [];
    entry.connectedAt = null;
    if (entry.client) {
      const c = entry.client;
      entry.client = null;
      await c.close().catch(() => {});
    }
  }

  private async restartEntry(entry: ServerEntry): Promise<void> {
    await this.teardownEntry(entry, false);
    if (this.running && !this.closed && entry.cfg.enabled !== false) {
      await this.connectEntry(entry);
    }
  }

  private async connectEntry(entry: ServerEntry): Promise<void> {
    if (!this.running || this.closed || entry.cfg.enabled === false) return;
    const gen = ++entry.generation;
    entry.cancelRetry?.();
    entry.cancelRetry = null;
    entry.status = "connecting";
    this.deps.onStatusChanged?.();

    const events: McpClientEvents = {
      onToolsChanged: () => {
        if (entry.generation !== gen || this.closed || !this.running) return;
        // Upstream live tools/list_changed: refresh tool table only; do NOT restart active sessions.
        this.fibers.spawn(async () => {
          const client = entry.client;
          if (!client || entry.generation !== gen) return;
          try {
            const tools = await client.listTools();
            if (entry.generation !== gen) return;
            entry.tools = tools;
            if (entry.workspace === null) {
              this.localSnapshots.set(entry.name, tools);
              this.persistSoon();
            }
            this.rebuildExposed();
            this.broadcastChanged();
            this.deps.onStatusChanged?.();
          } catch (err) {
            log.warn("mcp", "failed to refresh tools after list_changed", { server: entry.name, error: String(err) });
          }
        });
      },
      onExit: (err) => {
        if (entry.generation !== gen || this.closed || !this.running) return;
        this.onUnexpectedFailure(entry, gen, err);
      },
    };

    const client = this.deps.makeClient
      ? this.deps.makeClient(entry.name, entry.cfg, events)
      : createMcpClient(entry.name, entry.cfg, events, this.deps.fetchImpl);
    entry.client = client;

    try {
      const tools = await client.connect();
      if (entry.generation !== gen || this.closed || !this.running) {
        await client.close().catch(() => {});
        return;
      }
      entry.tools = tools;
      entry.status = "ready";
      entry.error = null;
      entry.connectedAt = this.fibers.now();
      if (entry.workspace === null) {
        this.localSnapshots.set(entry.name, tools);
        this.persistSoon();
      }
      this.rebuildExposed();
      this.broadcastChanged();
      this.deps.onStatusChanged?.();
      log.info("mcp", "managed MCP server connected", { server: entry.name, tools: tools.length });
    } catch (err) {
      if (entry.generation !== gen || this.closed || !this.running) {
        await client.close().catch(() => {});
        return;
      }
      await client.close().catch(() => {});
      if (entry.client === client) entry.client = null;
      this.onUnexpectedFailure(entry, gen, err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onUnexpectedFailure(entry: ServerEntry, gen: number, error: Error): void {
    if (entry.generation !== gen || this.closed || !this.running) return;
    const now = this.fibers.now();
    const uptime = entry.connectedAt !== null ? now - entry.connectedAt : 0;
    if (entry.connectedAt !== null && uptime >= STABLE_RUN_MS) {
      entry.failures = 0;
    }
    entry.connectedAt = null;
    entry.client = null;
    // Keep last-known `entry.tools` intact across transient disconnects/reconnects so `tools/list` never blanks;
    // reachability is enforced at `callTool` time.
    entry.error = error.message.slice(0, 500);
    entry.failures++;

    const shortLived = uptime < SHORT_CRASH_MS;
    if (entry.failures >= MAX_CONSECUTIVE_FAILURES && shortLived) {
      entry.status = "failed";
      this.rebuildExposed();
      this.deps.onStatusChanged?.();
      log.warn("mcp", "managed MCP server tripped circuit breaker", {
        server: entry.name,
        failures: entry.failures,
        error: entry.error,
      });
      return;
    }

    const delay = BACKOFF_MS[Math.min(entry.failures - 1, BACKOFF_MS.length - 1)]!;
    entry.status = "reconnecting";
    this.rebuildExposed();
    this.deps.onStatusChanged?.();
    log.warn("mcp", "managed MCP server disconnected; scheduling reconnect", {
      server: entry.name,
      failures: entry.failures,
      delayMs: delay,
      error: entry.error,
    });
    entry.cancelRetry?.();
    entry.cancelRetry = this.fibers.after(delay, () => { // timer: a retry after a failure, with a backoff (managed MCP reconnect)
      if (entry.generation !== gen || this.closed || !this.running) return;
      entry.cancelRetry = null;
      return this.connectEntry(entry);
    });
  }

  private rebuildExposed(): void {
    const list: ExposedEntry[] = [];
    const sortedNames = [...this.servers.keys()].sort();
    for (const serverName of sortedNames) {
      const entry = this.servers.get(serverName)!;
      if (entry.cfg.enabled === false || entry.tools.length === 0) continue;
      const mapped = exportedToolNames(serverName, entry.tools.map((t) => t.name));
      for (const upstream of entry.tools) {
        const exported = mapped.get(upstream.name)!;
        const origName = upstream.name;
        const tool: Tool = {
          name: exported,
          description: upstream.description ? `[${serverName}] ${upstream.description}` : `[${serverName}] ${origName}`,
          inputSchema: upstream.inputSchema,
          outward: true,
          run: async () => {
            throw new Error("managed MCP tools run via content()");
          },
          content: (_session, args, signal): Promise<ToolReply> => this.callTool(serverName, origName, args, signal),
        };
        list.push({ server: serverName, originalName: origName, workspace: entry.workspace, tool });
      }
    }
    this.exposedList = list;
  }

  private async callTool(serverName: string, originalToolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolReply> {
    const entry = this.servers.get(serverName);
    if (!entry || entry.status !== "ready" || !entry.client) {
      return {
        content: [{ type: "text", text: `MCP server ${serverName} is not available right now (${entry?.status ?? "removed"}).` }],
        isError: true,
      };
    }
    return await entry.client.callTool(originalToolName, args, signal);
  }
}
