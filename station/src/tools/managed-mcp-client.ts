// MCP client transports for station-managed third-party servers:
// - stdio subprocess (newline-delimited JSON-RPC 2.0, isolated process group)
// - streamable HTTP (`type: "http"`, JSON or SSE responses, `Mcp-Session-Id`)
// - legacy HTTP+SSE (`type: "sse"`, GET event stream + POST endpoint)
import { type ChildProcess, spawn } from "node:child_process";
import { profileFetch, startEnv } from "../ops/agent-env.ts";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import type { Content, ToolReply } from "./mcp.ts";
import {
  type ManagedMcpServerConfig,
  MOST_TOOLS_PER_SERVER,
  type RemoteMcpServerConfig,
  type StdioMcpServerConfig,
  isRemoteConfig,
  normalizeToolSchema,
  truncateContent,
} from "./managed-mcp-config.ts";

export const HANDSHAKE_TIMEOUT_MS = 30_000;
export const CALL_TIMEOUT_MS = 15 * 60_000;
const STDIO_GRACE_MS = 3_000;
const HTTP_CLOSE_TIMEOUT_MS = 2_000;
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_LIST_PAGES = 64;

export type UpstreamTool = {
  name: string;
  description: string;
  inputSchema: unknown;
};

export type McpClientEvents = {
  onToolsChanged?: () => void;
  onExit?: (error: Error) => void;
};

export type McpClient = {
  readonly toolsTruncated?: boolean;
  connect(signal?: AbortSignal): Promise<UpstreamTool[]>;
  listTools(signal?: AbortSignal): Promise<UpstreamTool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: Record<string, unknown>,
    headersOverride?: Record<string, string>,
    maxResultBytes?: number,
  ): Promise<ToolReply>;
  updateHeaders?(headers: Record<string, string>): void;
  close(): Promise<void>;
};

export type FetchLike = typeof profileFetch;

function parseToolsResult(result: unknown): { tools: UpstreamTool[]; nextCursor?: string } {
  const r = result as { tools?: unknown; nextCursor?: unknown } | null;
  const raw = Array.isArray(r?.tools) ? r!.tools : [];
  const tools: UpstreamTool[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const t = item as { name?: unknown; description?: unknown; inputSchema?: unknown };
    if (typeof t.name !== "string" || t.name.trim() === "") continue;
    tools.push({
      name: t.name,
      description: typeof t.description === "string" ? t.description : "",
      inputSchema: normalizeToolSchema(t.inputSchema),
    });
  }
  const nextCursor = typeof r?.nextCursor === "string" && r.nextCursor !== "" ? r.nextCursor : undefined;
  return { tools, nextCursor };
}

async function listPagedTools(
  fetchPage: (cursor: string | undefined) => Promise<unknown>,
): Promise<{ tools: UpstreamTool[]; truncated: boolean }> {
  const all: UpstreamTool[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await fetchPage(cursor);
    const parsed = parseToolsResult(result);
    for (const t of parsed.tools) {
      if (all.length >= MOST_TOOLS_PER_SERVER) {
        truncated = true;
        break;
      }
      all.push(t);
    }
    if (truncated) break;
    if (!parsed.nextCursor) {
      return { tools: all, truncated: false };
    }
    if (all.length >= MOST_TOOLS_PER_SERVER) {
      truncated = true;
      break;
    }
    cursor = parsed.nextCursor;
  }
  return { tools: all, truncated: true };
}

function parseCallResult(result: unknown, maxResultBytes?: number): ToolReply {
  const r = result as { content?: unknown; isError?: unknown } | null;
  const rawContent: Content[] = Array.isArray(r?.content)
    ? (r!.content.filter((c): c is Content => c !== null && typeof c === "object") as Content[])
    : [{ type: "text", text: result === undefined ? "" : JSON.stringify(result) }];
  return {
    content: truncateContent(rawContent, maxResultBytes),
    ...(r?.isError === true ? { isError: true } : {}),
  };
}

function abortError(reason: unknown, fallback = "aborted"): Error {
  return reason instanceof Error ? reason : new Error(String(reason ?? fallback));
}

