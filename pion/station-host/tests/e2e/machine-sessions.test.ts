// The machine's own Claude Code and Codex sessions over the member door (usage.ts GET /machine-sessions, GET
// /machine-sessions/:runtime/:id; hub.ts POST /machine-sessions, lifecycle.ts `continueMachineSession`): listed and
// read from the station's HOME, one gone on with in a chat of its own (its transcript copied where the station's
// runtimes keep theirs, its chat told what it continues) that resumes it there, asked again answered with that chat.
// Under scripts/native.ts run (mesh runner), as drive-members.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a member lists the machine's own sessions, reads one and goes on with it in a chat", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // The machine's HOME: a Claude Code session in a folder still there, one whose folder went, a Codex one.
  const home = fresh("home");
  const project = fresh("project");
  const id = "11111111-aaaa-bbbb-cccc-000000000001";
  const goneId = "22222222-aaaa-bbbb-cccc-000000000002";
  const codexId = "0199aaaa-bbbb-cccc-dddd-eeeeffff0000";
  const projects = join(home, ".claude", "projects", "-project");
  mkdirSync(projects, { recursive: true });
  const lines = (records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(join(projects, `${id}.jsonl`), lines([
    { type: "user", cwd: project, timestamp: "2026-12-01T00:00:02.000Z", message: { content: "fix the build" } },
    { type: "assistant", cwd: project, timestamp: "2026-12-01T00:00:06.000Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Fixed." }] } },
  ]));
  writeFileSync(join(projects, `${goneId}.jsonl`), lines([{ type: "user", cwd: join(project, "gone"), timestamp: "2026-12-01T00:00:01.000Z", message: { content: "elsewhere" } }]));
  const rollouts = join(home, ".codex", "sessions", "2026", "12", "01");
  mkdirSync(rollouts, { recursive: true });
  writeFileSync(join(rollouts, `rollout-2026-12-01T00-00-00-${codexId}.jsonl`), lines([
    { type: "session_meta", payload: { id: codexId, cwd: project } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello codex" }] } },
  ]));

  const out = fresh("out");
  const station = await launch(a.data, a.app, { HOME: home, PATH: binOf("machine"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };

    // Listed, none gone on with yet; one read, its latest words as asked.
    const listed = await ask("GET", "/machine-sessions");
    assert.equal(listed.status, 200, listed.text);
    const byId = Object.fromEntries(listed.json.sessions.map((s: any) => [s.id, s]));
    assert.deepEqual(Object.keys(byId).sort(), [codexId, id, goneId].sort());
    assert.equal(byId[id].runtime, "claude");
    assert.equal(byId[id].cwd, project);
    assert.equal(byId[id].session, null);
    assert.equal(byId[codexId].runtime, "codex");
    assert.equal(byId[id].path, undefined, "its path is not said");
    const shown = await ask("GET", `/machine-sessions/claude/${id}?limit=1`);
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json.session.id, id);
    assert.equal((await ask("GET", "/machine-sessions/claude/nope")).status, 404);

    // Refused as Node refuses: a runtime of none, a session the machine has not, a folder gone, no profile of Codex.
    assert.deepEqual((await ask("POST", "/machine-sessions", { runtime: "x", id })).json, { error: "runtime must be claude, codex or dsh" });
    const missing = await ask("POST", "/machine-sessions", { runtime: "claude", id: "nope" });
    assert.deepEqual([missing.status, missing.json], [404, { error: "No such local session: nope" }]);
    const gone = await ask("POST", "/machine-sessions", { runtime: "claude", id: goneId });
    assert.deepEqual([gone.status, gone.json], [400, { error: `Its original directory ${join(project, "gone")} no longer exists` }]);
    const codex = await ask("POST", "/machine-sessions", { runtime: "codex", id: codexId });
    assert.deepEqual([codex.status, codex.json], [400, { error: "No Profile can run Codex" }]);
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n, 0, "nothing made of a refusal");

    // Gone on with: a chat of its own on its folder and its runtime's conversation, named as the machine named it.
    const made = await ask("POST", "/machine-sessions", { runtime: "claude", id });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(Object.keys(made.json), ["key", "thread"]);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const row = one<any>("SELECT runtime, profile, profile_pinned, model, cwd, runtime_session_id, title, created_by, ws FROM sessions WHERE key = ?", key);
    assert.deepEqual({ ...row }, { runtime: "claude", profile: "p", profile_pinned: 0, model: "claude-opus-5-5", cwd: project, runtime_session_id: id, title: "fix the build", created_by: "lin@example.com", ws: null });
    assert.equal(one<{ home: string }>("SELECT home FROM threads WHERE id = ?", thread)?.home, key, "its own chat");
    const copy = join(a.data, "transcripts", "claude", "-project", `${id}.jsonl`);
    assert.equal(readFileSync(copy, "utf8"), readFileSync(join(projects, `${id}.jsonl`), "utf8"), "its transcript copied where the station's runtimes keep theirs");
    assert.ok(!existsSync(`${copy}.part`));
    const notice = one<{ n: number; text: string; notice: string }>("SELECT n, text, notice FROM entries WHERE thread = ? AND author_kind = 'station'", thread)!;
    const code = JSON.parse(notice.notice);
    assert.equal(code.key, "station.session.continued");
    assert.match(code.args.link, new RegExp(`^\\?history=${key.replace(/[:]/g, "\\:")}&entry=\\d+$`));
    assert.deepEqual([code.args.runtime, code.args.cwd], ["Claude Code", project]);
    assert.equal(notice.text, `Continues the local Claude Code session in ${project} · [View earlier conversation](${code.args.link})`);
    assert.equal(one<{ n: number }>("SELECT n FROM reads WHERE viewer = 'lin@example.com' AND thread = ?", thread)?.n, notice.n, "read to there by who made it");

    // Asked again: the chat going on with it; listed with it.
    const again = await ask("POST", "/machine-sessions", { runtime: "claude", id });
    assert.deepEqual([again.status, again.json.key, again.json.thread.id], [200, key, thread]);
    assert.equal((await ask("GET", "/machine-sessions")).json.sessions.find((s: any) => s.id === id)?.session, key);

    // Its first message goes on in the machine's conversation.
    assert.equal((await ask("POST", `/threads/${thread}/messages`, { text: "go on" })).status, 200);
    await given("resumed", () => existsSync(join(out, "started")) && readFileSync(join(out, "started"), "utf8").includes(`a resume ${id}`), station.err);
  } finally {
    ep.close();
  }
});
