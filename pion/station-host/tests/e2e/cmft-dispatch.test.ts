// CMFT v2 on the real host (comma/cmft.ts): a Comma `/v1/connect` socket advertises `cmft_v2`; Cue's `cmft.dispatch`
// makes a host-isolated session on the connect's bind, its own MCP server (Comma's, on the connect's origin) mounted
// before its turn; the agent is told that server's tools and none of the host's chat tools, its call carries the
// message's provenance (`_meta`), and Comma is told the turn's drafts and usage. A frame sent again changes nothing; a
// server on another origin is refused.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

type Json = any;

function wsText(text: string): Buffer {
  const p = Buffer.from(text, "utf8");
  if (p.length < 126) return Buffer.concat([Buffer.from([0x81, p.length]), p]);
  const h = Buffer.alloc(p.length < 65536 ? 4 : 10);
  h[0] = 0x81;
  if (p.length < 65536) { h[1] = 126; h.writeUInt16BE(p.length, 2); } else { h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([h, p]);
}

function wsFrames(buf: Buffer): { frames: { op: number; payload: Buffer }[]; rest: Buffer } {
  const frames: { op: number; payload: Buffer }[] = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const op = buf[off]! & 0x0f, masked = (buf[off + 1]! & 0x80) !== 0;
    let len = buf[off + 1]! & 0x7f, hl = 2;
    if (len === 126) { if (off + 4 > buf.length) break; len = buf.readUInt16BE(off + 2); hl = 4; }
    else if (len === 127) { if (off + 10 > buf.length) break; len = Number(buf.readBigUInt64BE(off + 2)); hl = 10; }
    const ml = masked ? 4 : 0;
    if (off + hl + ml + len > buf.length) break;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = masked ? buf[off + hl + 4 + i]! ^ buf[off + hl + (i % 4)]! : buf[off + hl + i]!;
    frames.push({ op, payload });
    off += hl + ml + len;
  }
  return { frames, rest: buf.subarray(off) };
}

async function waitFor<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// Comma: its `/v1/connect` socket and, on the same origin, the session's MCP server (`/mcp`).
class FakeComma {
  server: Server;
  base = "";
  socket: Socket | null = null;
  frames: Json[] = [];
  replies = new Map<string, Json>();
  mcp: { headers: Json; body: Json }[] = [];
  seq = 0;
  constructor() {
    this.server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/mcp") return void res.writeHead(404).end();
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        this.mcp.push({ headers: req.headers, body });
        if (body.id === undefined) return void res.writeHead(202).end();
        const result =
          body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "comma", version: "1" } }
          : body.method === "tools/list" ? { tools: [{ name: "reply_to_user", description: "Reply via CFT", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
          : body.method === "tools/call" ? { content: [{ type: "text", text: `replied: ${body.params?.arguments?.text}` }] }
          : {};
        // (Streamable HTTP: a session id given, and the answer as an event stream)
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "mcp-sess-1" });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.socket = socket;
      socket.on("error", () => {});
      let buf = Buffer.from(head);
      socket.on("data", (chunk) => {
        const d = wsFrames(Buffer.concat([buf, chunk]));
        buf = d.rest;
        for (const fr of d.frames) {
          if (fr.op !== 1) continue;
          const f = JSON.parse(fr.payload.toString());
          this.frames.push(f);
          if (f.type === "request") socket.write(wsText(JSON.stringify({ id: f.id, type: "response", result: {} })));
          if (f.type === "response" || f.type === "error") this.replies.set(String(f.id), f);
        }
      });
      socket.write(wsText(JSON.stringify({ type: "connected", connector_run_id: "run_1", device_id: "dev_1", product: "cft" })));
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async request(method: string, params: Json): Promise<Json> {
    const id = `cue-${++this.seq}`;
    this.socket!.write(wsText(JSON.stringify({ id, type: "request", method, params })));
    return await waitFor(`reply ${method}`, () => this.replies.get(id));
  }
  notices(method: string): Json[] {
    return this.frames.filter((f) => f.type === "notification" && f.method === method).map((f) => f.params);
  }
}

