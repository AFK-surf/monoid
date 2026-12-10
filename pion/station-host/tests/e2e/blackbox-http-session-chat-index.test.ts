// Black-box parity test of the session chat index (station/test/session-chat-index.test.ts, store.ts `sessionChat`):
// the chat a session is named by where it is named (the automatic decisions' recent checks and their summary), on a
// real `stillfail-station-pion`: the chat said in last across its chats, following each new word; with none said, the
// newest made; one chat alone read at once. How the index is kept (its batches, cursors,
// triggers, snapshots and versions) is the Pion store's own (`node_internal` in blackbox-suites.json).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: a session is named by the chat said in last across its chats, following each word; with none said by the newest made; one chat alone at once", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    // Its own chat, then another one it joins.
    const own = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Own chat" });
    assert.equal(own.status, 200, own.text);
    const key = own.json.key as string;
    const ownThread = own.json.thread.id as number;
    const other = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Joined chat" });
    assert.equal(other.status, 200, other.text);
    const joinedThread = other.json.thread.id as number;
    // A check of the session's (as the automatic decisions keep them): where the overview says which chat it names.
    let checks = 0;
    const checked = () => {
      const w = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
      try { w.prepare("INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)").run(key, Date.now(), JSON.stringify({ result: { selected: "keep" } })); } finally { w.close(); }
      checks++;
    };
    const named = async () => {
      const ov = await ask("GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      const recent = (ov.json?.automaticDecisions?.recent ?? []).filter((r: any) => r.session === key);
      return recent.length === checks ? recent[0]?.title ?? null : undefined;
    };
    const namedAs = (title: string | null, why: string) => given(why, async () => ((await named()) === title ? true : null), station.err);

    // 1. One chat alone: read at once.
    checked();
    await namedAs("Own chat", "a session of one chat named by it");
    // 2. Two chats, none said in: the newest made names it.
    assert.equal((await ask("POST", `/threads/${joinedThread}/sessions`, { session: key })).status, 200);
    checked();
    await namedAs("Joined chat", "with none said, the newest chat");
    // 3. Said in last: each new word moves it, across the chats (the agent's answer, in the chat it was asked in, waited
    //    for before the next word, so the last said is known).
    const answered = (thread: number, n: number) => given(`turn ${n} answered`, async () => ((await ask("GET", `/threads/${thread}/entries`)).text.includes(`a-reply-${n}`) ? true : null), station.err);
    assert.ok((await ask("POST", `/threads/${ownThread}/messages`, { text: "own word" })).status < 300);
    await answered(ownThread, 1);
    checked();
    await namedAs("Own chat", "the chat said in last");
    assert.ok((await ask("POST", `/threads/${joinedThread}/messages`, { text: "joined word" })).status < 300);
    await answered(joinedThread, 2);
    checked();
    await namedAs("Joined chat", "follows the newest word");

    // 4. Across surfaces: a Slack thread among its chats (its rows as a Slack connect keeps them), said in later, names
    //    it; its word made older, the still.fail chat said in last does; the Slack one left out, the chats it is still in;
    //    one it left still counts; none left, it names no chat.
    const now = Date.now();
    const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    let slack = 0;
    const w1 = db();
    try {
      slack = Number(w1.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES('slack','C1','100.1','Slack thread',?)").run(now).lastInsertRowid);
      w1.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'slack',?)").run(slack, key, now);
      w1.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(?,1,'message','100.2','person','U1','slack word',?)").run(slack, now + 60_000);
    } finally { w1.close(); }
    checked();
    await namedAs("Slack thread", "a Slack thread said in last");
    const w2 = db();
    try { w2.prepare("UPDATE entries SET at = 5 WHERE thread = ? AND n = 1").run(slack); } finally { w2.close(); }
    checked();
    await namedAs("Joined chat", "the Slack word made older");
    const w3 = db();
    try {
      w3.prepare("UPDATE entries SET at = ? WHERE thread = ? AND n = 1").run(now + 120_000, slack);
      w3.prepare("UPDATE thread_sessions SET left_at = ? WHERE thread = ? AND session = ?").run(now, slack, key);
    } finally { w3.close(); }
    checked();
    await namedAs("Slack thread", "a chat it left still counts");
    const w4 = db();
    try { w4.prepare("DELETE FROM thread_sessions WHERE thread = ? AND session = ?").run(slack, key); } finally { w4.close(); }
    checked();
    await namedAs("Joined chat", "the Slack thread left out, the chats it is still in");
    const w5 = db();
    try { w5.prepare("DELETE FROM thread_sessions WHERE session = ?").run(key); } finally { w5.close(); }
    checked();
    await namedAs("Own chat", "in no chat, it names none: its own title is said");

    // 5. Empty chats made at the same moment, of both surfaces: the higher thread id names it.
    const tie = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Tie own" });
    assert.equal(tie.status, 200, tie.text);
    const tieKey = tie.json.key as string;
    const w6 = db();
    let later = 0;
    try {
      later = Number(w6.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES('slack','C1','200.1','Tie slack',1)").run().lastInsertRowid);
      w6.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'slack',?)").run(later, tieKey, now);
      w6.prepare("UPDATE threads SET created_at = 1 WHERE id = ?").run(tie.json.thread.id);
      w6.prepare("INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)").run(tieKey, Date.now(), JSON.stringify({ result: { selected: "keep" } }));
    } finally { w6.close(); }
    assert.ok(later > tie.json.thread.id);
    await given("tied empty chats: the higher thread id", async () => {
      const ov = await ask("GET", "/overview");
      return (ov.json?.automaticDecisions?.recent ?? []).some((r: any) => r.session === tieKey && r.title === "Tie slack") ? true : null;
    }, station.err);
  } finally {
    await ep.close();
    await station.stop();
  }
});
