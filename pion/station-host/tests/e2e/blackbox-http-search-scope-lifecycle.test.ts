// Black-box HTTP member-door parity tests: search scope lifecycle across create, rename & delete
// (corresponds to station/test/search-scope-lifecycle.test.ts: GET /search?kinds=chat reflects
// newly created chats, title updates, session deletion removal, and strict w1 vs w2 workspace scope)
// against `stillfail-station-pion`. And every page of a chat search, for a joined workspace's member and the home's,
// as the chats' documents, made here of the same store (`chatDocs`), and `pick` (search/match.ts) give it: shared,
// public, orphan and other workspaces' chats, unusual identities, through a session moving between workspaces, a chat
// joined and rehomed, a session removed.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/test/support/mesh/endpoint.ts";
import { type Asker, type Doc, pick, sees } from "../../../../station/test/support/search/match.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// What a search of chats alone looks through, by the rule itself, every chat read with no index of the station's: a
/// chat is in the workspace of its home session where that is one of its members, else of its first member still there,
/// else in the station's home one. (None here has a message, nor a session a title or a model.)
function chatDocs(db: DatabaseSync, asker: Asker): Doc[] {
  const members = db.prepare("SELECT s.key, s.ws FROM thread_sessions t JOIN sessions s ON s.key = t.session WHERE t.thread = ? ORDER BY t.joined_at, t.rowid");
  const threads = db.prepare("SELECT id, title, created_at, channel, home FROM threads ORDER BY id").all() as { id: number; title: string; created_at: number; channel: string; home: string | null }[];
  return threads.flatMap((t) => {
    const of = members.all(t.id) as { key: string; ws: string | null }[];
    const ws = (of.find((s) => s.key === t.home) ?? of[0])?.ws ?? null;
    if (!sees({ ws }, asker)) return [];
    return [{ key: `c:${t.id}`, kind: "chat", ws, title: t.title, body: "", at: t.created_at, ref: { thread: t.id, surface: "slack", archived: false, channel: t.channel } }];
  });
}