// An agent that lists its tools, answers through the session's own one, and ends its turn.
const AGENT = (said: string) => `#!/usr/bin/env node
const fs = require("node:fs");
if (!process.argv.includes("-p")) process.exit(0);
let cfg = "";
for (let i = 0; i < process.argv.length - 1; i++) if (process.argv[i] === "--mcp-config") cfg = process.argv[i + 1];
// (its instructions as given: in argv, or in a file argv names)
const prompt = process.argv.slice(2).map((a) => { try { return a + "\\n" + fs.readFileSync(a, "utf8"); } catch { return a; } }).join("\\n");
async function rpc(srv, auth, method, params) {
  const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()).result;
}
async function main() {
  const c = cfg.trim().startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8"));
  const srv = c.mcpServers.stillfail;
  const auth = String(srv.headers.Authorization || srv.headers.authorization).replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  const listed = await rpc(srv, auth, "tools/list", {});
  const names = listed.tools.map((t) => t.name);
  const called = await rpc(srv, auth, "tools/call", { name: "cft__reply_to_user", arguments: { text: "hi Ada" } });
  const posted = await rpc(srv, auth, "tools/call", { name: "chat_post", arguments: { to: "x", text: "no" } }).catch(() => null);
  fs.writeFileSync(${JSON.stringify(said)}, JSON.stringify({ names, called, owner: prompt.includes("OWNER_CONTRACT"), memory: prompt.includes("HOST_MEMORY_RULE") }));
  await rpc(srv, auth, "tools/call", { name: "chat_state", arguments: { kind: "all_done", done: "answered" } });
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
}
setTimeout(() => main().then(() => process.exit(0)), 50);
`;