function cancelBody(res: Response): void {
  void res.body?.cancel().catch(() => {});
}

function combineSignals(timeoutMs: number, caller?: AbortSignal, owner?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  if (caller?.aborted) {
    controller.abort(abortError(caller.reason));
    return { signal: controller.signal, dispose: () => {} };
  }
  if (owner?.aborted) {
    controller.abort(abortError(owner.reason));
    return { signal: controller.signal, dispose: () => {} };
  }
  const onCallerAbort = () => controller.abort(abortError(caller?.reason));
  const onOwnerAbort = () => controller.abort(abortError(owner?.reason));
  caller?.addEventListener("abort", onCallerAbort, { once: true });
  owner?.addEventListener("abort", onOwnerAbort, { once: true });
  const stopTimer = wall.after(timeoutMs, () => controller.abort(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`))); // timer: a timeout or deadline (MCP request timeout)
  return {
    signal: controller.signal,
    dispose: () => {
      stopTimer();
      caller?.removeEventListener("abort", onCallerAbort);
      owner?.removeEventListener("abort", onOwnerAbort);
    },
  };
}

/// Parses SSE events from a ReadableStream<Uint8Array> and invokes `onEvent` for each complete event.
async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "message";
  let dataLines: string[] = [];
  let eventBytes = 0;
  let finished = false;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal?.aborted) {
    onAbort();
    reader.releaseLock();
    return;
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  const flush = async () => {
    if (dataLines.length === 0) {
      eventName = "message";
      eventBytes = 0;
      return;
    }
    const data = dataLines.join("\n");
    const ev = eventName;
    eventName = "message";
    dataLines = [];
    eventBytes = 0;
    await onEvent(ev, data);
  };

  const processLine = async (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      await flush();
    } else if (line.startsWith(":")) {
      return;
    } else if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const rest = line.slice(5);
      const piece = rest.startsWith(" ") ? rest.slice(1) : rest;
      const added = Buffer.byteLength(piece, "utf8") + (dataLines.length > 0 ? 1 : 0);
      if (eventBytes + added > MAX_FRAME_BYTES) throw new Error("SSE frame exceeded 12 MiB limit");
      eventBytes += added;
      dataLines.push(piece);
    }
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      if (signal?.aborted) break;
      if (done) {
        finished = true;
        break;
      }
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (eventBytes + Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
          throw new Error("SSE frame exceeded 12 MiB limit");
        }
        await processLine(line);
      }
      if (eventBytes + Buffer.byteLength(buf, "utf8") > MAX_FRAME_BYTES) {
        throw new Error("SSE frame exceeded 12 MiB limit");
      }
    }
    if (finished && !signal?.aborted) {
      buf += decoder.decode();
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (eventBytes + Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
          throw new Error("SSE frame exceeded 12 MiB limit");
        }
        await processLine(line);
      }
      if (buf !== "") {
        if (eventBytes + Buffer.byteLength(buf, "utf8") > MAX_FRAME_BYTES) {
          throw new Error("SSE frame exceeded 12 MiB limit");
        }
        await processLine(buf);
        buf = "";
      }
      await flush();
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!finished) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// ── Stdio MCP Client ─────────────────────────────────────────────────────────

type PendingRpc = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  dispose: () => void;
};

export class StdioMcpClient implements McpClient {
  private readonly name: string;
  private readonly cfg: StdioMcpServerConfig;
  private readonly events: McpClientEvents;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stderrBuf = "";
  private closed = false;
  private exited = false;
  private closePromise: Promise<void> | null = null;
  toolsTruncated = false;

  constructor(name: string, cfg: StdioMcpServerConfig, events: McpClientEvents = {}) {
    this.name = name;
    this.cfg = cfg;
    this.events = events;
  }

  lastStderr(): string {
    return this.stderrBuf.trim();
  }

  async connect(signal?: AbortSignal): Promise<UpstreamTool[]> {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    if (signal?.aborted) throw abortError(signal.reason);
    const env = { ...startEnv(), ...(this.cfg.env ?? {}) };
    const detached = platform.os !== "windows";
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      detached,
    });
    this.child = child;
    child.stdin?.on("error", () => {});

    let stdoutBuf: Buffer = Buffer.alloc(0);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.closed || this.exited) return;
      stdoutBuf = stdoutBuf.length === 0 ? chunk : Buffer.concat([stdoutBuf, chunk]);
      if (stdoutBuf.length > MAX_FRAME_BYTES) {
        stdoutBuf = Buffer.alloc(0);
        this.failAll(new Error(`stdio server ${this.name}: stdout line exceeded 12 MiB limit`));
        void this.close();
        return;
      }
      let nl: number;
      while ((nl = stdoutBuf.indexOf(0x0a)) !== -1) {
        const line = stdoutBuf.subarray(0, nl).toString("utf8").trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (line !== "") this.onLine(line);
        if (this.closed || this.exited) return;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrBuf += text;
      if (this.stderrBuf.length > MAX_STDERR_BYTES) {
        this.stderrBuf = this.stderrBuf.slice(-MAX_STDERR_BYTES);
      }
    });

    child.on("error", (err) => {
      this.handleExit(new Error(`failed to start ${this.cfg.command}: ${err.message}`));
    });

    child.on("exit", (code, sig) => {
      const detail = this.lastStderr();
      const why = sig ? `killed by ${sig}` : `exited with code ${code ?? "null"}`;
      this.handleExit(new Error(detail ? `${why}: ${detail.slice(-300)}` : why));
    });

    try {
      await this.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "still.fail", version: "0.0.0" },
      }, HANDSHAKE_TIMEOUT_MS, signal);

      this.notify("notifications/initialized", {});
      return await this.listTools(signal);
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<UpstreamTool[]> {
    const { tools, truncated } = await listPagedTools((cursor) =>
      this.request("tools/list", cursor ? { cursor } : {}, HANDSHAKE_TIMEOUT_MS, signal),
    );
    this.toolsTruncated = truncated;
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: Record<string, unknown>,
    _headersOverride?: Record<string, string>,
    maxResultBytes?: number,
  ): Promise<ToolReply> {
    const result = await this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, CALL_TIMEOUT_MS, signal);
    return parseCallResult(result, maxResultBytes);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.failAll(new Error(`MCP server ${this.name} closed`));
    const child = this.child;
    if (!child || this.exited || child.exitCode !== null || child.signalCode !== null) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.closePromise = (async () => {
      try {
        child.stdin?.end();
      } catch {}
      await new Promise<void>((resolve) => {
        if (this.exited || child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        let settled = false;
        let stopKill: (() => void) | null = null;
        const done = () => {
          if (settled) return;
          settled = true;
          stopKill?.();
          child.off("exit", done);
          resolve();
        };
        child.once("exit", done);
        stopKill = wall.after(STDIO_GRACE_MS, () => { // timer: a timeout or deadline (stdio MCP graceful shutdown)
          this.signalGroup(child, "SIGKILL");
          done();
        });
        this.signalGroup(child, "SIGTERM");
      });
    })();
    return this.closePromise;
  }

  private signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid && platform.os !== "windows") {
      try {
        process.kill(-pid, sig);
        return;
      } catch {}
    }
    try {
      child.kill(sig);
    } catch {}
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "notifications/tools/list_changed") {
      this.events.onToolsChanged?.();
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.dispose();
      if (msg.error) {
        const message = typeof msg.error?.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        p.reject(new Error(message));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.closed || this.exited || !this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`, () => {});
    } catch {}
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number, caller?: AbortSignal): Promise<unknown> {
    if (this.closed || this.exited || !this.child?.stdin?.writable) {
      return Promise.reject(new Error(`MCP server ${this.name} is not running`));
    }
    const id = this.nextId++;
    const { signal, dispose } = combineSignals(timeoutMs, caller);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        dispose();
        reject(abortError(signal.reason));
      };
      if (signal.aborted) {
        dispose();
        reject(abortError(signal.reason));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        dispose: () => {
          signal.removeEventListener("abort", onAbort);
          dispose();
        },
      });
      const failWrite = (err: unknown) => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        p.dispose();
        p.reject(err instanceof Error ? err : new Error(String(err)));
      };
      try {
        this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
          if (err) failWrite(err);
        });
      } catch (err) {
        failWrite(err);
      }
    });
  }

  private failAll(error: Error): void {
    for (const [, p] of this.pending) {
      p.dispose();
      p.reject(error);
    }
    this.pending.clear();
  }

  private handleExit(error: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.failAll(error);
    if (!this.closed) this.events.onExit?.(error);
  }
}

