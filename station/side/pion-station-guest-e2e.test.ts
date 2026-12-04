// The local guest API on a real `stillfail-station-pion` whole daemon (Pion counterpart of station/test/guest-api.test.ts):
// a real loopback listener opened as config.json says, tokens made by the binary's own `guest` command, where a request
// may come from, a guest's chat started and written as `guest:<id>` (its agent, a mock Claude under the real runner,
// told it is the guest's), any field naming a person refused, another guest kept out, the event stream, MCP, a revoked
// token, and the door closed again with config.json. Fictional identities only.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { leftRunning } from "../test/left-running.ts";
import { GuestTokenDb, guestView } from "../src/guest/tokens.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
const children = new Set<ChildProcess>();
const target = process.platform === "darwin" ? "darwin-arm64" : process.arch === "arm64" ? "linux-arm64" : "linux-x64";

function stationBinary(): string {
  const env = process.env.STILLFAIL_STATION_PION;
  if (env && existsSync(env)) return env;
  const built = join(root, "pion/station-main/_build", `stillfail-station-pion-${target}`);
  assert.ok(existsSync(built), `stillfail-station-pion not found at ${built}; set STILLFAIL_STATION_PION or build it first`);
  return built;
}

function readerBinary(): string {
  const env = process.env.STILLFAIL_PION_READER;
  if (env && existsSync(env)) return env;
  const dir = execFileSync(process.execPath, [join(root, "scripts/native.ts"), "path", "pion-reader", target], { cwd: root, encoding: "utf8" }).trim();
  return join(dir, "stillfail-pion");
}

function runnerBinary(): string | null {
  const env = process.env.STILLFAIL_RUNNER?.trim();
  if (env && existsSync(env)) return env;
  const cache = join(process.env.HOME ?? "", ".cache/stillfail-native/runner");
  if (existsSync(cache)) for (const e of readdirSync(cache)) if (existsSync(join(cache, e, "stillfail-runner"))) return join(cache, e, "stillfail-runner");
  return null;
}