test("Cue's cmft.dispatch runs a host-isolated session on the connect's bind with its own MCP server, told back as drafts and usage", { timeout: 120_000 }, async () => {
  const bin = resolve(process.env.STILLFAIL_MB_STATION_BIN || process.env.STILLFAIL_HOST_BIN || "/tmp/stillfail-station-host");
  assert.ok(existsSync(bin), `no host at ${bin}`);
  const dir = mkdtempSync(join(tmpdir(), "pion-cmft-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "bin");
  const said = join(dir, "said.json");
  for (const d of [join(data, "mesh"), join(data, "agent"), fakeBin, join(dir, "claude-home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(data, "agent", "MEMORY.md"), "# host\n- HOST_MEMORY_RULE\n");
  writeFileSync(join(fakeBin, "claude"), AGENT(said));
  chmodSync(join(fakeBin, "claude"), 0o755);
  const comma = new FakeComma();
  await comma.start();
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ workspace: "ws_1", workspace_name: "Alpha", station: "st_1", name: "box-1", peers: [] }));
  writeFileSync(join(data, "config.json"), JSON.stringify({
    profiles: [{ id: "cc", runtime: "claude", home: join(dir, "claude-home"), models: ["claude-sonnet-4-5"], enabled: true }],
    connects: [{ id: "cm", kind: "comma", enabled: true, bind: { runtime: "claude" }, comma: { server: comma.base, token: "salix_conn_t" } }],
  }));
  let err = "";
  const host: ChildProcess = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, STILLFAIL_NO_BROWSER: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  host.stderr!.on("data", (d) => { err += String(d); });
  try {
    const meta = await waitFor("metadata", () => comma.frames.find((f) => f.type === "metadata"));
    assert.deepEqual([meta.capabilities.cmft_v2, meta.capabilities.session_scoped_mcp], [1, 1]);
    const frame = {
      id: "m1", thread_key: "cmft:router:t1", title: "T1", sender: "Ada", text: "hello there",
      system_instructions: "OWNER_CONTRACT: answer through reply_to_user", context_rev: 7,
      metadata: { project_id: "p1", agent_id: "a1", cft_session_id: "s1", role: "router", conversation_id: "cv1", source_message_id: "sm1" },
      session_mcp: { cft: { type: "http", url: `${comma.base}/mcp`, auth: "bearer", token: "tok-1" } },
    };
    const key = "channel:c:cm:cmft:router:t1";
    const first = await comma.request("cmft.dispatch", frame);
    assert.deepEqual(first, { id: "cue-1", type: "response", result: { ok: true, chat_key: key } }, err);
    const turn = await waitFor("the agent's turn", () => (existsSync(said) ? JSON.parse(readFileSync(said, "utf8")) : null), 30_000);
    // Told the session's own tool and none of the host's chat tools; its owner's contract and no host memory.
    assert.ok(turn.names.includes("cft__reply_to_user"), JSON.stringify(turn.names));
    assert.ok(!turn.names.includes("chat_post") && turn.names.includes("chat_state"), JSON.stringify(turn.names));
    assert.deepEqual([turn.owner, turn.memory], [true, false]);
    assert.equal(turn.called.content[0].text, "replied: hi Ada");
    // Comma's server: bearer token, its session id kept, the call's provenance.
    const init = comma.mcp.find((m) => m.body.method === "initialize")!;
    assert.equal(init.headers.authorization, "Bearer tok-1", JSON.stringify(comma.mcp.map((m) => m.headers)));
    const call = comma.mcp.find((m) => m.body.method === "tools/call")!;
    assert.equal(call.headers["mcp-session-id"], "mcp-sess-1");
    assert.deepEqual(call.body.params.name, "reply_to_user");
    assert.deepEqual(call.body.params._meta, { thread_key: "cmft:router:t1", source_message_ids: ["sm1"], metadata: frame.metadata });
    // Drafts and the turn's usage on the connect's socket.
    const usage = await waitFor("cmft.usage", () => comma.notices("cmft.usage")[0]);
    assert.equal(usage.chat_key, key);
    assert.deepEqual([usage.thread_key, usage.project_id, usage.agent_id, usage.cft_session_id, usage.role, usage.runtime, usage.tool_calls], ["cmft:router:t1", "p1", "a1", "s1", "router", "claude", 1]);
    assert.match(usage.id, /^channel:c:cm:cmft:router:t1:1:\d+$/);
    const drafts = comma.notices("cmft.draft");
    assert.equal(drafts[0].status, "working");
    assert.equal(drafts.at(-1).status, "idle");
    assert.equal(drafts[0].conversation_id, "cv1");
    // The store: Cue's session row, the message as people read it, Cue's frame once.
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const cc = db.prepare("SELECT outbound_mode, context_rev, system_instructions, transport, connect_id, meta_json FROM cloud_channel_sessions WHERE chat_key=?").get(key) as Json;
    assert.deepEqual([cc.outbound_mode, cc.context_rev, cc.transport, cc.connect_id], ["mcp_only", 7, "connect", "cm"]);
    assert.match(cc.meta_json, /"_applied_target_sig":"\[\\"claude\\",\\"\\",\\"\\",\[\]\]"/);
    const s = db.prepare("SELECT connect, runtime, profile, ws FROM sessions WHERE key=?").get(key) as Json;
    assert.deepEqual([s.connect, s.runtime, s.profile, s.ws], ["channel", "claude", "cc", "ws_1"]);
    db.close();
    // Sent again: answered the same, nothing new.
    const again = await comma.request("cmft.dispatch", frame);
    assert.deepEqual(again.result, { ok: true, chat_key: key });
    const db2 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    assert.equal((db2.prepare("SELECT COUNT(*) n FROM cloud_channel_inbound").get() as Json).n, 1);
    db2.close();
    // A server off the connect's origin is refused before anything is kept.
    const evil = await comma.request("cmft.dispatch", { ...frame, id: "m2", session_mcp: { cft: { type: "http", url: "https://evil.example/mcp", auth: "bearer", token: "t" } } });
    assert.deepEqual([evil.type, evil.error], ["error", "session_mcp 'cft' URL origin must strictly match the connect server origin"]);
  } finally {
    host.kill("SIGTERM");
    await new Promise((r) => host.once("exit", r));
    comma.socket?.destroy();
    comma.server.closeAllConnections();
    comma.server.close();
    // (a stopping host leaves its agents' runners for the next to take up: what it left ended by what their files say)
    const runners = join(data, "run", "runners");
    for (const f of existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (typeof info.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        if (typeof info.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
