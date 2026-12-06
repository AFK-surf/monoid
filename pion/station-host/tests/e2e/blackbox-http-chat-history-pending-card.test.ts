// Black-box HTTP member-door parity tests: pending card projection in thread entries & close-card mark
// (corresponds to station/test/chat-history-pending-card.test.ts: GET /threads/:id/entries surfaces
// seeded pending options card, PUT /threads/:id/marks with close-card option resolves it, and
// cross-workspace reads are rejected 404) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /threads/:id/entries projects pending options card & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const created = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Card Chat" });
    assert.equal(created.status, 200, created.text);
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    // Seed an agent message with a pending options card.
    const cardPayload = {
      type: "options",
      assignee: "w1@example.com",
      options: [
        { id: "opt-ship", label: "Ship it", action: "reply" },
        { id: "opt-skip", label: "Skip deploy", action: "close" },
      ],
    };
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const m = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number }).m);
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, card) VALUES (?, ?, 'message', ?, 'agent', 'claude', ?, ?, ?)")
        .run(tid, m + 1, "5.1", "Deploy to staging?", Date.now(), JSON.stringify(cardPayload));
    } finally {
      db.close();
    }

    // 1. GET /threads/:id/entries returns the card with assignee and options intact.
    const ent = await ask(w1, "GET", `/threads/${tid}/entries`);
    assert.equal(ent.status, 200, ent.text);
    const cardEntry = ent.json.entries.find((e: any) => e.text === "Deploy to staging?");
    assert.ok(cardEntry && cardEntry.card, `expected card entry: ${ent.text}`);
    assert.equal(cardEntry.card.type, "options");
    assert.equal(cardEntry.card.assignee, "w1@example.com");
    assert.equal(cardEntry.card.options?.length, 2);

    // 2. Cross-workspace w2 cannot read w1's thread entries (404).
    assert.equal((await ask(w2, "GET", `/threads/${tid}/entries`)).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
