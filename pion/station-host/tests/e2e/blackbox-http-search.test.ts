// Black-box HTTP member-door parity tests (Batch 10): search & search settings routes
// (corresponds to station/test/search.test.ts: GET /search query execution, empty query handling,
// PUT /search/settings RBAC & validation, and cross-workspace result isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /search & PUT /search/settings enforce RBAC, validation & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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

    // Create a uniquely named session in w1 and verify w1 search hits it while w2 sees zero hits.
    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "UniqueZephyrToken99" });
    assert.equal(s.status, 200, s.text);
    const sKey = s.json.key as string;
    const sTid = s.json.thread.id as number;
    const postMsg = await ask(homeOwner, "POST", `/threads/${sTid}/messages`, { text: "UniqueZephyrToken99 payload in w1" });
    assert.equal(postMsg.status, 200, postMsg.text);

    // 1. GET /search with query hits the w1 session/chat for owner & viewer; w2 gets zero hits (true isolation).
    await given("w1 search indexes UniqueZephyrToken99", async () => {
      const r = await ask(homeOwner, "GET", "/search?q=UniqueZephyrToken99");
      return r.status === 200 && (r.text.includes(sKey) || r.text.includes("UniqueZephyrToken99"));
    }, station.err);
    const q1 = await ask(homeOwner, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(q1.status, 200, q1.text);
    assert.ok(q1.text.includes(sKey) || q1.text.includes("UniqueZephyrToken99"), `w1 owner must hit w1 chat: ${q1.text}`);
    const qV = await ask(homeViewer, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(qV.status, 200, qV.text);
    assert.ok(qV.text.includes(sKey) || qV.text.includes("UniqueZephyrToken99"), `w1 viewer must hit w1 chat: ${qV.text}`);
    const q2 = await ask(joinedOwner, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(q2.status, 200, q2.text);
    assert.equal(q2.text.includes("UniqueZephyrToken99"), false, `w2 search must not leak w1 title: ${q2.text}`);
    assert.equal(q2.text.includes(sKey), false, `w2 search must not leak w1 session key: ${q2.text}`);

    // Missing query returns exact 400 with error message (never 500).
    const qEmpty = await ask(homeOwner, "GET", "/search");
    assert.equal(qEmpty.status, 400, qEmpty.text);
    assert.equal(qEmpty.json?.error, "search requires a query", qEmpty.text);

    // 2. PUT /search/settings: viewer & member refused 403; bad JSON / invalid personal -> 400; owner toggle persists.
    assert.equal((await ask(homeViewer, "PUT", "/search/settings", { personal: false })).status, 403);
    assert.equal((await ask(homeMember, "PUT", "/search/settings", { personal: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/search/settings", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/search/settings", { personal: "nope" })).status, 400);
    const setOff = await ask(homeOwner, "PUT", "/search/settings", { personal: false });
    assert.equal(setOff.status, 200, setOff.text);
    const setOn = await ask(homeOwner, "PUT", "/search/settings", { personal: true });
    assert.equal(setOn.status, 200, setOn.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
