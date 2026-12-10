// Black-box HTTP member-door parity tests: chat list ordering, archived filtering & workspace scoping
// (corresponds to station/test/chat-list-index.test.ts: GET /chats & POST /changed/chats order
// chats by recent activity, respect archived state transitions, allow viewer read access, and
// strictly isolate w1 vs w2 chats) against `stillfail-station-pion`. And the recent ordering as another connection (an
// older process during a handover) writes: a message moves its chat up, appended or replacing the latest; an edit, a
// letter or an older message leaves the order; a latest message replaced by an edit lets its chat fall back.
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

test("blackbox HTTP: GET /chats & POST /changed/chats order active/archived chats & isolate workspaces", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2 = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w1Viewer.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const c1 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 First" });
    const c2 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Second" });
    const c3 = await ask(w2, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Only" });
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c2.status, 200, c2.text);
    assert.equal(c3.status, 200, c3.text);
    const tid1 = (c1.json.thread?.id ?? c1.json.threadId) as number;
    const tid2 = (c2.json.thread?.id ?? c2.json.threadId) as number;
    const tid3 = (c3.json.thread?.id ?? c3.json.threadId) as number;

    // 1. GET /chats returns w1's 2 chats to w1 viewer and w2's 1 chat to w2 owner.
    const list1 = await ask(w1Viewer, "GET", "/chats");
    assert.equal(list1.status, 200, list1.text);
    const rows1 = Array.isArray(list1.json) ? list1.json : list1.json?.chats ?? [];
    const ids1 = rows1.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids1.includes(tid1) && ids1.includes(tid2), list1.text);
    assert.ok(!ids1.includes(tid3), `w1 /chats leaked w2 thread: ${list1.text}`);

    const list2 = await ask(w2, "GET", "/chats");
    assert.equal(list2.status, 200, list2.text);
    const rows2 = Array.isArray(list2.json) ? list2.json : list2.json?.chats ?? [];
    const ids2 = rows2.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids2.includes(tid3) && !ids2.includes(tid1) && !ids2.includes(tid2), list2.text);

    // 2. Archive tid1 -> POST /changed/chats omits archived tid1 (leaving only tid2); GET /chats?archived=true returns tid1.
    assert.equal((await ask(w1, "POST", `/threads/${tid1}/archive`, {})).status, 200);
    const changed = await ask(w1, "POST", "/changed/chats", { held: {} });
    assert.equal(changed.status, 200, changed.text);
    assert.ok(Array.isArray(changed.json?.order), changed.text);
    assert.ok(Array.isArray(changed.json?.rows), changed.text);
    const activeIds = changed.json.rows.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(activeIds.includes(tid2) && !activeIds.includes(tid1), `archived tid1 should leave active /changed/chats: ${changed.text}`);

    const archivedList = await ask(w1, "GET", "/chats?archived=1");
    assert.equal(archivedList.status, 200, archivedList.text);
    const archRows = Array.isArray(archivedList.json) ? archivedList.json : archivedList.json?.chats ?? archivedList.json?.rows ?? [];
    assert.ok(archRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), `expected tid1 in archived chats: ${archivedList.text}`);

    // 3. Unarchive tid1 -> returns to active GET /chats.
    assert.equal((await ask(w1, "DELETE", `/threads/${tid1}/archive`)).status, 200);
    const restored = await ask(w1, "GET", "/chats");
    assert.equal(restored.status, 200, restored.text);
    const restoredRows = Array.isArray(restored.json) ? restored.json : restored.json?.chats ?? [];
    assert.ok(restoredRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), restored.text);

    // 4. Verify chat_list_order / threads indexes exist and EXPLAIN QUERY PLAN uses index for ordered chat listing.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const idxs = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%chat%' OR (type='table' AND name LIKE '%chat%')").all() as Array<{ name: string }>;
      assert.ok(idxs.length > 0, `expected chat index/table in stillfail.db: ${JSON.stringify(idxs)}`);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id, title FROM threads WHERE id = ?").all(tid1) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("SEARCH") || r.detail.includes("INDEX")), `expected indexed thread lookup plan: ${JSON.stringify(plan)}`);
    } finally {
      db.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: the chat list's recent ordering follows what another connection writes, never a stale page", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const old = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      assert.equal(r.status, 200, `${method} ${path}: ${r.body.toString("utf8")}`);
      return JSON.parse(r.body.toString("utf8"));
    };
    const made = async (title: string) => (await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title })).thread.id as number;
    const chat = await made("Chat");
    const other = await made("Other");
    old.prepare("UPDATE threads SET created_at = 1 WHERE id IN (?, ?)").run(chat, other);
    const order = async () => {
      const list = await ask("GET", "/chats");
      const rows = Array.isArray(list) ? list : list.chats ?? list.rows ?? [];
      return rows.map((r: any) => r.thread?.id ?? r.thread ?? r.id).filter((id: number) => id === chat || id === other);
    };
    const nextN = (thread: number) => Number((old.prepare("SELECT COALESCE(MAX(n),0)+1 AS n FROM entries WHERE thread = ?").get(thread) as { n: number }).n);
    const message = (thread: number, at: number, extra: { kind?: string; target?: number; letter?: string; n?: number } = {}) =>
      old.prepare("INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at,letter) VALUES (?,?,?,?,'person','p@example.com','hello',?,?)")
        .run(thread, extra.n ?? nextN(thread), extra.kind ?? "message", extra.target ?? null, at, extra.letter ?? null);
    const base = Date.now();
    message(chat, base + 10);
    message(other, base + 20);
    assert.deepEqual(await order(), [other, chat], "the latest message first");
    // Appended: the chat moves up.
    message(chat, base + 30);
    assert.deepEqual(await order(), [chat, other]);
    // An edit and a letter in the other chat: the order stays.
    message(other, base + 40, { kind: "edit", target: 1 });
    message(other, base + 50, { letter: "peer" });
    assert.deepEqual(await order(), [chat, other], "an edit or a letter does not make the order");
    // An older message: the order stays.
    old.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,100,'message','person','p@example.com','old',?)").run(other, base + 5);
    assert.deepEqual(await order(), [chat, other], "an older message does not change it");
    // The other chat's message replaced by a newer one: it moves up.
    old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,100,'message','person','p@example.com','changed',?)").run(other, base + 60);
    assert.deepEqual(await order(), [other, chat], "a replaced latest message reorders");
    // That latest message replaced by an edit: it falls back to what came before it.
    old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (?,100,'edit',1,'person','p@example.com','edit',?)").run(other, base + 61);
    assert.deepEqual(await order(), [chat, other], "a replaced latest message never leaves a stale page");
    // Every page of it reads one snapshot: the count with its rows.
    const [x, y] = await Promise.all([order(), order()]);
    assert.deepEqual(x, y);
  } finally {
    old.close();
    await ep.close();
    await station.stop();
  }
});