// ── Streamable HTTP & Legacy SSE MCP Client ──────────────────────────────────

export class RemoteMcpClient implements McpClient {
  private readonly name: string;
  private readonly cfg: RemoteMcpServerConfig;
  private headers: Record<string, string>;
  private readonly events: McpClientEvents;
  private readonly fetchImpl: FetchLike;
  private readonly closeTimeoutMs: number;
  private nextId = 1;
  // Its `Mcp-Session-Id` (Streamable HTTP) as every request shares it: each request sends the id and generation it
  // read, a 2xx keeps a new id only for its own generation (a late answer of an older one never writes back an id the
  // server dropped), and a 404 for an id sent opens the next session once (`reopen`), every other request waiting for
  // it. One that failed leaves `needsReinit` for the next request to open it again. Pion's is host_upkeep
  // `McpSession` (mcp_session.pion).
  private sessionId: string | null = null;
  private sessionGen = 0;
  private needsReinit = false;
  private reinitPromise: Promise<void> | null = null;
  private closed = false;
  private readonly closeAbort = new AbortController();
  private closePromise: Promise<void> | null = null;
  private sseEndpoint: string | null = null;
  private sseAbort: AbortController | null = null;
  private ssePending = new Map<number, PendingRpc>();
  toolsTruncated = false;

