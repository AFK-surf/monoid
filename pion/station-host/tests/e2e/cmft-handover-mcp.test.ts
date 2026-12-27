// A Comma (CMFT v2) turn under way handed from one Pion station process to the next by the real launcher
// (cross-engine-harness.ts: native/launcher, SIGUSR2), its agent kept under its runner. Two messages (`src-h1`, then
// `src-h2` steered into the same turn) are in the turn as the station is handed over while Comma's `/mcp` answers its
// handshake slowly. The agent has not read the second one: it waits under the process that took over as it did before,
// and is delivered as the agent asks its model with it. Let go, the same agent process asks the session's own server
// (`/mcp/x/cft`) at once: its tools are listed and called on the first try (the ask parked until the new process's
// handshake is through, never `unknown tool`), the call's `_meta.source_message_ids` names both messages (the turn's
// messages read again as it is taken up), a call Comma answers 404 (its `mcp-session-id` gone) is made again once after
// one new handshake, and the turn's drafts (`working` with its streamed text, then `idle`) and usage reach Comma from
// the process that took over.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, alive, closers, fresh, skip, until } from "./cross-engine-harness.ts";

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

/// Comma: its connect socket (`/v1/connect`, each socket the latest) and the session's Streamable HTTP MCP server
/// (`/mcp`). `initGate` holds each `initialize`'s answer until the test lets it go (`initHeld` says one is held);
/// `fail404At` answers that `tools/call` (counted from 1) 404 once, as Comma does for a session id it no longer has.
class FakeComma {
  server: Server;
  base = "";
  socket: Socket | null = null;
  frames: Json[] = [];
  replies = new Map<string, Json>();
  mcp: { headers: Json; body: Json; status: number; at: number }[] = [];
  initGate: PromiseWithResolvers<void> | null = null;
  initHeld = Promise.withResolvers<void>();
  inits = 0;
  calls = 0;
  fail404At = 0;
  seq = 0;
  constructor() {
    this.server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/mcp") return void res.writeHead(404).end();
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const seen = { headers: req.headers, body, status: 200, at: Date.now() };
        this.mcp.push(seen);
        if (body.id === undefined) { seen.status = 202; return void res.writeHead(202).end(); }
        if (body.method === "tools/call" && ++this.calls === this.fail404At) {
          seen.status = 404;
          return void res.writeHead(404, { "content-type": "text/plain" }).end("session not found");
        }
        const answer = (headers: Record<string, string>, result: Json) => {
          res.writeHead(200, { "content-type": "application/json", ...headers });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        };
        if (body.method === "initialize") {
          const sid = `cft-sid-${++this.inits}`;
          const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "comma", version: "1" } };
          if (this.initGate) {
            this.initHeld.resolve();
            return void this.initGate.promise.then(() => answer({ "mcp-session-id": sid }, result));
          }
          return answer({ "mcp-session-id": sid }, result);
        }
        if (body.method === "tools/list") {
          return answer({}, { tools: [{ name: "reply_to_user", description: "Reply via CFT", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] });
        }
        if (body.method === "tools/call") return answer({}, { content: [{ type: "text", text: `replied: ${body.params?.arguments?.text}` }] });
        answer({}, {});
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.socket = socket;
      socket.on("error", () => {});
      socket.on("end", () => socket.end());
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
      socket.write(wsText(JSON.stringify({ type: "connected", connector_run_id: "run_handover", device_id: "dev_handover", product: "cft" })));
    });
  }
  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    closers.push(() => {
      this.socket?.destroy();
      this.server.closeAllConnections();
      this.server.close();
    });
  }
  async request(method: string, params: Json, detail: () => string): Promise<Json> {
    const id = `handover-${++this.seq}`;
    this.socket!.write(wsText(JSON.stringify({ id, type: "request", method, params })));
    return await until(`Comma's ${method} answered`, () => this.replies.get(id), detail, 20_000);
  }
  notices(method: string, from = 0): Json[] {
    return this.frames.slice(from).filter((f) => f.type === "notification" && f.method === method).map((f) => f.params);
  }
}

