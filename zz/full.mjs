// A station, its runner and the real Claude Code (its model API of this machine alone) all killed, as a message was just sent
// (open) or was just read in a turn under way (mid): what the model is given once the station is back.
// Usage: node full.mjs <station.exe> <runner.exe> <claude's directory> <open|mid> <together|first> <rounds>
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launcher, processes } from "./windows_station.mjs";
const [binary, runner, bin, kind, how, rounds] = process.argv.slice(2);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait(look, ms, what) { const end = Date.now() + ms; for (;;) { try { const g = await look(); if (g) return g; } catch {} if (Date.now() > end) { if (what) throw new Error("not in time: " + what); return null; } await pause(15); } }

const api = { reqs: [], mode: "answer", held: [], sleep: 2 };
const free = () => { for (const f of api.held.splice(0)) f(); };
const srv = createServer(async (q, s) => {
  s.on("error", () => {}); let b = ""; try { for await (const c of q) b += c; } catch { return; }
  if (q.method !== "POST") { s.writeHead(q.method === "HEAD" ? 200 : 404).end(); return; }
  let j = {}; try { j = JSON.parse(b); } catch {}
  if (q.url.includes("count_tokens")) { s.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}'); return; }
  if (!q.url.includes("/v1/messages")) { s.writeHead(404).end(); return; }
  const main = (j.tools?.length ?? 0) > 3, mode = main ? api.mode : "answer"; if (main) api.reqs.push(j);
  if (mode === "hold") await new Promise((r) => { api.held.push(r); setTimeout(r, 60000); });
  let block = { type: "text", text: "" }, delta = { type: "text_delta", text: "done" }, stop = "end_turn";
  if (mode === "tool") { api.mode = "hold"; block = { type: "tool_use", id: "toolu_" + randomUUID().replaceAll("-", "").slice(0, 20), name: j.tools.some((t) => t.name === "Bash") ? "Bash" : "PowerShell", input: {} }; delta = { type: "input_json_delta", partial_json: JSON.stringify({ command: `sleep ${api.sleep}`, description: "wait" }) }; stop = "tool_use"; }
  const ev = [["message_start", { message: { id: "msg_" + randomUUID().replaceAll("-", "").slice(0, 20), type: "message", role: "assistant", model: j.model ?? "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }], ["content_block_start", { index: 0, content_block: block }], ["content_block_delta", { index: 0, delta }], ["content_block_stop", { index: 0 }], ["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 2 } }], ["message_stop", {}]];
  try { s.writeHead(200, { "content-type": "text/event-stream" }); for (const [n, d] of ev) s.write(`event: ${n}\ndata: ${JSON.stringify({ type: n, ...d })}\n\n`); s.end(); } catch {}
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}`;
const told = (r, m) => JSON.stringify(r.messages).split(m).length - 1;

const root = await mkdtemp(join(tmpdir(), "zzfull-")), data = join(root, "data"), home = join(data, "homes", "cc");
await mkdir(home, { recursive: true }); await writeFile(join(data, "BUILD"), "");
await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", autoUpdate: false, profiles: [{ id: "cc", name: "cc", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] }));
await writeFile(join(home, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: base } }));
const path = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH");
const env = { [path]: `${bin};${process.env.PATH}`, STILLFAIL_RUNNER: runner, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_NO_DHT: "1", ANTHROPIC_BASE_URL: base, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
const stations = launcher(binary), port = 47000 + (process.pid % 900) * 2;
const db = (sql, ...a) => { const d = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };
let up, door, again = 0;
async function start() {
  for (let k = 0; ; k++) {
    up = await stations.start(data, [port, port + 1], env).catch((e) => { if (k === 5) throw e; return null; });
    if (up) { const s = up; const serving = (async () => { for (;;) { const m = await s.next("serving"); if (m.serving === "mcp") return `http://127.0.0.1:${m.port}/admin-api`; } })().catch(() => null);
      door = await Promise.race([serving, s.ended.then(() => null)]); if (door) return; }
    again++; if (k === 5) throw new Error("station does not serve");
  }
}
async function ask(p, body) { const a = await fetch(door + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); const t = await a.text(); if (!a.ok) throw new Error(`${p} ${a.status} ${t.slice(0, 300)}`); return t ? JSON.parse(t) : null; }
const open = () => db("SELECT count(*) AS c FROM turns WHERE ended_at IS NULL")[0].c;
const agents = () => [...processes(runner).values()].filter((p) => JSON.stringify(p).toLowerCase().replaceAll("\\\\", "\\").includes(bin.toLowerCase()) || JSON.stringify(p).toLowerCase().includes("stillfail-runner")).map((p) => p.pid);
async function runners() { const dir = join(data, "run", "runners"); const r = []; for (const f of await readdir(dir).catch(() => [])) if (f.endsWith(".json")) try { r.push(JSON.parse(await readFile(join(dir, f), "utf8")).runner); } catch {} return r; }
// (this lane's own: its runner, and the Claude Code that one started)
async function mine() { const all = processes(runner), ids = new Set((await runners()).filter((p) => JSON.stringify(all.get(p) ?? "").toLowerCase().includes("stillfail-runner"))); for (let more = true; more;) { more = false; for (const [pid, p] of all) { const parent = p.ppid ?? p.parent; if (!ids.has(pid) && ids.has(parent) && Number(parent) > 4) { ids.add(pid); more = true; } } } return [...ids]; }
const kill = (pids) => { for (const p of pids) try { process.kill(p, "SIGKILL"); } catch {} };
async function session(m) { let c = 0; const dir = join(home, "projects"); for (const f of await readdir(dir, { recursive: true }).catch(() => [])) if (f.endsWith(".jsonl")) for (const l of (await readFile(join(dir, f), "utf8")).split("\n")) if (l.includes(m)) { let e; try { e = JSON.parse(l); } catch { continue; } if (e.type === "user" || e.type === "attachment") c++; } return c; }
let step = "", began = Date.now(), last = 0;
const at = (s) => { step = s; };
async function keep(why) {
  const to = join(process.cwd(), "diag", `${kind}-${how}-${last}-${why}`); await mkdir(to, { recursive: true });
  try { await writeFile(join(to, "ps.json"), JSON.stringify([...processes(runner).values()])); } catch {}
  try { await writeFile(join(to, "db.json"), JSON.stringify({ now: new Date(), turns: db("SELECT * FROM turns ORDER BY rowid DESC LIMIT 6"), sessions: db("SELECT * FROM sessions"), entries: db("SELECT * FROM entries ORDER BY rowid DESC LIMIT 12"), deliveries: db("SELECT * FROM deliveries ORDER BY rowid DESC LIMIT 12") }, null, 1)); } catch (e) { console.log("zzkeep " + e.message); }
  await cp(data, join(to, "data"), { recursive: true, force: true }).catch((e) => console.log("zzcopy " + e.message));
  console.log(`zzkept ${why} ${last} step ${step} at ${new Date().toISOString()}`);
}
// (a round that hangs is told and ends this lane)
const dog = setInterval(async () => { if (Date.now() - began < 200000) return; clearInterval(dog); console.log(`zzhang ${kind} ${how} round ${last} step ${step}`); await keep("hang"); sum.broken++; console.log(`zzsum ${kind} ${how} ${JSON.stringify(sum)} hung`); process.exit(0); }, 5000);
const sum = { rounds: 0, gap: 0, "not in session at kill": 0, lost: 0, twice: 0, "in session, not given again": 0, broken: 0 };
try {
  await start();
  const made = await ask("/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "t" }), th = made.thread.thread?.id ?? made.thread.id;
  db("UPDATE sessions SET ws = ?", "0".repeat(26));
  const say = (text) => ask(`/threads/${th}/messages`, { text });
  for (let i = 0; i < Number(rounds); i++) {
    const off = (kind === "open" ? (how === "first" ? [0, 50] : [0, 5, 20, 60, 150, 400]) : how === "first" ? [0, 50] : [0, 5, 30])[i % (kind === "open" ? (how === "first" ? 2 : 6) : how === "first" ? 2 : 3)];
    began = Date.now(); last = i; at("warm");
    try {
      api.mode = "answer"; free(); let k = api.reqs.length; await say(`warm ${i}`);
      await wait(() => api.reqs.slice(k).some((r) => told(r, `warm ${i}`)), 60000, `warm ${i}`); await wait(() => open() === 0, 40000, `open ${i}`); await pause(400);
      at("message"); const M = `do-ZQX${i}-end`; k = api.reqs.length;
      if (kind === "mid") { api.mode = "tool"; await say(`start ${i}`); await wait(() => api.reqs.slice(k).some((r) => told(r, `start ${i}`)), 30000, "start"); await pause(800); k = api.reqs.length; } else api.mode = "hold";
      const theirs = await mine(); // (looking takes long there: before the message)
      await say(M);
      if (kind === "open") { await pause(off); kill([up.child.pid]); if (how === "first") { await pause(1500); } }
      else { await pause(400); if (how === "first") kill([up.child.pid]); await wait(() => api.reqs.slice(k).some((r) => told(r, M)), 20000); await pause(off); kill([up.child.pid]); }
      at("ended"); kill(theirs); await up.ended; at("left"); for (const left = [...await mine()]; left.length;) { kill(left.splice(0)); left.push(...await mine()); }
      at("restart"); const gap = db("SELECT count(*) AS c FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE e.text LIKE ? AND d.delivered_at IS NULL", `%${M}%`)[0].c > 0, had = await session(M), asked = api.reqs.slice(k).filter((r) => told(r, M)).length;
      api.mode = "answer"; free(); k = api.reqs.length; await start(); at("given");
      await wait(() => api.reqs.slice(k).some((r) => told(r, M)) && open() === 0, had ? 8000 : 20000); await pause(300);
      const given = Math.max(0, ...api.reqs.slice(k).map((r) => told(r, M))), has = await session(M);
      const r = { i, off, gap, asked, "in session": had, "given after": given, "session after": has, agents: theirs.length };
      sum.rounds++; sum.gap += gap; sum["not in session at kill"] += had === 0; const lost = !given && !has, twice = given > 1 || has > 1; sum.lost += lost; sum.twice += twice; sum["in session, not given again"] += !given && has === 1;
      console.log(`zzround ${kind} ${how} ${lost ? "LOST" : twice ? "TWICE" : "ok"} ${JSON.stringify(r)}`);
      if (lost || twice) { await keep(lost ? "lost" : "twice"); if (lost && await wait(() => api.reqs.slice(k).some((q) => told(q, M)), 45000)) console.log(`zzlate ${i} given after all`); }
    } catch (e) { sum.broken++; console.log(`zzround ${kind} ${how} BROKEN ${i} ${String(e.message).slice(0, 300)}`); await keep("broken"); if (sum.broken > 3) break; kill([up?.child.pid]); await up?.ended; kill(await mine()); await start(); }
  }
} catch (e) { sum.broken++; console.log(`zzfail ${kind} ${how} ${e.stack.slice(0, 600)}`); try { console.log("zzps " + JSON.stringify([...processes(runner).values()].slice(-3))); console.log("zzentries " + JSON.stringify(db("SELECT substr(text,1,200) AS t FROM entries ORDER BY rowid DESC LIMIT 4"))); } catch {} }
console.log(`zzsum ${kind} ${how} ${JSON.stringify(sum)} station started again ${again}`);
try { const all = processes(runner); console.log("zzleft " + JSON.stringify([...all.values()].filter((p) => p.command.includes("runner-copies") && !all.has(p.ppid)))); } catch {}
kill(await mine()); process.exit(0);
