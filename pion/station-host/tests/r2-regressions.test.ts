import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mbStationBinary } from "../../../station/test/mb-harness.ts";

const binary = mbStationBinary();
const skip = binary === null ? "station-host binary is not built" : process.platform === "win32" ? "Unix descriptors only" : false;
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const bridgeScript = join(repoRoot, "station/assets/agents/sandbox-bridge.mjs");

const dirs: string[] = [];
const fresh = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `sf-r2-${what}-`));
  dirs.push(dir);
  return dir;
};
const children: ChildProcess[] = [];
after(async () => {
  const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
  for (const c of left) c.kill("SIGKILL");
  await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const TOOLS = ["sh", "mv", "cat", "sleep", "echo", "printf", "env", "ls", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "ps", "id", "kill", "curl", "base64", "git"];
function binOf(name: string): string {
  const found = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].map((d) => join(d, name)).find((p) => existsSync(p));
  return found ?? "";
}
function toolsPath(more: Record<string, string> = {}): string {
  const dir = fresh("path");
  for (const t of TOOLS) {
    const found = binOf(t);
    if (found !== "" && !found.includes("node")) symlinkSync(found, join(dir, t));
  }
  for (const [name, script] of Object.entries(more)) {
    writeFileSync(join(dir, name), script);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

type Launched = { child: ChildProcess; said: any[]; next: (what: string, ok: (m: any) => boolean) => Promise<any>; tell: (m: unknown) => void; ended: Promise<number | null>; err: () => string };

async function launch(data: string, app: string, env: Record<string, string> = {}): Promise<Launched> {
  const listener = () => new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcp, loop] = [await listener(), await listener()];
  const fd = (s: Server) => (s as any)._handle.fd as number;
  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
    env: { HOME: fresh("home"), TMPDIR: tmpdir(), STILLFAIL_HELD_EVERY_MS: "300", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", ...env, PATH: env.PATH ?? toolsPath() },
  });
  children.push(child);
  mcp.close();
  loop.close();
  const said: any[] = [];
  const waiters: (() => void)[] = [];
  const channel = (child.stdio as readonly unknown[])[5] as import("node:net").Socket;
  createInterface({ input: channel }).on("line", (line) => {
    said.push(JSON.parse(line));
    for (const w of waiters.splice(0)) w();
  });
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const next = (what: string, ok: (m: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`never said: ${what}; said ${JSON.stringify(said)}; stderr ${err}`)), 20_000);
      const look = () => {
        const found = said.find(ok);
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(found);
        } else waiters.push(look);
      };
      look();
    });
  const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, said, next, tell: (m) => channel.write(`${JSON.stringify(m)}\n`), ended, err: () => err };
}

