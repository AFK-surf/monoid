// End-to-end protocol parity tests for the pure-Pion Comma real-time WS worker
// (`stillfail-station-host`) against a fake Comma WS server, mirroring `station/test/comma.test.ts`.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";

const binary = mbStationBinary();
const skip =
  binary === null
    ? "stillfail-station-host binary is not built here"
    : process.platform === "win32"
      ? "Unix sockets required"
      : false;

const dirs: string[] = [];
const fresh = (tag: string) => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `sfcw-${tag}-`));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function nodeThreadTsOf(task: string): string {
  const h = createHash("sha256").update(task).digest();
  return `${h.readUInt32BE(0)}.${String(h.readUInt32BE(4) % 1_000_000).padStart(6, "0")}`;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

interface FakeCommaServer {
  url: string;
  connections: Array<{ ws: WebSocket; url: string; headers: IncomingMessage["headers"] }>;
  metadata: Array<Record<string, unknown>>;
  heartbeats: number;
  hellos: Array<Record<string, unknown>>;
  posts: Array<Record<string, unknown>>;
  onPost: ((params: Record<string, unknown>, askStation: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>) | null;
  ask: (method: string, params: Record<string, unknown>) => Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: string }>;
  close: () => Promise<void>;
}

async function startFakeComma(): Promise<FakeCommaServer> {
  const server = httpServer((_, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  let nextReq = 1;
  const pending = new Map<string, (r: { ok: true; result: Record<string, unknown> } | { ok: false; error: string }) => void>();

  const state: FakeCommaServer = {
    url: "",
    connections: [],
    metadata: [],
    heartbeats: 0,
    hellos: [],
    posts: [],
    onPost: null,
    ask(method, params) {
      const conn = state.connections[state.connections.length - 1];
      if (!conn || conn.ws.readyState !== 1) return Promise.reject(new Error("no active comma ws"));
      const id = `srv-${nextReq++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`station did not answer ${method} within 10s`));
        }, 10_000);
        pending.set(id, (res) => {
          clearTimeout(timer);
          resolve(res);
        });
        conn.ws.send(JSON.stringify({ type: "request", id, method, params }));
      });
    },
    async close() {
      for (const c of state.connections) {
        try { c.ws.terminate(); } catch {}
      }
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
    },
  };

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.connections.push({ ws, url: req.url ?? "", headers: req.headers });
      ws.send(JSON.stringify({ type: "connected", product: "comma", tenant_name: "acme", group_name: "eng" }));
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "metadata") {
          state.metadata.push(msg);
          return;
        }
        if (msg.type === "heartbeat") {
          state.heartbeats++;
          return;
        }
        if (msg.type === "response" || msg.type === "error") {
          const cb = pending.get(String(msg.id ?? ""));
          if (cb) {
            pending.delete(String(msg.id ?? ""));
            if (msg.type === "response") cb({ ok: true, result: (msg.result as Record<string, unknown>) ?? {} });
            else cb({ ok: false, error: String(msg.error ?? "error") });
          }
          return;
        }
        if (msg.type === "request") {
          const id = String(msg.id ?? "");
          const method = String(msg.method ?? "");
          const params = (msg.params as Record<string, unknown>) ?? {};
          if (method === "task.hello") {
            state.hellos.push(params);
            ws.send(JSON.stringify({ type: "response", id, result: {} }));
            return;
          }
          if (method === "task.post") {
            state.posts.push(params);
            try {
              const res = state.onPost
                ? await state.onPost(params, async (m, p) => {
                    const ans = await state.ask(m, p);
                    if (!ans.ok) throw new Error(ans.error);
                    return ans.result;
                  })
                : { seq: 10 + state.posts.length };
              ws.send(JSON.stringify({ type: "response", id, result: res }));
            } catch (err) {
              ws.send(JSON.stringify({ type: "error", id, error: err instanceof Error ? err.message : String(err) }));
            }
            return;
          }
          ws.send(JSON.stringify({ type: "error", id, error: `unexpected method ${method}` }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;
  return state;
}

interface StartedHost {
  data: string;
  mcpPort: number;
  apiPort: number;
  proc: ChildProcess;
  stop: () => Promise<void>;
}

async function startHost(data: string): Promise<StartedHost> {
  const proc = spawn(binary!, ["run", "--data", data], {
    env: {
      ...process.env,
      STILLFAIL_LOCAL_ADMIN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr?.on("data", (d) => { stderr += d.toString(); });
  const portsFile = join(data, "run", "ports.json");
  const mcpFile = join(data, "run", "mcp.json");
  const ports = await waitFor(() => {
    if (proc.exitCode !== null) throw new Error(`station exited early (${proc.exitCode}): ${stderr}`);
    if (!existsSync(portsFile) || !existsSync(mcpFile)) return null;
    try {
      const p = JSON.parse(readFileSync(portsFile, "utf8")) as { admin?: number };
      const m = JSON.parse(readFileSync(mcpFile, "utf8")) as { port?: number };
      return p.admin && m.port ? { api: p.admin, mcp: m.port } : null;
    } catch {
      return null;
    }
  }, 15_000);
  return {
    data,
    mcpPort: ports.mcp!,
    apiPort: ports.api!,
    proc,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {}; resolve(); }, 4000);
          proc.once("exit", () => { clearTimeout(t); resolve(); });
        });
      }
    },
  };
}

test("Comma worker 1:1 protocol parity: handshake, capabilities, invite/put/dedup, MCP card+file post, reconnect hello, leave/gone, disable", { skip, timeout: 45_000 }, async () => {
  const data = fresh("parity");
  const fake = await startFakeComma();
  const cfgPath = join(data, "config.json");
  const baseConfig = {
    profiles: [
      { id: "cc", runtime: "claude", model: "claude-sonnet-4-6" },
      { id: "cx", runtime: "codex", model: "gpt-5.4" },
    ],
    connects: [
      {
        id: "cm",
        name: "Comma Box",
        kind: "comma",
        enabled: true,
        workspace: "ws-comma-1",
        createdBy: { id: "ada@example.test" },
        bind: { runtime: "claude", profile: "cc" },
        comma: { server: fake.url, token: "cm_secret_token" },
      },
    ],
  };
  writeFileSync(cfgPath, JSON.stringify(baseConfig, null, 2));
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
    origin: "http://127.0.0.1:1",
    station: "0".repeat(64),
    workspace: "ws-comma-1",
    workspace_name: "Test WS",
    name: "Comma Box",
    relay_url: "",
    relay_urls: [],
    grant_keys: null,
    peers: [],
    revocations: [],
  }));

  const host = await startHost(data);
  try {
    // 1. Handshake, headers, metadata capabilities, initial task.hello, heartbeat, unknown method refusal
    await waitFor(() => fake.metadata.length >= 1 && fake.hellos.length >= 1);
    const conn0 = fake.connections[0]!;
    assert.match(conn0.url, /^\/v1\/connect\?/);
    assert.ok(conn0.url.includes("stillfail_workspace=ws-comma-1"), `expected workspace in url: ${conn0.url}`);
    assert.equal(conn0.headers.authorization, "Bearer cm_secret_token");
    assert.ok(typeof conn0.headers["x-salix-connector-instance-id"] === "string" && conn0.headers["x-salix-connector-instance-id"].length > 0);

    const caps = (fake.metadata[0]!.capabilities ?? {}) as Record<string, unknown>;
    assert.equal(caps.tasks, 2);
    assert.equal(caps.comma_memory, 2);
    assert.equal(caps.execution_boundary, "stillfail-connect");
    assert.equal(caps.stillfail_owner_email, "ada@example.test");
    assert.equal(caps.stillfail_workspace, "ws-comma-1");
    assert.deepEqual(caps.task_models, { claude: ["claude-sonnet-4-6"], codex: ["gpt-5.4"] });
    assert.deepEqual(fake.hellos[0], { tasks: [] });

    // Heartbeat echo
    conn0.ws.send(JSON.stringify({ type: "heartbeat" }));
    await waitFor(() => fake.heartbeats >= 1);

    // Unknown method refusal
    const execAns = await fake.ask("exec", { cmd: "id" });
    assert.equal(execAns.ok, false);
    if (!execAns.ok) assert.match(execAns.error, /exec is not something a still\.fail station does/);

    // 2. task.invite: unsupported runtime & replace rejected; valid invite returns exact Node session key
    const badRt = await fake.ask("task.invite", {
      task: "task-bad-rt",
      start: { requester: "ada@example.test", title: "Bad", runtime: "grok" },
    });
    assert.equal(badRt.ok, false);
    if (!badRt.ok) assert.match(badRt.error, /grok/);

    const badReplace = await fake.ask("task.invite", {
      task: "task-1",
      replace: true,
      start: { requester: "ada@example.test", title: "Replace" },
    });
    assert.equal(badReplace.ok, false);

    const expectedTs = nodeThreadTsOf("task-1");
    const inv = await fake.ask("task.invite", {
      task: "task-1",
      answered: 1,
      start: { requester: "ada@example.test", title: "Ship feature", runtime: "codex", model: "unknown-model-xyz", memory: "prefer small diffs" },
      links: [{ title: "Spec", url: "https://example.test/spec" }],
    });
    assert.equal(inv.ok, true);
    if (inv.ok) {
      assert.equal(inv.result.session, `cm:TASK:${expectedTs}`);
      assert.equal(inv.result.thread, `TASK/${expectedTs}`);
    }

    // 3. task.put: out-of-order, own-session echo & seq <= answered skipped; unknown model falls back to null
    const put1 = await fake.ask("task.put", {
      task: "task-1",
      messages: [
        { seq: 3, text: "please check logs", author: { kind: "person", id: "ada@example.test" } },
        { seq: 2, text: "own echo", author: { kind: "agent", id: "bot", session: `cm:TASK:${expectedTs}` } },
        { seq: 1, text: "already answered", author: { kind: "person", id: "ada@example.test" } },
      ],
    });
    assert.equal(put1.ok, true);
    if (put1.ok) assert.equal(put1.result.through, 3);

    // Inspect SQLite and comma-tasks.json single source of truth
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    const sessRow = db.prepare("SELECT key, runtime, model, token FROM sessions WHERE key = ?").get(`cm:TASK:${expectedTs}`) as { key: string; runtime: string; model: string | null; token: string } | undefined;
    if (!sessRow) throw new Error("session row created");
    assert.equal(sessRow.runtime, "codex");
    assert.equal(sessRow.model, null, "unknown requested model falls back to runtime default");
    const entries = db.prepare("SELECT ts, author, text FROM entries e JOIN threads t ON t.id = e.thread WHERE t.surface = 'comma:cm' AND t.thread_ts = ? AND e.author_kind != 'station' ORDER BY e.n").all(expectedTs) as Array<{ ts: string; author: string; text: string }>;
    assert.equal(entries.length, 1, "only seq 3 inserted (seq 1 <= answered and seq 2 own-session skipped)");
    assert.equal(entries[0]!.ts, "3.000000");
    assert.equal(entries[0]!.text, "please check logs");
    db.close();

    const tasksDisk = JSON.parse(readFileSync(join(data, "comma-tasks.json"), "utf8")) as Record<string, Record<string, { fetched: number; answered: number }>>;
    assert.equal(tasksDisk.cm!["task-1"]!.fetched, 3);
    assert.equal(tasksDisk.cm!["task-1"]!.answered, 1);

    // task.status
    const st1 = await fake.ask("task.status", { task: "task-1" });
    assert.equal(st1.ok, true);
    if (st1.ok) {
      assert.equal(st1.result.state, "idle");
      assert.equal(typeof st1.result.pending, "number");
    }
    const stUnknown = await fake.ask("task.status", { task: "no-such-task" });
    assert.equal(stUnknown.ok, true);
    if (stUnknown.ok) assert.equal(stUnknown.result.state, "gone");

    // 4. Outbound MCP chat_post with options card + attachment -> task.post + task.posted_file
    const attachPath = join(data, "report.txt");
    const attachContent = "comma-attachment-payload-12345";
    writeFileSync(attachPath, attachContent);
    let fetchedFileBytes = "";
    fake.onPost = async (params, askStation) => {
      const files = params.files as Array<{ index: number; name: string; size: number }>;
      assert.equal(files.length, 1);
      assert.equal(files[0]!.name, "report.txt");
      assert.equal(files[0]!.size, attachContent.length);
      const chunkRes = await askStation("task.posted_file", {
        key: String(params.key),
        task: String(params.task),
        index: 0,
        offset: 0,
      });
      fetchedFileBytes = Buffer.from(String(chunkRes.data ?? ""), "base64").toString("utf8");
      return { seq: 11 };
    };

    const mcpResp = await fetch(`http://127.0.0.1:${host.mcpPort}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sessRow.token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "chat_post",
          arguments: {
            to: `TASK/${expectedTs}`,
            text: "Ready to deploy?",
            files: [attachPath],
            card: {
              type: "options",
              assignee: "ada@example.test",
              options: [
                { label: "Deploy now", detail: "Push to prod", recommended: true },
                { label: "Hold" },
              ],
            },
          },
        },
      }),
    });
    assert.equal(mcpResp.status, 200);
    const mcpJson = (await mcpResp.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    assert.notEqual(mcpJson.result?.isError, true, `unexpected MCP error: ${JSON.stringify(mcpJson)}`);
    assert.equal(fetchedFileBytes, attachContent, "task.posted_file returned exact attachment bytes");
    assert.equal(fake.posts.length, 1);
    const post0 = fake.posts[0]!;
    assert.equal(post0.task, "task-1");
    assert.equal(post0.session, `cm:TASK:${expectedTs}`);
    assert.equal(post0.text, "Ready to deploy?");
    assert.equal(post0.declared, null);
    assert.ok(typeof post0.key === "string" && post0.key.length > 0);
    assert.deepEqual(post0.question, {
      type: "question",
      prompt: "Ready to deploy?",
      choices: [
        { id: "o1", label: "Deploy now", description: "Push to prod", recommended: true },
        { id: "o2", label: "Hold" },
      ],
      multi_select: false,
      allow_other: true,
    });

    // 5. Reconnect sends task.hello with persisted fetched cursor from comma-tasks.json
    conn0.ws.send(JSON.stringify({ type: "close" }));
    await waitFor(() => fake.hellos.length >= 2);
    assert.deepEqual(fake.hellos[1], { tasks: [{ task: "task-1", fetched: 3 }] });

    // 6. task.leave -> subsequent task.put and task.status report gone
    const leaveAns = await fake.ask("task.leave", { task: "task-1" });
    assert.equal(leaveAns.ok, true);
    const putGone = await fake.ask("task.put", { task: "task-1", messages: [{ seq: 4, text: "too late", author: { kind: "person", id: "ada@example.test" } }] });
    assert.equal(putGone.ok, true);
    if (putGone.ok) assert.equal(putGone.result.gone, true);
    const stGone = await fake.ask("task.status", { task: "task-1" });
    assert.equal(stGone.ok, true);
    if (stGone.ok) assert.equal(stGone.result.state, "gone");

    // 7. Disabling connect in config.json cleanly closes WS without reconnecting
    const disabledCfg = { ...baseConfig, connects: [{ ...baseConfig.connects[0]!, enabled: false }] };
    writeFileSync(cfgPath, JSON.stringify(disabledCfg, null, 2));
    const conn1 = fake.connections[fake.connections.length - 1]!;
    await waitFor(() => conn1.ws.readyState === 3);
    const countAfterDisable = fake.connections.length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(fake.connections.length, countAfterDisable, "disabled connect must not reconnect");
  } finally {
    await host.stop();
    await fake.close();
  }
});
