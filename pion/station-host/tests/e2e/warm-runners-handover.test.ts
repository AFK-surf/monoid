// Antigravity CLI's and DeepSeek Harness's processes handed over by the real launcher between the two engines and back
// (cross-engine-harness.ts: native/launcher, SIGUSR2), Node → Pion → Pion → Node: each is kept under its runner, warm,
// and the next process takes it up where the one before left it. An idle Antigravity CLI process answers the next turn
// with no process started again; a DeepSeek Harness turn under way goes on under the next process to its end, ended
// once, its message given once, with one process of it alive throughout.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Station, Twins, alive, settled, skip, until, type Made } from "./cross-engine-harness.ts";

/// A fake agent of the station's own runtimes, on Node (the test's), its lines logged in `$FAKE_OUT/<name>.log`. Each
/// prompt names what it does (`do: <name>`): it posts in the thread it was asked in and ends its turn, once
/// `$FAKE_OUT/release-<name>` is there for one named `held-…`.
const agentCommon = `
const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");
const out = process.env.FAKE_OUT;
const log = (name, s) => fs.appendFileSync(out + "/" + name + ".log", s + "\\n");
function call(url, token, name, args) {
  if (!url || !token) return Promise.resolve();
  return new Promise((resolve) => {
    const u = new URL(url);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = http.request({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "POST", timeout: 10000,
      headers: { "content-type": "application/json", authorization: "Bearer " + token, "content-length": Buffer.byteLength(body) } },
      (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.on("timeout", () => { req.destroy(); resolve(); });
    req.end(body);
  });
}
const named = (text) => (/do: ([a-z0-9-]+)/.exec(text) || [])[1] || "nudge";
const thread = (text) => { const m = [...String(text).matchAll(/thread="([^"]+)"/g)]; return m.length ? m[m.length - 1][1] : ""; };
// (a held turn goes on once the test lets it: polled, this being the test's agent)
const released = (name) => new Promise((resolve) => {
  if (!name.startsWith("held-")) return resolve();
  const look = setInterval(() => { if (fs.existsSync(out + "/release-" + name)) { clearInterval(look); resolve(); } }, 50);
});
let lastTo = "";
async function act(runtime, url, token, text) {
  const name = named(text);
  log(runtime, "prompt " + name + " pid=" + process.pid);
  await released(name);
  const to = thread(text) || lastTo;
  lastTo = to;
  // (the chat named by its first post, so no turn of the station's asks for a title)
  await call(url, token, "chat_post", { to, text: runtime + " " + name + " pid=" + process.pid, ...(name === "first" ? { title: "Warm " + runtime } : {}) });
  await call(url, token, "chat_state", { kind: "all_done", done: "the turn of " + name + " ran and its answer was posted in the thread, as the test asked" });
  log(runtime, "done " + name + " pid=" + process.pid);
}
`;

const fakeAgy = `${agentCommon}
log("agy", "start pid=" + process.pid + " cwd=" + process.cwd());
let url = "", token = "";
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  log("agy", "in " + (m.method || "answer") + " pid=" + process.pid);
  if (m.method === "initialize") return say({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/load") return say({ id: m.id, error: { code: -32000, message: "no such conversation" } });
  if (m.method === "session/new") {
    const srv = (m.params && m.params.mcpServers || [])[0] || {};
    url = srv.url || "";
    token = ((srv.headers || []).find((h) => h.name === "Authorization") || {}).value || "";
    token = token.replace(/^Bearer\\s+/, "");
    // (its conversation kept in the CLI's store, as the real one keeps it: a station taking the process up looks there)
    const store = (process.env.ANTIGRAVITY_GEMINI_DIR || "") + "/antigravity-cli/conversations";
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(store + "/agy-" + process.pid + ".db", "");
    return say({ id: m.id, result: { sessionId: "agy-" + process.pid, models: { currentModelId: "gemini-4-neon-medium", availableModels: [{ modelId: "gemini-4-neon-medium" }] } } });
  }
  if (m.method === "session/set_model" || m.method === "session/set_mode") return say({ id: m.id, result: {} });
  if (m.method === "session/prompt") {
    const text = (m.params.prompt || []).map((b) => b.text || "").join("");
    await act("agy", url, token, text);
    say({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
    return say({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && m.method) say({ id: m.id, error: { code: -32601, message: "not here" } });
});
`;