/// A Claude Code of the test's on stream-json: each line it is given logged as it comes (`got <n>`). The turn whose
/// prompt says `Turn gated` calls the session's own server once, streams "hello" and spends 100 tokens; waits for
/// `release`; asks its model with what it was given meanwhile, and waits for `read`; then asks again through the same
/// process (a call first, the list, a second call), streams " world", spends 50 more and ends with a state. Others end at
/// once with a state.
const AGENT = (node: string, out: string) => `#!${node}
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
if (!process.argv.includes("-p")) process.exit(0);
const OUT = ${JSON.stringify(out)};
const log = (o) => fs.appendFileSync(path.join(OUT, "agent.jsonl"), JSON.stringify({ pid: process.pid, at: Date.now(), ...o }) + "\\n");
let cfg = "", sid = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfg = process.argv[i + 1];
  if (process.argv[i] === "--session-id" || process.argv[i] === "--resume") sid = process.argv[i + 1];
}
if (!sid) sid = "rs_handover";
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
function waitFile(target) {
  return new Promise((resolve) => {
    if (fs.existsSync(target)) return resolve();
    const w = fs.watch(path.dirname(target), () => { if (fs.existsSync(target)) { w.close(); resolve(); } });
    if (fs.existsSync(target)) { w.close(); resolve(); }
  });
}
async function rpc(srv, auth, method, params) {
  try {
    const r = await fetch(srv.url, { method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const text = await r.text();
    try { return { status: r.status, ...JSON.parse(text) }; } catch { return { status: r.status, text }; }
  } catch (e) {
    return { failed: String(e) };
  }
}
function usage(n, input) {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || "", ".claude"), "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const rec = { type: "assistant", uuid: "u-handover-" + n, timestamp: new Date().toISOString(), sessionId: sid,
    message: { id: "msg-handover-" + n, model: "claude-sonnet-4-5", role: "assistant", usage: { input_tokens: input, output_tokens: 20, cache_read_input_tokens: 6, cache_creation_input_tokens: 3 } } };
  fs.appendFileSync(path.join(dir, sid + ".jsonl"), JSON.stringify(rec) + "\\n");
}
async function turn(srv, cft, auth, line) {
  say({ type: "system", subtype: "init", session_id: sid });
  // (as Claude Code says it asks its model, which is how the station knows a message it was given is read)
  say({ type: "system", subtype: "status", status: "requesting" });
  if (line.includes("Turn gated")) {
    const before = cft ? await rpc(cft, auth, "tools/call", { name: "reply_to_user", arguments: { text: "before handover" } }) : null;
    say({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } } });
    say({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    usage(1, 100);
    log({ gated: true, before });
    await waitFile(path.join(OUT, "release"));
    say({ type: "system", subtype: "status", status: "requesting" });
    await waitFile(path.join(OUT, "read"));
    log({ asking: true });
    const first = cft ? await rpc(cft, auth, "tools/call", { name: "reply_to_user", arguments: { text: "first after handover" } }) : null;
    const listed = cft ? await rpc(cft, auth, "tools/list", {}) : null;
    const second = cft ? await rpc(cft, auth, "tools/call", { name: "reply_to_user", arguments: { text: "second after 404" } }) : null;
    log({ listed, first, second });
    // (a text block of its own after the handover)
    say({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } });
    say({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " world" } } });
    say({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
    say({ type: "assistant", message: { id: "m-handover", role: "assistant", content: [{ type: "text", text: "hello world" }] }, session_id: sid });
    usage(2, 50);
  }
  await rpc(srv, auth, "tools/call", { name: "chat_state", arguments: { kind: "all_done", done: "answered through Comma's own tool" } });
  say({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "ok" });
}
async function main() {
  const c = cfg.trim().startsWith("{") ? JSON.parse(cfg) : JSON.parse(fs.readFileSync(cfg, "utf8"));
  const srv = c.mcpServers.stillfail;
  const cft = c.mcpServers["sf-cft"] || null;
  const auth = String(srv.headers.Authorization || srv.headers.authorization).replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
  if (!process.argv.includes("--input-format")) {
    await turn(srv, cft, auth, process.argv.slice(2).join("\\n"));
    process.exit(0);
  }
  const lines = [];
  let wake = null, ended = false, got = 0;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg && msg.type === "control_request") return;
    log({ got: ++got, line: line.slice(0, 2000) });
    lines.push(line);
    if (wake) { const w = wake; wake = null; w(); }
  });
  rl.on("close", () => { ended = true; if (wake) { const w = wake; wake = null; w(); } });
  for (;;) {
    if (lines.length === 0) {
      if (ended) break;
      await new Promise((r) => (wake = r));
      continue;
    }
    await turn(srv, cft, auth, lines.shift());
  }
  process.exit(0);
}
main().catch((e) => { log({ error: String(e && e.stack || e) }); process.exit(1); });
`;