test("blackbox HTTP: GET /search?kinds=chat tracks chat create, rename, delete & strict workspace scope", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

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

    // 1. Create a chat with unique title in w1 -> found by w1 search, invisible to w2 search.
    const created = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "ScopedQuasarOriginal" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    const hitW1 = await ask(w1, "GET", "/search?q=ScopedQuasarOriginal&kinds=chat");
    assert.equal(hitW1.status, 200, hitW1.text);
    assert.ok(hitW1.text.includes("ScopedQuasarOriginal"), hitW1.text);

    const hitW2 = await ask(w2, "GET", "/search?q=ScopedQuasarOriginal&kinds=chat");
    assert.equal(hitW2.status, 200, hitW2.text);
    assert.ok(!hitW2.text.includes("ScopedQuasarOriginal"), `w2 leaked w1 chat: ${hitW2.text}`);

    // 2. Rename chat via PUT /threads/:id/title -> new title searchable, old title no longer matches.
    const renamed = await ask(w1, "PUT", `/threads/${tid}/title`, { title: "ScopedQuasarRenamed" });
    assert.equal(renamed.status, 200, renamed.text);
    const hitNew = await ask(w1, "GET", "/search?q=ScopedQuasarRenamed&kinds=chat");
    assert.equal(hitNew.status, 200, hitNew.text);
    assert.ok(hitNew.text.includes("ScopedQuasarRenamed"), hitNew.text);

    // 3. Delete session -> removed from chat search.
    const del = await ask(w1, "DELETE", `/sessions/${encodeURIComponent(skey)}`);
    assert.equal(del.status, 200, del.text);
    const hitGone = await ask(w1, "GET", "/search?q=ScopedQuasarRenamed&kinds=chat");
    assert.equal(hitGone.status, 200, hitGone.text);
    assert.ok(!hitGone.text.includes("ScopedQuasarRenamed"), `deleted chat still appeared in search: ${hitGone.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: chat search pages hold the chats of each asker's workspaces through scope changes and unusual identities", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", autoArchiveDays: 0, slackArchiveDays: 0 });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bind(), await bind()];
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const reader = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u1", email: "u1@example.com" }));
    const joined = await openAdminConn(eps[1]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u2", email: "u2@example.com" }));
    assert.ok(home.helloReply.ok && joined.helloReply.ok);
    const session = (key: string, ws: string | null) =>
      db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES(?,'ember','thread','claude','cc','/work',?,1,1,?)").run(key, `tok-${key.length}-${randomBytes(4).toString("hex")}`, ws);
    const chat = (ts: string, homeKey: string | null, ...members: string[]) => {
      db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at,home) VALUES('ember','CHAT',?,'needle',1,?)").run(ts, homeKey);
      const id = Number((db.prepare("SELECT id FROM threads WHERE thread_ts = ?").get(ts) as { id: number }).id);
      for (const m of members) db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'ember',1)").run(id, m);
      return id;
    };
    for (const [key, ws] of [["mine", "w2"], ["away", "w9"], ["public", "*"], ["old", null], ["unicode", "工作区"], ["nul\0member", "w2"], ["surrogate\ud800", "w2"]] as const) session(key, ws);
    // 600 chats in turn of the joined workspace (also the public one's), the public one's, nobody's, another's.
    db.exec("BEGIN");
    for (let i = 0; i < 600; i++) {
      const owner = (["mine", "public", null, "away"] as const)[i % 4] ?? null;
      chat(`page-${i}`, owner, ...(owner === null ? [] : owner === "mine" ? ["mine", "public"] : [owner]));
    }
    chat("home-not-member", "away", "mine");
    chat("orphan", "away");
    chat("unknown", "away", "missing");
    chat("unicode", "unicode", "unicode");
    chat("nul", "away", "nul\0member");
    chat("surrogate", "away", "surrogate\ud800");
    const moving = chat("moving", "away", "away");
    db.exec("COMMIT");
    const askers = [
      { conn: joined, asker: { workspace: "w2", home: false, scopes: [] as string[] } },
      { conn: home, asker: { workspace: "w1", home: true, scopes: [] as string[] } },
    ];
    // (which session a hit opens, `chat`, is left out: the scope is what is compared)
    const strip = (groups: any[]) => groups.map((g) => ({ ...g, hits: g.hits.map(({ link: _link, chat: _chat, ...h }: any) => h) }));
    const compare = async (when: string) => {
      for (const { conn, asker } of askers) {
        const docs = chatDocs(reader, asker);
        for (const offset of [0, 125, 255, 300]) {
          const r = await adminRaw(conn.conn, "GET", `/search?q=needle&kinds=chat&limit=80&offset=${offset}`, { "stillfail-lang": "en" });
          assert.equal(r.status, 200, r.body.toString());
          const pion = strip(JSON.parse(r.body.toString("utf8")).groups);
          const wanted = strip(pick(docs, ["needle"], asker, { limit: 80, offset }));
          assert.deepEqual(pion, wanted, `${when}: workspace=${asker.workspace} home=${asker.home} offset=${offset}`);
        }
      }
    };
    await compare("as made");
    // A session moving between workspaces: its chats with it.
    db.prepare("UPDATE sessions SET ws = 'w2' WHERE key = 'away'").run();
    await compare("moved in");
    db.prepare("UPDATE sessions SET ws = 'w9' WHERE key = 'away'").run();
    await compare("moved back");
    // A chat joined by the workspace's session and rehomed to it.
    db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'mine','ember',1)").run(moving);
    db.prepare("UPDATE threads SET home = 'mine' WHERE id = ?").run(moving);
    await compare("joined and rehomed");
    // The workspace's session removed.
    db.prepare("DELETE FROM sessions WHERE key = 'mine'").run();
    await compare("session removed");
    // A connection of an older process (its statements made before this station's writers, recursive triggers off or
    // on) replaces a membership by its rowid, moves a session in, and evicts another through its unique token: the
    // pages follow each.
    for (const recursive of [false, true]) {
      const old = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try {
        old.exec(`PRAGMA recursive_triggers = ${recursive ? "ON" : "OFF"}`);
        const k = recursive ? "r1" : "r0";
        session(`${k}-a`, "w2");
        session(`${k}-b`, "w9");
        const first = chat(`${k}-first`, `${k}-a`, `${k}-a`);
        const second = chat(`${k}-second`, `${k}-b`, `${k}-b`);
        const replaceMember = old.prepare("INSERT OR REPLACE INTO thread_sessions(rowid,thread,session,connect,joined_at) VALUES (?,?,?,'ember',1)");
        const replaceSession = old.prepare("UPDATE OR REPLACE sessions SET token = ? WHERE key = ?");
        const move = old.prepare("UPDATE sessions SET ws = ? WHERE key = ?");
        await compare(`recursive=${recursive}: made`);
        const rowid = (old.prepare("SELECT rowid AS n FROM thread_sessions WHERE thread = ? AND session = ?").get(first, `${k}-a`) as { n: number }).n;
        replaceMember.run(rowid, second, `${k}-a`);
        move.run("w2", `${k}-b`);
        await compare(`recursive=${recursive}: membership replaced, session moved in`);
        const tokenOfA = (old.prepare("SELECT token FROM sessions WHERE key = ?").get(`${k}-a`) as { token: string }).token;
        replaceSession.run(tokenOfA, `${k}-b`);
        assert.equal(old.prepare("SELECT 1 FROM sessions WHERE key = ?").get(`${k}-a`), undefined, "evicted by its token");
        await compare(`recursive=${recursive}: session evicted through its token`);
      } finally {
        old.close();
      }
    }
  } finally {
    reader.close();
    db.close();
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