const fakeDsh = `${agentCommon}
log("dsh", "start pid=" + process.pid + " cwd=" + process.cwd());
const patch = process.argv[process.argv.indexOf("--patch") + 1] || "";
const url = (/"url":\\s*"(http:\\/\\/127\\.0\\.0\\.1:\\d+\\/mcp)"/.exec(fs.existsSync(patch) ? fs.readFileSync(patch, "utf8") : "") || [])[1] || "";
const token = process.env.STILLFAIL_MCP_TOKEN || "";
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.op === "open") return say({ id: m.id, session: "dsh-" + process.pid });
  if (m.op === "prompt") {
    say({ id: m.id });
    say({ ev: "event", type: "turn/start", data: {} });
    await act("dsh", url, token, m.text || "");
    return say({ ev: "event", type: "turn/end", data: { reason: "stop" } });
  }
  if (m.op) say({ id: m.id });
});
`;

/// The station of `twins`, laid out with Antigravity CLI's and DeepSeek Harness's profiles and fakes beside Claude
/// Code's, then launched.
async function warmStation(twins: Twins): Promise<Station> {
  const s = await twins.station("node", { later: true });
  for (const [name, body] of [["agy", fakeAgy], ["dsh", fakeDsh]] as const) {
    writeFileSync(join(s.bin, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(s.bin, name), 0o755);
  }
  const config = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
  config.profiles.push({ id: "pa", runtime: "agy", home: "homes/pa", models: ["gemini-4-neon"] }, { id: "pd", runtime: "dsh", home: "homes/pd" });
  writeFileSync(join(s.data, "config.json"), JSON.stringify(config));
  twins.stations.push(s);
  await twins.launch(s);
  return s;
}

const lines = (s: Station, name: string) => (existsSync(join(s.out, `${name}.log`)) ? readFileSync(join(s.out, `${name}.log`), "utf8").split("\n").filter((l) => l !== "") : []);
/// The processes started for a session (not a station's probe of the runtime, which starts in no session's folder).
const starts = (s: Station, name: string) => lines(s, name).filter((l) => l.startsWith("start ") && l.includes("/sessions/"));
/// The fakes of `runtime` alive now, by the lines they logged as they started.
const living = (s: Station, runtime: string) => starts(s, runtime).map((l) => Number(/pid=(\d+)/.exec(l)![1])).filter(alive);

async function hop(twins: Twins, s: Station, to: "node" | "pion", name: string) {
  const before = s.takenOver().at(-1)!;
  const seen = s.takenOver().length;
  const seenMesh = s.meshPorts().length;
  Twins.layOut(s.app, to);
  s.child.kill("SIGUSR2");
  await until(`${name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
  await until(`${name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
  await until(`${name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
  await twins.connect(s);
}

async function opened(s: Station, runtime: string, profile: string): Promise<Made> {
  const said = await s.ask("POST", "/sessions", { runtime, profile });
  assert.equal(said.status, 200, said.text);
  return { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
}

function lastTurn(s: Station, key: string) {
  const db = s.db();
  try {
    return db.prepare("SELECT id, outcome, declared, ended_at FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(key) as { id: string; outcome: string | null; declared: string | null; ended_at: number | null };
  } finally {
    db.close();
  }
}

/// A message to `made`, its turn ended with its state (`all_done`, as the fake says it).
async function asked(s: Station, made: Made, runtime: string, name: string) {
  const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
  assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
  await until(`${runtime}: ${name} done`, () => lines(s, runtime).some((l) => l.startsWith(`done ${name} `)), s.tail, 30_000, s.exited);
  await until(`${runtime}: ${name}'s turn ended with its state`, () => settled(s, made.key), s.tail, 30_000, s.exited);
  const t = lastTurn(s, made.key);
  assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, `${name}: ${JSON.stringify(t)}`);
}

const hops: { to: "node" | "pion"; name: string }[] = [
  { to: "pion", name: "Node → Pion" },
  { to: "pion", name: "Pion → Pion" },
  { to: "node", name: "Pion → Node" },
];

test("an idle Antigravity CLI process handed Node → Pion → Pion → Node answers each next turn with no process started again", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "agy", "pa");
    at = "the first turn";
    await asked(s, made, "agy", "first");
    assert.equal(starts(s, "agy").length, 1, `one process: ${lines(s, "agy").join("\n")}`);
    for (const [i, h] of hops.entries()) {
      at = h.name;
      await hop(twins, s, h.to, h.name);
      await asked(s, made, "agy", `after-${i}`);
      assert.equal(starts(s, "agy").length, 1, `${h.name}: no process started again:\n${lines(s, "agy").join("\n")}`);
      // (no conversation opened again on it either: only its prompt came)
      const since = lines(s, "agy");
      const opening = since.slice(since.findIndex((l) => l.startsWith(`prompt after-${i} `)) - 3).filter((l) => /^in (initialize|session\/new|session\/load)/.test(l));
      assert.deepEqual(opening, [], `${h.name}: prompted on the session open on it:\n${since.join("\n")}`);
      assert.deepEqual(living(s, "agy").length, 1, `${h.name}: one process alive`);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- agy ---\n${lines(x, "agy").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a DeepSeek Harness turn under way handed Node → Pion → Pion → Node goes on on its runner: ended once, its message given once, one process throughout", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start([]);
    const s = await warmStation(twins);
    const made = await opened(s, "dsh", "pd");
    at = "the first turn";
    await asked(s, made, "dsh", "first");
    for (const [i, h] of hops.entries()) {
      const name = `held-${i}`;
      at = `${h.name}: the turn under way`;
      const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
      assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
      await until(`${h.name}: the agent holding its turn`, () => lines(s, "dsh").some((l) => l.startsWith(`prompt ${name} `)), s.tail, 30_000, s.exited);
      const held = lastTurn(s, made.key);
      assert.equal(held.ended_at, null, `${h.name}: under way: ${JSON.stringify(held)}`);
      at = `${h.name}: handover`;
      await hop(twins, s, h.to, h.name);
      assert.equal(lastTurn(s, made.key).ended_at, null, `${h.name}: still under way under the next process`);
      at = `${h.name}: its end`;
      writeFileSync(join(s.out, `release-${name}`), "");
      await until(`${h.name}: the turn ended with its state`, () => settled(s, made.key), s.tail, 60_000, s.exited);
      const db = s.db();
      try {
        const t = db.prepare("SELECT outcome, declared FROM turns WHERE id = ?").get(held.id) as { outcome: string | null; declared: string | null };
        assert.deepEqual({ ...t }, { outcome: "completed", declared: "all_done" }, `${h.name}: ${JSON.stringify(t)}`);
        const after = db.prepare("SELECT id, kind FROM turns WHERE session_key = ? AND started_at > (SELECT started_at FROM turns WHERE id = ?)").all(made.key, held.id);
        assert.deepEqual(after, [], `${h.name}: no turn after it (no message given again, no nudge)`);
      } finally {
        db.close();
      }
      assert.equal(lines(s, "dsh").filter((l) => l.startsWith(`prompt ${name} `)).length, 1, `${h.name}: its message given once`);
      assert.equal(starts(s, "dsh").length, 1, `${h.name}: no process started again:\n${lines(s, "dsh").join("\n")}`);
      assert.equal(living(s, "dsh").length, 1, `${h.name}: one process alive`);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}\n--- dsh ---\n${lines(x, "dsh").join("\n")}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