test("a CMFT turn under way handed over between Pion processes: its MCP asks parked through the next process's handshake, both messages' provenance kept, a 404 session opened again once, its stream, tool calls and usage gone on with and told by the next process", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  try {
    const comma = new FakeComma();
    await comma.start();
    await twins.start([]);
    const s = await twins.station("pion", { later: true });
    const out = fresh("cmft-out");
    writeFileSync(join(s.bin, "claude"), AGENT(process.execPath, out), { mode: 0o755 });
    const config = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
    config.profiles = config.profiles.map((p: Json) => ({ ...p, runtimes: ["claude"], models: ["claude-opus-5-5"], enabled: true }));
    config.connects = [{
      id: "cm", kind: "comma", enabled: true,
      bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["cc"] },
      comma: { server: comma.base, token: "salix_conn_handover" },
    }];
    writeFileSync(join(s.data, "config.json"), JSON.stringify(config));
    await twins.launch(s);

    const agent = (): Json[] => (existsSync(join(out, "agent.jsonl")) ? readFileSync(join(out, "agent.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
    const detail = () => `${s.tail()}\nagent: ${JSON.stringify(agent()).slice(-3000)}\nmcp: ${JSON.stringify(comma.mcp.map((m) => [m.body.method, m.status, m.headers["mcp-session-id"] ?? ""]))}`;
    await until("the connect's metadata", () => comma.frames.some((f) => f.type === "metadata"), detail, 30_000, s.exited);

    const threadKey = "cmft:worker:proj-h:agent-h";
    const chatKey = `channel:c:cm:${threadKey}`;
    const session_mcp = { cft: { type: "http", url: `${comma.base}/mcp`, auth: "bearer", token: "bearer_handover" } };
    const meta = (src: string) => ({ project_id: "proj-h", agent_id: "agent-h", cft_session_id: "cft-h", source_message_id: src });

    // 1. The first message starts the turn, held in the agent; the second is steered into it.
    const r1 = await comma.request("cmft.dispatch", { id: "msg-h1", thread_key: threadKey, title: "Worker H", sender: "lin@example.com", text: "Turn gated", metadata: meta("src-h1"), session_mcp }, detail);
    assert.deepEqual(r1.result, { ok: true, chat_key: chatKey }, JSON.stringify(r1));
    await until("the turn held in the agent", () => agent().some((l) => l.gated), detail, 60_000, s.exited);
    const r2 = await comma.request("cmft.dispatch", { id: "msg-h2", thread_key: threadKey, text: "Steered into the held turn", metadata: meta("src-h2"), session_mcp }, detail);
    assert.deepEqual(r2.result, { ok: true, chat_key: chatKey }, JSON.stringify(r2));
    await until("the second message given to the same agent", () => agent().some((l) => l.got === 2), detail, 30_000, s.exited);
    const gated = agent().find((l) => l.gated)!;
    const agentPid = gated.pid;
    assert.equal(gated.before?.result?.content?.[0]?.text, "replied: before handover", JSON.stringify(gated.before));
    assert.equal(comma.mcp.filter((m) => m.body.method === "initialize").length, 1, "one handshake before the handover");
    const steeredAt = () => {
      const db = s.db();
      try {
        return (db.prepare("SELECT d.delivered_at AS at FROM deliveries d JOIN entries e ON e.thread = d.thread AND e.n = d.n WHERE d.session = ? AND e.text = ?").get(chatKey, "Steered into the held turn") as { at: number | null }).at;
      } finally {
        db.close();
      }
    };
    assert.equal(steeredAt(), null, "the agent has yet to read the second message");

    // 2. Handed over with Comma's next handshake held; the second `tools/call` after it answered 404.
    comma.initGate = Promise.withResolvers<void>();
    comma.fail404At = comma.calls + 2;
    const before = s.takenOver().at(-1)!;
    const seen = s.takenOver().length;
    const framesBefore = comma.frames.length;
    const mcpBefore = comma.mcp.length;
    Twins.layOut(s.app, "pion");
    s.child.kill("SIGUSR2");
    await until("the next process took over", () => s.takenOver()[seen], detail, 60_000, s.exited);
    await until("the process before gone", () => !alive(before), detail, 30_000, s.exited);
    assert.ok(alive(agentPid), "the agent process lives on under its runner");
    // (the next process's own socket to Comma up before the turn goes on, so what it streams is seen: a `working` draft
    // queued while none is up gives way to the turn's `idle`, which is kept: comma_notices_test.pion)
    await until("the next process's connect socket, and its handshake held", () => comma.frames.slice(framesBefore).some((f) => f.type === "metadata") && comma.initHeld.promise.then(() => true), detail, 60_000, s.exited);

    // 3. Let go, it reads the second message, and the same process asks the session's own server at once, while the next
    // process's handshake is held: its asks wait for it (none reaches Comma before), then are answered on the first try.
    assert.equal(steeredAt(), null, "handed over, the second message waits as it did");
    writeFileSync(join(out, "release"), "go");
    await until("the second message delivered as the agent reads it", steeredAt, detail, 30_000, s.exited);
    writeFileSync(join(out, "read"), "go");
    await until("the agent asking", () => agent().some((l) => l.asking), detail, 30_000, s.exited);
    assert.ok(!comma.mcp.slice(mcpBefore).some((m) => m.body.method === "tools/list" || m.body.method === "tools/call"), "nothing asked of Comma before the handshake ends");
    comma.initGate.resolve();
    comma.initGate = null;
    const asked = await until("the agent's asks after the handover", () => agent().find((l) => l.listed !== undefined), detail, 60_000, s.exited);
    assert.equal(asked.pid, agentPid, "the turn goes on in the same agent process");
    const listedNames = (asked.listed?.result?.tools ?? []).map((t: Json) => t.name);
    assert.deepEqual(listedNames, ["reply_to_user"], `listed on the first try: ${JSON.stringify(asked.listed)}`);
    for (const [name, res, text] of [["first", asked.first, "replied: first after handover"], ["second", asked.second, "replied: second after 404"]] as const) {
      assert.ok(!JSON.stringify(res).includes("unknown tool"), `${name} call: no unknown tool: ${JSON.stringify(res)}`);
      assert.equal(res?.result?.isError ?? false, false, `${name} call: ${JSON.stringify(res)}`);
      assert.equal(res?.result?.content?.[0]?.text, text, `${name} call: ${JSON.stringify(res)}`);
    }

    const after = comma.mcp.slice(mcpBefore);
    const order = after.map((m) => `${m.body.method}:${m.status}`);
    const inits = after.filter((m) => m.body.method === "initialize");
    assert.equal(inits.length, 2, `a handshake by the next process and one after the 404, no more: ${order.join(", ")}`);
    const calls = after.filter((m) => m.body.method === "tools/call");
    assert.equal(calls.length, 3, `the first call, the 404 and its one retry: ${order.join(", ")}`);
    assert.deepEqual(calls.map((m) => m.status), [200, 404, 200], order.join(", "));
    const firstInitAt = after.indexOf(inits[0]!);
    assert.ok(firstInitAt < after.indexOf(calls[0]!), `the call waited for the handshake: ${order.join(", ")}`);
    const expired = calls[1]!.headers["mcp-session-id"];
    const retried = calls[2]!.headers["mcp-session-id"];
    assert.ok(expired && retried && expired !== retried, `retried under the new session id (${expired} → ${retried})`);
    const reinit = after.indexOf(inits.at(-1)!);
    assert.ok(after.indexOf(calls[1]!) < reinit && reinit < after.indexOf(calls[2]!), `one handshake between the 404 and the retry: ${order.join(", ")}`);
    for (const c of calls) {
      assert.deepEqual(c.body.params?._meta?.source_message_ids, ["src-h1", "src-h2"], `both messages of the turn: ${JSON.stringify(c.body.params?._meta)}`);
      assert.equal(c.headers.authorization, "Bearer bearer_handover");
    }

    // 4. The turn's drafts and usage told by the process that took over.
    await until("the taken-over turn's idle draft", () => comma.notices("cmft.draft", framesBefore).some((d) => d.thread_key === threadKey && d.status === "idle"), detail, 60_000, s.exited);
    const drafts = comma.notices("cmft.draft", framesBefore).filter((d) => d.thread_key === threadKey);
    assert.ok(drafts.some((d) => d.status === "working" && String(d.preview ?? "").includes("world")), `the next process streams what the turn says after the handover: ${JSON.stringify(drafts)}`);
    const usage = await until("the taken-over turn's usage", () => comma.notices("cmft.usage", framesBefore).find((u) => u.chat_key === chatKey && u.input_tokens > 0), detail, 60_000, s.exited);
    assert.equal(usage.thread_key, threadKey);
    assert.ok(usage.input_tokens >= 50 && usage.tool_calls >= 2, `what the turn spent and called after the handover: ${JSON.stringify(usage)}`);
    assert.equal(comma.notices("cmft.usage").filter((u) => u.chat_key === chatKey).length, 1, "reported once");
  } finally {
    await twins.stop();
  }
});