  constructor(
    name: string,
    cfg: RemoteMcpServerConfig,
    events: McpClientEvents = {},
    fetchImpl: FetchLike = profileFetch,
    closeTimeoutMs = HTTP_CLOSE_TIMEOUT_MS,
  ) {
    this.name = name;
    this.cfg = cfg;
    this.headers = { ...(cfg.headers ?? {}) };
    this.events = events;
    this.fetchImpl = fetchImpl;
    this.closeTimeoutMs = closeTimeoutMs;
  }

  updateHeaders(headers: Record<string, string>): void {
    this.headers = { ...headers };
  }

  async connect(signal?: AbortSignal): Promise<UpstreamTool[]> {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    if (signal?.aborted) throw abortError(signal.reason);
    try {
      if (this.cfg.type === "sse") {
        await this.openSse(signal);
      }
      await this.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "still.fail", version: "0.0.0" },
      }, HANDSHAKE_TIMEOUT_MS, signal);
      if (this.cfg.type === "http") await this.initialized(signal);
      else await this.notify("notifications/initialized", {}, signal);
      return await this.listTools(signal);
    } catch (err) {
      if (this.cfg.type === "sse") {
        await this.close().catch(() => {});
      }
      throw err;
    }
  }

  // A Streamable HTTP session's `notifications/initialized`: taken (a 2xx), or the session does not count as open.
  private async initialized(caller?: AbortSignal): Promise<void> {
    const { signal, dispose } = combineSignals(HANDSHAKE_TIMEOUT_MS, caller, this.closeAbort.signal);
    try {
      const res = await this.fetchImpl(this.cfg.url, {
        method: "POST",
        headers: this.baseHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
        signal,
      });
      await res.text().catch(() => "");
      if (!res.ok) throw new Error(`notifications/initialized: HTTP ${res.status}`);
    } finally {
      dispose();
    }
  }

  async listTools(signal?: AbortSignal): Promise<UpstreamTool[]> {
    const { tools, truncated } = await listPagedTools((cursor) =>
      this.request("tools/list", cursor ? { cursor } : {}, HANDSHAKE_TIMEOUT_MS, signal),
    );
    this.toolsTruncated = truncated;
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    meta?: Record<string, unknown>,
    headersOverride?: Record<string, string>,
    maxResultBytes?: number,
  ): Promise<ToolReply> {
    const snap = headersOverride ? { ...headersOverride } : undefined;
    const result = await this.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, CALL_TIMEOUT_MS, signal, true, snap);
    return parseCallResult(result, maxResultBytes);
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const closeErr = new Error(`MCP server ${this.name} closed`);
    this.closeAbort.abort(closeErr);
    this.sseAbort?.abort(closeErr);
    for (const [, p] of this.ssePending) {
      p.dispose();
      p.reject(closeErr);
    }
    this.ssePending.clear();
    this.closePromise = (async () => {
      if (this.cfg.type === "http" && this.sessionId) {
        const headers: Record<string, string> = { ...this.headers, "mcp-session-id": this.sessionId };
        const res = await this.fetchImpl(this.cfg.url, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(this.closeTimeoutMs),
        }).catch(() => null);
        if (res) cancelBody(res);
      }
    })();
    return this.closePromise;
  }

  private baseHeaders(headersOverride?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(headersOverride ?? this.headers),
    };
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    return h;
  }

  private async openSse(caller?: AbortSignal): Promise<void> {
    const { signal, dispose } = combineSignals(HANDSHAKE_TIMEOUT_MS, caller, this.closeAbort.signal);
    const streamAbort = new AbortController();
    this.sseAbort = streamAbort;
    if (signal.aborted) {
      streamAbort.abort(signal.reason);
      dispose();
      throw abortError(signal.reason, "SSE connect aborted");
    }
    const onHandshakeAbort = () => streamAbort.abort(signal.reason);
    signal.addEventListener("abort", onHandshakeAbort, { once: true });

    const headers: Record<string, string> = {
      accept: "text/event-stream",
      ...this.headers,
    };
    let res: Response;
    try {
      res = await this.fetchImpl(this.cfg.url, { method: "GET", headers, signal: streamAbort.signal });
    } catch (err) {
      signal.removeEventListener("abort", onHandshakeAbort);
      dispose();
      throw err;
    }
    if (!res.ok || !res.body) {
      cancelBody(res);
      signal.removeEventListener("abort", onHandshakeAbort);
      dispose();
      throw new Error(`SSE connect failed: HTTP ${res.status}`);
    }

    const endpointReady = Promise.withResolvers<string>();
    endpointReady.promise.catch(() => {});
    let endpointSettled = false;
    const onAbortWait = () => {
      if (endpointSettled) return;
      endpointSettled = true;
      endpointReady.reject(abortError(signal.reason, "SSE connect aborted"));
    };
    signal.addEventListener("abort", onAbortWait, { once: true });

    // Background SSE reader loop; exits cleanly on close or triggers onExit on unexpected drop.
    void readSseStream(
      res.body,
      (ev, data) => {
        if (ev === "endpoint") {
          try {
            const resolved = new URL(data.trim(), this.cfg.url).toString();
            this.sseEndpoint = resolved;
            if (!endpointSettled) {
              endpointSettled = true;
              endpointReady.resolve(resolved);
            }
          } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            if (!endpointSettled) {
              endpointSettled = true;
              endpointReady.reject(error);
            }
            throw error;
          }
          return;
        }
        this.handleJsonRpcMessage(data);
      },
      streamAbort.signal,
    )
      .then(() => {
        const error = new Error("SSE stream closed by server");
        if (!endpointSettled) {
          endpointSettled = true;
          endpointReady.reject(error);
          return;
        }
        if (!this.closed) this.handleSseDrop(error);
      })
      .catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        if (!endpointSettled) {
          endpointSettled = true;
          endpointReady.reject(error);
          return;
        }
        if (!this.closed) this.handleSseDrop(error);
      });

    try {
      await endpointReady.promise;
    } catch (err) {
      this.closed = true;
      streamAbort.abort(err);
      throw err;
    } finally {
      signal.removeEventListener("abort", onHandshakeAbort);
      signal.removeEventListener("abort", onAbortWait);
      dispose();
    }
  }

  private handleSseDrop(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeAbort.abort(error);
    this.sseAbort?.abort(error);
    for (const [, p] of this.ssePending) {
      p.dispose();
      p.reject(error);
    }
    this.ssePending.clear();
    this.events.onExit?.(error);
  }

  private handleJsonRpcMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.method === "notifications/tools/list_changed") {
      this.events.onToolsChanged?.();
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.ssePending.get(msg.id);
      if (!p) return;
      this.ssePending.delete(msg.id);
      p.dispose();
      if (msg.error) {
        const message = typeof msg.error?.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        p.reject(new Error(message));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private async notify(method: string, params: Record<string, unknown>, caller?: AbortSignal): Promise<void> {
    const url = this.cfg.type === "sse" ? this.sseEndpoint : this.cfg.url;
    if (!url) return;
    const { signal, dispose } = combineSignals(HANDSHAKE_TIMEOUT_MS, caller, this.closeAbort.signal);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: this.baseHeaders(),
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal,
      }).catch((err) => {
        log.warn("mcp", "remote MCP notification failed", { server: this.name, method, error: String(err) });
        return null;
      });
      if (res) cancelBody(res);
    } finally {
      dispose();
    }
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    caller?: AbortSignal,
    allowReinit = true,
    headersOverride?: Record<string, string>,
  ): Promise<unknown> {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    if (this.cfg.type === "sse") {
      if (!this.sseEndpoint) throw new Error(`SSE server ${this.name} has no endpoint`);
      const { signal, dispose } = combineSignals(timeoutMs, caller, this.closeAbort.signal);
      if (signal.aborted) {
        dispose();
        throw abortError(signal.reason);
      }
      const reply = new Promise<unknown>((resolve, reject) => {
        const onAbort = () => {
          if (!this.ssePending.has(id)) return;
          this.ssePending.delete(id);
          dispose();
          reject(abortError(signal.reason));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.ssePending.set(id, {
          resolve,
          reject,
          dispose: () => {
            signal.removeEventListener("abort", onAbort);
            dispose();
          },
        });
      });
      // Prevent unhandledRejection if `reply` rejects (abort, timeout, SSE drop, or close) before `await reply`.
      reply.catch(() => {});
      const cancelPending = () => {
        const pending = this.ssePending.get(id);
        if (!pending) return;
        this.ssePending.delete(id);
        pending.dispose();
      };
      let res: Response;
      try {
        res = await this.fetchImpl(this.sseEndpoint, {
          method: "POST",
          headers: this.baseHeaders(headersOverride),
          body,
          signal,
        });
      } catch (err) {
        cancelPending();
        throw err;
      }
      cancelBody(res);
      if (!res.ok) {
        cancelPending();
        throw new Error(`HTTP ${res.status} from ${this.name}`);
      }
      return await reply;
    }

    // Streamable HTTP (`type: "http"`)
    const reopens = allowReinit && method !== "initialize";
    // (every request but an opening's own goes with the id `acquireSession` gives it, its retry after a 404 too)
    const { sid: sentSid, gen: sentGen } = method !== "initialize" ? await this.acquireSession(caller) : { sid: this.sessionId ?? "", gen: this.sessionGen };
    let retryAfter404 = false;
    const { signal, dispose } = combineSignals(timeoutMs, caller, this.closeAbort.signal);
    try {
      const headers = this.baseHeaders(headersOverride);
      delete headers["mcp-session-id"];
      if (sentSid) headers["mcp-session-id"] = sentSid;
      const res = await this.fetchImpl(this.cfg.url, {
        method: "POST",
        headers,
        body,
        signal,
      });
      if (res.status >= 200 && res.status < 300) {
        const sid = res.headers.get("mcp-session-id");
        if (sid && !this.closed && sentGen === this.sessionGen) this.sessionId = sid;
      }
      if (res.status === 404 && reopens && sentSid !== "") {
        await res.text().catch(() => "");
        retryAfter404 = true;
      } else if (!res.ok) {
        const snippet = (await res.text().catch(() => "")).slice(0, 300);
        throw new Error(snippet ? `HTTP ${res.status}: ${snippet}` : `HTTP ${res.status}`);
      } else {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("text/event-stream") && res.body) {
          let matched: { result?: unknown; error?: unknown } | null = null;
          await readSseStream(
            res.body,
            (_ev, data) => {
              let msg: any;
              try {
                msg = JSON.parse(data);
              } catch {
                return;
              }
              if (!msg || typeof msg !== "object") return;
              if (msg.method === "notifications/tools/list_changed") {
                this.events.onToolsChanged?.();
                return;
              }
              if (msg.id === id) matched = msg;
            },
            signal,
          );
          if (signal.aborted) throw abortError(signal.reason);
          if (!matched) throw new Error(`no JSON-RPC response for id ${id} in SSE stream`);
          const m = matched as { result?: unknown; error?: { message?: string } };
          if (m.error) throw new Error(typeof m.error?.message === "string" ? m.error.message : JSON.stringify(m.error));
          return m.result;
        }
        const parsed = (await res.json()) as { result?: unknown; error?: { message?: string } };
        if (parsed?.error) throw new Error(typeof parsed.error?.message === "string" ? parsed.error.message : JSON.stringify(parsed.error));
        return parsed?.result;
      }
    } finally {
      dispose();
    }
    if (retryAfter404) {
      await this.waitOpened(this.reopen(sentGen), caller);
      return await this.request(method, params, timeoutMs, caller, false, headersOverride);
    }
    throw new Error("unreachable");
  }

  // The opening a request waits for: the one under way, a new one where the last failed or the session of
  // `expiredGen` was gone, or none. The opening is the connection's, never cancelled by one request's caller.
  private reopen(expiredGen?: number): Promise<void> | null {
    if (this.reinitPromise) return this.reinitPromise;
    if (!this.needsReinit && expiredGen !== this.sessionGen) return null;
    this.sessionGen += 1;
    this.sessionId = null;
    this.needsReinit = true;
    const opening = (async () => {
      try {
        await this.request(
          "initialize",
          { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "still.fail", version: "0.0.0" } },
          HANDSHAKE_TIMEOUT_MS,
          undefined,
          false,
        );
        await this.initialized();
        if (!this.closed) this.needsReinit = false;
      } finally {
        this.reinitPromise = null;
      }
    })();
    // (a failure is each waiting request's to say; with none left waiting it is the next request's to open again)
    opening.catch(() => {});
    this.reinitPromise = opening;
    return opening;
  }

  // The id a request sends and its generation, read at once with no opening under way or due: none goes out bare
  // between an opening and its id (Pion `McpSession::acquire`).
  private async acquireSession(caller?: AbortSignal): Promise<{ sid: string; gen: number }> {
    for (;;) {
      if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
      const opening = this.reopen();
      if (opening === null) return { sid: this.sessionId ?? "", gen: this.sessionGen };
      await this.waitOpened(opening, caller);
    }
  }

  private async waitOpened(opening: Promise<void> | null, caller?: AbortSignal): Promise<void> {
    if (!opening) return;
    if (caller?.aborted) throw abortError(caller.reason);
    if (this.closeAbort.signal.aborted) throw abortError(this.closeAbort.signal.reason);
    const aborted = Promise.withResolvers<never>();
    const onCallerAbort = () => aborted.reject(abortError(caller?.reason));
    const onCloseAbort = () => aborted.reject(abortError(this.closeAbort.signal.reason));
    caller?.addEventListener("abort", onCallerAbort, { once: true });
    this.closeAbort.signal.addEventListener("abort", onCloseAbort, { once: true });
    try {
      await Promise.race([opening, aborted.promise]);
    } finally {
      caller?.removeEventListener("abort", onCallerAbort);
      this.closeAbort.signal.removeEventListener("abort", onCloseAbort);
    }
  }
}

export function createMcpClient(
  name: string,
  cfg: ManagedMcpServerConfig,
  events: McpClientEvents,
  fetchImpl?: FetchLike,
): McpClient {
  return isRemoteConfig(cfg)
    ? new RemoteMcpClient(name, cfg, events, fetchImpl)
    : new StdioMcpClient(name, cfg, events);
}
