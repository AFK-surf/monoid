// Hermes Agent's conversations are in one database in its home, which neither a move nor a copy brings along: a chat with
// its station transcript and no conversation behind it goes on in a new one, its agent told to read back, in its account's
// own home. One whose home is still here goes on where it is, though its account selects another home by now.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, endAll, events, settled, skip, type Station } from "./cross-engine-harness.ts";

/// Hermes as 0.21.7 is: its conversations in its home; `session/load` of one it does not have is answered with
/// nothing, no error, and a prompt of it with a refusal.
const fakeHermes = (out: string) => `#!${process.execPath}
const fs = require("node:fs"), http = require("node:http");
if (process.argv.includes("--version")) { process.stdout.write("0.22.0\\n"); process.exit(0); }
const home = process.env.HERMES_HOME, kept = (id) => home + "/kept/" + id;
const log = (o) => fs.appendFileSync(${JSON.stringify(out)} + "/hermes.log", JSON.stringify({ home, ...o }) + "\\n");
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const opened = { modes: { currentModeId: "default", availableModes: [] } };
let door = {}, n = 0;
const call = (name, args) => new Promise((done) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const req = http.request(door.url, { method: "POST", headers: { "content-type": "application/json", authorization: door.auth, "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", done); });
  req.on("error", done);
  req.end(body);
});
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line), p = m.params || {};
  if (m.method === "initialize") return say({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: "hermes-agent", version: "0.22.0" } } });
  if (m.method === "session/new" || m.method === "session/load") {
    const srv = p.mcpServers[0];
    door = { url: srv.url, auth: srv.headers.find((h) => h.name === "Authorization").value };
    if (m.method === "session/load") { log({ load: p.sessionId, found: fs.existsSync(kept(p.sessionId)) }); return say({ id: m.id, result: fs.existsSync(kept(p.sessionId)) ? opened : {} }); }
    const sessionId = "h-" + process.pid + "-" + ++n;
    fs.mkdirSync(home + "/kept", { recursive: true });
    fs.writeFileSync(kept(sessionId), "");
    return say({ id: m.id, result: { sessionId, ...opened } });
  }
  if (m.method === "session/prompt") {
    const text = p.prompt.map((b) => b.text || "").join("");
    if (!fs.existsSync(kept(p.sessionId)) || text.includes("do: be-refused")) return say({ id: m.id, result: { stopReason: "refusal" } });
    const name = (/do: ([a-z0-9-]+)/.exec(text) || [])[1] || "nudge";
    const to = [...text.matchAll(/thread="([^"]+)"/g)].at(-1)?.[1] || "";
    log({ prompt: name, session: p.sessionId, told: text.includes("could not be restored") });
    await call("chat_post", { to, text: "hermes " + name, title: "Hermes chat" });
    await call("chat_state", { kind: "all_done", done: "the prompt " + name + " was answered in the thread, as the test asked" });
    return say({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined && m.method) say({ id: m.id, result: {} });
});
`;