async function until<T>(what: string, f: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

type Answer = { status: number; body: any; headers: Record<string, string | string[] | undefined> };
function ask(port: number, method: string, path: string, o: { token?: string; body?: unknown; host?: string; origin?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: o.host ?? `127.0.0.1:${port}` };
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
    if (o.origin !== undefined) headers.origin = o.origin;
    const payload = o.body === undefined ? undefined : Buffer.from(JSON.stringify(o.body));
    if (payload !== undefined) headers["content-type"] = "application/json";
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => {
        const text = Buffer.concat(parts).toString();
        let body: any = text;
        try { body = text === "" ? undefined : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

after(async () => {
  for (const c of children) {
    try { c.kill("SIGKILL"); } catch {}
  }
  // the guest's agent (its runner and the mock under it), found by this file's own mark in their environment
  const mark = process.env.STILLFAIL_TEST_FILE;
  if (mark) for (const line of leftRunning(mark)) { try { process.kill(Number(line.split(" ")[0]), "SIGKILL"); } catch {} }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("pion whole station: the local guest API end to end", { skip: process.platform === "win32" }, async () => {
  const bin = stationBinary();
  const runner = runnerBinary();
  assert.ok(runner, "stillfail-runner is needed for the guest's agent turn");
  const data = mkdtempSync(join(tmpdir(), "pion-guest-e2e-"));
  dirs.push(data);
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh/cloud.json"), JSON.stringify({ origin: "", station: "st-guest-e2e", workspace: "ws-guest-e2e", workspace_name: "Guest E2E", name: "guest-e2e", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }), { mode: 0o600 });
  const mockDir = join(data, "mock-bin");
  mkdirSync(mockDir);
  // A mock Claude: keeps each prompt it is given and ends its turn. Told PROBE, it calls the station's tools as a
  // guest's chat's agent would, each answer kept in probe.log.
  writeFileSync(join(mockDir, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
let url = process.env.STILLFAIL_MCP_URL || "";
const at = process.argv.indexOf("--mcp-config");
if (!url && at >= 0) { try { url = JSON.parse(process.argv[at + 1]).mcpServers.stillfail.url; } catch {} }
const token = process.env.STILLFAIL_MCP_TOKEN || "";
const call = (name, args) => new Promise((resolve) => {
  const u = new URL(url);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token, host: u.host } }, (res) => {
    let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => resolve(t));
  });
  req.on("error", (e) => resolve("error " + e.message));
  req.end(body);
});
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  fs.appendFileSync(${JSON.stringify(join(data, "prompts.log"))}, line + "\\n");
  if (line.includes("PROBE")) {
    const to = (/thread=\\\\?"([^"\\\\]+)/.exec(line) || [])[1] || "";
    const out = {};
    out.feishu = await call("chat_post", { to: "oc_0123456789abcdef", text: "x" });
    out.email = await call("chat_post", { to: "lin@example.com", text: "x" });
    out.card = await call("chat_post", { to, text: "pick", card: { type: "options", options: [{ label: "a" }], assignee: "lin@example.com" } });
    out.file = await call("chat_post", { to, text: "f", files: [${JSON.stringify(join(data, "outside.txt"))}] });
    out.link = await call("chat_post", { to, text: "see [it](${join(data, "outside.txt")})" });
    fs.writeFileSync("mine.txt", "the guest's own");
    out.mine = await call("chat_post", { to, text: "its own file", files: ["mine.txt"] });
    out.job = await call("job_start", { command: "sleep 100", name: "x" });
    out.search = await call("search", { query: "x" });
    out.tool = await call("station_tool", { name: "secret_use", arguments: {} });
    out.own = await call("chat_post", { to, text: "probe answered", kind: "all_done", done: "probed" });
    fs.writeFileSync(${JSON.stringify(join(data, "probe.json"))}, JSON.stringify(out));
  }
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "mock-guest" }) + "\\n");
});
`, { mode: 0o755 });
  chmodSync(join(mockDir, "claude"), 0o755);
  writeFileSync(join(data, "outside.txt"), "not the guest's");
  const home = join(data, "profiles", "p-guest");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engine: "pion", profiles: [{ id: "p-guest", runtime: "claude", enabled: true, home }], guestApi: { enabled: true, port: 0 } }) + "\n");

  const cli = (...args: string[]) => JSON.parse(execFileSync(bin, ["guest", ...args, "--data", data], { encoding: "utf8" }));
  const guest = cli("token", "create", "--label", "openclaw");
  const other = cli("token", "create", "--label", "other", "--scope", "workspace");
  const reader = cli("token", "create", "--label", "reader", "--scope", "read");

  const child = spawn(bin, ["run", "--whole-daemon", "--data", data, "--port", "0", "--control-fd", "5"], {
    stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "pipe"],
    env: { ...process.env, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1", STILLFAIL_PION_READER: readerBinary(), STILLFAIL_RUNNER: runner!, PATH: `${mockDir}:${process.env.PATH ?? ""}` },
  });
  children.add(child);
  let err = "";
  child.stderr!.on("data", (c: Buffer) => (err += c.toString()));
  try {
    const runFile = join(data, "run", "guest.json");
    const at = await until("run/guest.json", () => existsSync(runFile) && JSON.parse(readFileSync(runFile, "utf8")));
    const port: number = at.port;
    assert.equal(at.url, `http://127.0.0.1:${port}`);

    // where it comes from, then whose token
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: guest.token, origin: "https://evil.example" })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: guest.token, host: `evil.example:${port}` })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: guest.token, host: `127.0.0.1:${port + 1}` })).status, 403);
    assert.equal((await ask(port, "GET", "/v1/guest/info")).status, 401);
    const info = await ask(port, "GET", "/v1/guest/info", { token: guest.token, host: `localhost:${port}` });
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.headers["access-control-allow-origin"], undefined);
    assert.equal(info.headers["cache-control"], "no-store");
    assert.deepEqual(info.body.guest, { id: guest.id, label: "openclaw", scope: "guest" });
    assert.equal(info.body.mode, "whole");

    // the event stream, open before anything is said
    const stream = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${guest.token}` } });
    assert.equal(stream.status, 200);
    const reading = stream.body!.getReader();
    let seen = "";
    const pump = (async () => { for (;;) { const { value, done } = await reading.read(); if (done) return; seen += Buffer.from(value).toString(); } })().catch(() => {});

    // a chat as the guest, the same key the same chat, any person named refused
    const made = await ask(port, "POST", "/v1/guest/chats", { token: guest.token, body: { text: "hello from a guest", title: "probe", key: "k1" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.createdBy, `guest:${guest.id}`);
    const key: string = made.body.session;
    const again = await ask(port, "POST", "/v1/guest/chats", { token: guest.token, body: { key: "k1" } });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.session, key);
    for (const k of ["from", "email", "createdBy", "author", "starter"]) {
      assert.equal((await ask(port, "POST", "/v1/guest/chats", { token: guest.token, body: { text: "x", [k]: "lin@example.com" } })).status, 400, k);
    }
    const k = encodeURIComponent(key);
    assert.equal((await ask(port, "GET", "/v1/guest/chats/%ZZ", { token: guest.token })).status, 400);
    const msgs = await ask(port, "GET", `/v1/guest/chats/${k}/messages`, { token: guest.token });
    assert.equal(msgs.status, 200, JSON.stringify(msgs.body));
    const said = msgs.body.messages.find((m: any) => m.text === "hello from a guest");
    assert.ok(said, JSON.stringify(msgs.body));
    assert.equal(said.author, `guest:${guest.id}`);

    // another guest (even a workspace token) and a read token never write in it
    assert.equal((await ask(port, "POST", `/v1/guest/chats/${k}/messages`, { token: other.token, body: { text: "injected" } })).status, 403);
    assert.equal((await ask(port, "POST", `/v1/guest/chats/${k}/stop`, { token: other.token })).status, 403);
    assert.equal((await ask(port, "POST", `/v1/guest/chats/${k}/archive`, { token: reader.token })).status, 403);
    assert.equal((await ask(port, "GET", `/v1/guest/chats/${k}`, { token: reader.token })).status, 200);
    const sent = await ask(port, "POST", `/v1/guest/chats/${k}/messages`, { token: guest.token, body: { text: "pushed to me" } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await until("the event stream told the message", () => seen.includes("pushed to me"));
    assert.match(seen, /event: message/);

    // its agent was told it is the guest's
    await until("the guest's agent got its prompt", () => existsSync(join(data, "prompts.log")) && readFileSync(join(data, "prompts.log"), "utf8").includes("hello from a guest"), 15_000);
    assert.match(readFileSync(join(data, "prompts.log"), "utf8"), new RegExp(`from=\\\\"guest:${guest.id}`));

    // MCP
    const rpc = (token: string, method: string, params: unknown = {}) => ask(port, "POST", "/v1/guest/mcp", { token, body: { jsonrpc: "2.0", id: 1, method, params } });
    assert.equal((await rpc(guest.token, "initialize")).body.result.serverInfo.name, "still.fail-guest");
    assert.equal((await rpc(reader.token, "tools/list")).body.result.tools.length, 4);
    assert.equal((await rpc(guest.token, "tools/list")).body.result.tools.length, 8);
    const forged = (await rpc(guest.token, "tools/call", { name: "guest_chat_send", arguments: { chat: key, text: "x", user: "lin@example.com" } })).body.result;
    assert.equal(forged.isError, true);

    // a guest's chat's agent reaches only its own chat: no Feishu, no card, no files from outside, no job, no search
    const probe = await ask(port, "POST", "/v1/guest/chats", { token: guest.token, body: { text: "PROBE", key: "probe" } });
    assert.equal(probe.status, 201, JSON.stringify(probe.body));
    const probed = await until("the probe ran", () => existsSync(join(data, "probe.json")) && JSON.parse(readFileSync(join(data, "probe.json"), "utf8")), 20_000);
    for (const k of ["feishu", "email", "card", "file", "link", "job", "search", "tool"]) {
      assert.match(probed[k], /"isError":true/, `${k}: ${probed[k]}`);
    }
    assert.match(probed.job, /local guest/);
    assert.match(probed.card, /no card/);
    assert.match(probed.file, /outside/);
    assert.match(probed.link, /outside/);
    assert.match(probed.feishu, /its own chat/);
    assert.doesNotMatch(probed.own, /"isError":true/, probed.own);
    assert.doesNotMatch(probed.mine, /"isError":true/, probed.mine);

    // 8 streams a token
    const opened: Response[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/v1/guest/events`, { headers: { authorization: `Bearer ${other.token}` } });
      assert.equal(r.status, 200);
      opened.push(r);
    }
    assert.equal((await ask(port, "GET", "/v1/guest/events", { token: other.token })).status, 429);

    // revoked: no more, and its streams end at the next thing told
    cli("token", "revoke", other.id);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: other.token })).status, 401);
    await ask(port, "POST", `/v1/guest/chats/${encodeURIComponent(key)}/messages`, { token: guest.token, body: { text: "after the revoke" } });
    const r0 = opened[0]!.body!.getReader();
    await until("a revoked token's stream ended", () => r0.read().then((x) => x.done || (async () => { for (;;) { const y = await r0.read(); if (y.done) return true; } })()), 10_000);
    for (const r of opened.slice(1)) await r.body!.cancel().catch(() => {});

    // guest-tokens.db is the Node station's too: Node's and Pion's CLIs making and revoking at once, as separate
    // processes, lose no token and bring no revoked one back
    const before = cli("token", "list").map((t: any) => t.id as string);
    const doomed = [cli("token", "create", "--scope", "read").id, cli("token", "create", "--scope", "read").id, cli("token", "create", "--scope", "read").id] as string[];
    const nodeScript = join(data, "node-tokens.ts");
    writeFileSync(nodeScript, `import { GuestTokenDb } from ${JSON.stringify(join(root, "station/src/guest/tokens.ts"))};
const db = new GuestTokenDb(process.argv[2], 5000);
const made = [];
for (let i = 0; i < 4; i++) made.push((await db.create("node" + i, "read", 1796360000123 + i, "ws-guest-e2e")).id);
if (process.argv[3]) await db.revoke(process.argv[3]);
db.close();
console.log(JSON.stringify(made));
`);
    const run = (cmd: string, args: string[]) => new Promise<string>((resolve, reject) => {
      const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let bad = "";
      p.stdout!.on("data", (c: Buffer) => (out += c.toString()));
      p.stderr!.on("data", (c: Buffer) => (bad += c.toString()));
      p.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(" ")}: ${code} ${bad}`))));
    });
    const outcomes = await Promise.all([
      run(process.execPath, [nodeScript, data, doomed[0]!]),
      run(process.execPath, [nodeScript, data, ""]),
      run(bin, ["guest", "token", "create", "--scope", "read", "--data", data]),
      run(bin, ["guest", "token", "create", "--scope", "read", "--data", data]),
      run(bin, ["guest", "token", "revoke", doomed[1]!, "--data", data]),
      run(bin, ["guest", "token", "revoke", doomed[2]!, "--data", data]),
    ]);
    const madeNow = [...JSON.parse(outcomes[0]!), ...JSON.parse(outcomes[1]!), JSON.parse(outcomes[2]!).id, JSON.parse(outcomes[3]!).id] as string[];
    const kept = cli("token", "list").map((t: any) => t.id as string).sort();
    assert.deepEqual(kept, [...before, ...madeNow].sort(), "every token made at once kept, every one revoked gone");
    // and each engine reads every token as the other wrote it, its time in ms whole
    const nodeDb = new GuestTokenDb(data, 5000);
    const byId = (a: any, b: any) => (a.id < b.id ? -1 : 1);
    const nodeSees = (await nodeDb.tokens()).map(guestView).sort(byId);
    nodeDb.close();
    assert.deepEqual(cli("token", "list").sort(byId), nodeSees);
    assert.ok(nodeSees.some((t) => t.createdAt === 1796360000123), "a Node token's time read whole by Pion");
    assert.ok(nodeSees.every((t) => t.createdAt > 2 ** 32), "every token's time (Pion's own too) past 32 bits, whole");
    // a write another process holds: the CLI waits for it, the running station answers meanwhile
    const holder = new DatabaseSync(join(data, "guest-tokens.db"), { timeout: 5000 });
    holder.exec("BEGIN IMMEDIATE");
    holder.prepare("DELETE FROM guest_tokens WHERE id = ?").run(madeNow[0]!);
    const waiting = run(bin, ["guest", "token", "create", "--scope", "read", "--data", data]);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: guest.token })).status, 200);
    holder.exec("COMMIT");
    holder.close();
    assert.match(JSON.parse(await waiting).id, /^g_/);
    assert.equal(cli("token", "list").some((t: any) => t.id === madeNow[0]), false);
    assert.equal(statSync(join(data, "guest-tokens.db")).mode & 0o777, 0o600);

    // a new home workspace: a token made for the old one counts no more
    const cloudFile = join(data, "mesh/cloud.json");
    writeFileSync(cloudFile, readFileSync(cloudFile, "utf8").replace('"workspace":"ws-guest-e2e"', '"workspace":"ws-guest-e2e-b"'), { mode: 0o600 });
    await until("the old home's token refused", async () => (await ask(port, "GET", "/v1/guest/info", { token: reader.token })).status === 401, 10_000);
    writeFileSync(cloudFile, readFileSync(cloudFile, "utf8").replace('"workspace":"ws-guest-e2e-b"', '"workspace":"ws-guest-e2e"'), { mode: 0o600 });
    await until("home again", async () => (await ask(port, "GET", "/v1/guest/info", { token: guest.token })).status === 200, 10_000);

    // archive its own, then the door closes with config.json
    assert.deepEqual((await ask(port, "POST", `/v1/guest/chats/${k}/archive`, { token: guest.token, body: {} })).body, { ok: true, archived: true });
    await reading.cancel().catch(() => {});
    await pump;
    cli("disable");
    await until("run/guest.json gone", () => !existsSync(runFile));
    await assert.rejects(ask(port, "GET", "/v1/guest/info", { token: guest.token }));
  } catch (e) {
    throw new Error(`${(e as Error).message}\n--- station stderr ---\n${err.slice(-4000)}`);
  } finally {
    child.kill("SIGTERM");
  }
});
