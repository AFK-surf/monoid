// The local guest API on a real `stillfail-station-pion` whole daemon (Pion counterpart of station/test/guest-api.test.ts):
// a real loopback listener opened as config.json says, tokens made by the binary's own `guest` command, where a request
// may come from, a guest's chat started and written as `guest:<id>` (its agent, a mock Claude under the real runner,
// told it is the guest's), any field naming a person refused, another guest kept out, the event stream, MCP, a revoked
// token, and the door closed again with config.json. Fictional identities only.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { leftRunning } from "../test/left-running.ts";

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

async function until<T>(what: string, f: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = f();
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
  // A mock Claude: keeps each prompt it is given, ends its turn with a state.
  writeFileSync(join(mockDir, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(join(data, "prompts.log"))}, line + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "mock-guest" }) + "\\n");
});
`, { mode: 0o755 });
  chmodSync(join(mockDir, "claude"), 0o755);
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

    // revoked: no more
    cli("token", "revoke", other.id);
    assert.equal((await ask(port, "GET", "/v1/guest/info", { token: other.token })).status, 401);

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