type Said = { home: string; prompt?: string; session?: string; told?: boolean; load?: string; found?: boolean };
const said = (s: Station): Said[] => (existsSync(join(s.out, "hermes.log")) ? readFileSync(join(s.out, "hermes.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const row = (s: Station, sql: string, key: string) => {
  const db = s.db();
  try { return db.prepare(sql).get(key) as any; } finally { db.close(); }
};
const conversation = (s: Station, key: string) => row(s, "SELECT runtime_session_id AS id FROM sessions WHERE key = ?", key).id as string;
const turns = (s: Station, key: string) => row(s, "SELECT count(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", key).n as number;

async function ask(s: Station, key: string, name: string) {
  const had = turns(s, key);
  const stream = await events(s);
  const thread = row(s, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", key).thread;
  const r = await s.ask("POST", `/threads/${thread}/messages`, { text: `do: ${name}` });
  assert.ok(r.status < 300, `${name}: ${r.status} ${r.text}`);
  await stream.told(() => turns(s, key) > had && row(s, "SELECT count(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL", key).n === 0, `${name} ended`);
}

/// The station and every agent of its ended, `change` made, and the station started again.
async function again(twins: Twins, s: Station, change: () => void) {
  s.child.kill("SIGTERM");
  await s.ended;
  endAll(s.data);
  change();
  await twins.launch(s);
}

test("Hermes' chats whose conversation is not here go on in a new one of their account's, told so", { skip, timeout: 180_000 }, async () => {
  const twins = new Twins();
  try {
    await twins.start([]);
    const s = await twins.station("pion", { later: true });
    twins.stations.push(s);
    writeFileSync(join(s.bin, "hermes"), fakeHermes(s.out));
    chmodSync(join(s.bin, "hermes"), 0o755);
    const file = join(s.data, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    const own = join(s.data, "homes", "her", "hermes"), other = join(s.data, "homes", "another", "hermes"), chosen = join(s.data, "chosen");
    config.profiles.push({ id: "her", runtime: "hermes", home: "homes/her", env: { OPENROUTER_API_KEY: "sk-or-test" } }, { id: "moved", runtime: "hermes", home: "homes/moved", env: { OPENROUTER_API_KEY: "sk-or-test" } });
    for (const dir of [own, other, chosen, join(s.data, "homes", "moved")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(config));
    await twins.launch(s);
    const chats: Record<string, string> = {};
    for (const [name, profile] of [["lost", "her"], ["foreign", "her"], ["taken", "her"], ["stuck", "her"], ["selected", "moved"]] as const) {
      const made = await s.ask("POST", "/sessions", { runtime: "hermes", profile });
      assert.equal(made.status, 200, made.text);
      chats[name] = made.json.key;
      await ask(s, chats[name]!, `first-${name}`);
      assert.ok(settled(s, chats[name]!), `${name} answered`);
    }
    // What a station from before left of a chat it opened such a conversation in: turn after turn refused.
    for (const _ of [1, 2]) {
      await ask(s, chats.stuck!, "be-refused");
      assert.ok(!settled(s, chats.stuck!), "refused");
    }
    const before = Object.fromEntries(Object.entries(chats).map(([name, key]) => [name, conversation(s, key)]));
    const gone = join(s.data, "no-such-machine", "homes", "her", "hermes");
    // What a chat brought here has: its transcript, naming the home it began in; no conversation in that home.
    const names = (name: string, home: string) => {
      const at = join(s.data, "transcripts", "hermes", `${before[name]}.jsonl`);
      const [first, ...rest] = readFileSync(at, "utf8").split("\n");
      assert.equal(JSON.parse(first!).hermesHome, own, "the transcript names its home");
      writeFileSync(at, [JSON.stringify({ ...JSON.parse(first!), hermesHome: home }), ...rest].join("\n"));
    };
    await again(twins, s, () => {
      for (const name of ["lost", "foreign", "taken", "stuck"]) rmSync(join(own, "kept", before[name]!));
      names("foreign", gone);
      names("taken", other);
      names("stuck", gone);
      config.profiles.find((p: any) => p.id === "moved").env.HERMES_HOME = chosen;
      writeFileSync(file, JSON.stringify(config));
    });
    for (const [name, key] of Object.entries(chats)) await ask(s, key, `second-${name}`);
    const heard = (prompt: string) => said(s).filter((l) => l.prompt === prompt);
    for (const name of ["lost", "foreign", "taken", "stuck"]) {
      const now = conversation(s, chats[name]!);
      assert.notEqual(now, before[name], `${name}: a new conversation`);
      assert.deepEqual(heard(`second-${name}`), [{ home: own, prompt: `second-${name}`, session: now, told: true }], `${name}: in its account's own home, told once`);
      assert.ok(settled(s, chats[name]!), `${name} answered`);
    }
    assert.ok(!existsSync(gone), "a home that is not here is not made");
    assert.deepEqual(said(s).filter((l) => l.home === other).map((l) => l.found), [false], "another account's home is only asked for it");
    assert.deepEqual(heard("second-selected"), [{ home: join(s.data, "homes", "moved", "hermes"), prompt: "second-selected", session: before.selected, told: false }], "one whose home is here goes on in it");
    // (and each new one is loaded again as any other)
    await again(twins, s, () => {});
    await ask(s, chats.taken!, "third-taken");
    assert.deepEqual(heard("third-taken").map((l) => [l.home, l.told]), [[own, false]], "the new conversation goes on");
  } finally {
    await twins.stop();
  }
});
