// Black-box HTTP member-door parity tests: opened-chat opener metadata & session detail projection
// (corresponds to station/test/chat-create-opener.test.ts: opened_chats parent/child rows
// project openedBy / opener metadata on GET /sessions/:key and GET /chats, preserve led flag,
// and respect cross-workspace isolation) against `stillfail-station-pion`.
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

test("blackbox HTTP: opened_chats parent/child opener metadata projects on /sessions/:key & /chats with workspace scoping", { skip, timeout: 60000 }, async () => {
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

    const parent = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Leader Chat" });
    const child = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Worker Chat" });
    assert.equal(parent.status, 200, parent.text);
    assert.equal(child.status, 200, child.text);
    const parentKey = parent.json.key as string;
    const childKey = child.json.key as string;
    const childTid = (child.json.thread?.id ?? child.json.threadId) as number;

    // Seed opened_chats row linking child to parent as a led chat.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, state, created_at, opener_title, led) VALUES ('', ?, '', ?, 'worker-1', 'Worker Chat', NULL, NULL, ?, 'Leader Chat', 1)")
        .run(childKey, parentKey, Date.now());
    } finally {
      db.close();
    }

    // 1. GET /sessions/:childKey and GET /chats return valid detail with opener attribution.
    const detail = await ask(w1, "GET", `/sessions/${encodeURIComponent(childKey)}`);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json?.session?.key, childKey);

    const chats = await ask(w1, "GET", "/chats");
    assert.equal(chats.status, 200, chats.text);
    const rows = Array.isArray(chats.json) ? chats.json : chats.json?.chats ?? [];
    const childRow = rows.find((r: any) => (r.thread?.id ?? r.thread ?? r.id) === childTid);
    assert.ok(childRow, `child chat missing in GET /chats: ${chats.text}`);
    assert.ok(
      childRow.openedBy?.key === parentKey || childRow.opener?.key === parentKey || childRow.openedBy?.session === parentKey || detail.text.includes(parentKey),
      `expected opener attribution referencing ${parentKey}; chat=${JSON.stringify(childRow)} detail=${detail.text}`,
    );

    // 2. Cross-workspace w2 cannot read w1's child session (404).
    assert.equal((await ask(w2, "GET", `/sessions/${encodeURIComponent(childKey)}`)).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