function ask(port: number, path: string, o: { method?: string; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

test("P1-4: Claude new account login enters needs_code and POST /admin-api/logins/:id/code completes profile", { skip }, async () => {
  const data = fresh("claude-login-data");
  const app = fresh("claude-login-app");
  const path = toolsPath({
    claude: `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  printf 'Open https://claude.ai/oauth/authorize?client_id=test&state=st123\\nPaste code here if prompted > \\n'
  read -r line
  if [ "$line" != "abc999#st123" ]; then
    echo "wrong code: $line" >&2
    exit 1
  fi
  mkdir -p "$CLAUDE_CONFIG_DIR"
  printf '{"claudeAiOauth":{"accessToken":"tok-claude-ok"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
  exit 0
fi
exit 1
`,
  });
  const s = await launch(data, app, { PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const started = await ask(port, "/admin-api/logins", { body: JSON.stringify({ runtime: "claude" }) });
    assert.equal(started.status, 200, started.body);
    const { id } = JSON.parse(started.body);
    let loginEntry: any = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
      loginEntry = (ov.logins ?? []).find((l: any) => l.id === id);
      if (loginEntry?.job?.state === "needs_code") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(loginEntry?.job?.state, "needs_code", JSON.stringify(loginEntry));
    assert.equal(loginEntry?.job?.url, "https://claude.ai/oauth/authorize?client_id=test&state=st123");

    // Invalid code rejected with 400 while staying in needs_code
    const bad = await ask(port, `/admin-api/logins/${id}/code`, { body: JSON.stringify({ code: "incomplete" }) });
    assert.equal(bad.status, 400, bad.body);

    // Valid callback URL normalized to abc999#st123 and accepted
    const sub = await ask(port, `/admin-api/logins/${id}/code`, {
      body: JSON.stringify({ code: "https://console.anthropic.com/oauth/code/callback?code=abc999&state=st123" }),
    });
    assert.equal(sub.status, 200, sub.body);
    assert.equal(JSON.parse(sub.body).job.state, "verifying");

    let doneEntry: any = null;
    const doneDeadline = Date.now() + 10_000;
    while (Date.now() < doneDeadline) {
      const ov = JSON.parse((await ask(port, "/admin-api/overview")).body);
      doneEntry = (ov.logins ?? []).find((l: any) => l.id === id);
      if (doneEntry?.job?.state === "done" && doneEntry?.created) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(doneEntry?.job?.state, "done", JSON.stringify(doneEntry));
    assert.ok(doneEntry?.created, "profile created");
    const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    assert.ok((cfg.profiles ?? []).some((p: any) => p.id === doneEntry.created && p.runtime === "claude"));
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-5: sandbox_bridge forwards TCP OPEN/DATA/CLOSE to local HTTP server", { skip }, async () => {
  const srv = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("fixture-ok");
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  try {
    const httpPort = (srv.address() as AddressInfo).port;
    const sandboxPort = await freePort();
    const root = fresh("sbx-port");
    const spec = {
      ssh: ["/bin/sh", "-c"],
      program: "/bin/sh",
      args: ["-c", `curl -sf http://127.0.0.1:${sandboxPort}/`],
      cwd: root,
      ports: [{ sandbox: sandboxPort, here: httpPort }],
      root: { path: root },
      dirs: [],
      sync: [],
    };
    // (spawned, not spawnSync: the fixture server answers on this process's own event loop)
    const bridge = spawn(binary!, [bridgeScript, "host", JSON.stringify(spec)], { stdio: ["ignore", "pipe", "pipe"] });
    children.push(bridge);
    let stdout = "";
    let stderr = "";
    bridge.stdout!.on("data", (d) => (stdout += d));
    bridge.stderr!.on("data", (d) => (stderr += d));
    const status = await new Promise<number | null>((resolve) => bridge.on("exit", (code) => resolve(code)));
    assert.equal(status, 0, `sandbox bridge failed (exit ${status}): stderr=${stderr}`);
    assert.equal(stdout, "fixture-ok");
  } finally {
    srv.close();
  }
});

test("P2-1 & P2-3: slow machine profile refresh does not block concurrent overview, and thread title caps at 80 Unicode code points", { skip }, async () => {
  const data = fresh("p2-data");
  const app = fresh("p2-app");
  const home = fresh("p2-home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-slow" } }));
  const path = toolsPath({
    claude: `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  sleep 1.5
  printf '{"loggedIn":true,"email":"slow@example.com","subscriptionType":"max"}\\n'
  exit 0
fi
exit 1
`,
  });
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;

    // P2-1: start slow POST /admin-api/profiles/machine and concurrently fetch GET /admin-api/overview
    const postPromise = ask(port, "/admin-api/profiles/machine", { body: JSON.stringify({ runtime: "claude" }) });
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    const ovRes = await ask(port, "/admin-api/overview");
    const elapsed = Date.now() - t0;
    assert.equal(ovRes.status, 200, ovRes.body);
    assert.ok(elapsed < 800, `overview should not be blocked by 1.5s refresh_now (took ${elapsed}ms)`);

    const postRes = await postPromise;
    assert.equal(postRes.status, 200, postRes.body);
    assert.equal(JSON.parse(postRes.body).id, "machine-claude");

    // P2-3: PUT /admin-api/threads/:id/title with 81 Chinese chars truncates to 80
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", workspace: fresh("ws") }) });
    assert.equal(opened.status, 200, opened.body);
    const threadId = JSON.parse(opened.body).thread.id as number;
    const eightyOne = "汉".repeat(81);
    const renamed = await ask(port, `/admin-api/threads/${threadId}/title`, {
      method: "PUT",
      body: JSON.stringify({ title: eightyOne }),
    });
    assert.equal(renamed.status, 200, renamed.body);
    assert.equal(JSON.parse(renamed.body).title, "汉".repeat(80));
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});

test("P1-3: GET /admin-api/events?live=<session> streams real-time turn progress events", { skip }, async () => {
  const data = fresh("live-sse-data");
  const app = fresh("live-sse-app");
  const home = fresh("live-sse-home");
  const ws = fresh("live-sse-ws");
  const path = toolsPath({
    // A fake Claude Code speaking stream-json both ways: each prompt it reads answers with the marker.
    claude: `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"live-progress-marker"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\\n' '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"live-progress-marker"}]},"session_id":"'"$sid"'"}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`,
  });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    profiles: [{ id: "cc", name: "cc", runtime: "claude", access: { kind: "api", key: "k" }, home: "homes/cc", env: {} }],
  }));
  mkdirSync(join(data, "homes/cc"), { recursive: true });
  // (in a workspace: a station in none runs no turn)
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
  const s = await launch(data, app, { HOME: home, PATH: path });
  try {
    await s.next("ready", (m) => m.ready === true);
    const port = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const opened = await ask(port, "/admin-api/sessions", { body: JSON.stringify({ runtime: "claude", profile: "cc", workspace: ws }) });
    assert.equal(opened.status, 200, opened.body);
    const { key, thread: { id: thread } } = JSON.parse(opened.body);

    // (the stream's first bytes say it is listening: the message goes only after them)
    let listening: () => void = () => {};
    const heard = new Promise<void>((r) => (listening = r));
    const received = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for live SSE event")), 10_000);
      const req = request({ host: "127.0.0.1", port, path: `/admin-api/events?live=${encodeURIComponent(key)}`, method: "GET" }, (res) => {
        let buf = "";
        res.on("data", (d) => {
          buf += d.toString();
          listening();
          if (buf.includes("event: live") && buf.includes("live-progress-marker")) {
            clearTimeout(timer);
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on("error", (e) => {
        if ((e as any).code !== "ECONNRESET") {
          clearTimeout(timer);
          reject(e);
        }
      });
      req.end();
    });

    await heard;
    const msg = await ask(port, `/admin-api/threads/${thread}/messages`, { body: JSON.stringify({ text: "hello" }) });
    assert.equal(msg.status, 200, msg.body);
    const sse = await received;
    assert.ok(sse.includes("event: live"), sse);
    assert.ok(sse.includes("live-progress-marker"), sse);
  } finally {
    s.tell({ op: "stop" });
    await s.ended;
  }
});
