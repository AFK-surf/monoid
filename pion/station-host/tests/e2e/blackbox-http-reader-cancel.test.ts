// Black-box HTTP member-door parity tests (Batch 9C): idempotency on reads vs writes & batch reads
// (corresponds to station/test/reader-cancel.test.ts: POST /changed/sessions under the same
// Idempotency-Key re-reads fresh state rather than caching stale read results, while POST /sessions
// under the same Idempotency-Key returns the exact same created session, and GET /threads/:id/entries
// returns fresh entries cleanly) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /changed/sessions re-reads under same Idempotency-Key while writes stay idempotent", { skip, timeout: 60000 }, async () => {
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

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const ep = await bound();
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
        ...extra,
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. POST /changed/sessions with an Idempotency-Key returns 0 sessions initially.
    const readKey = "idem-read-reuse-1";
    const before = await ask("POST", "/changed/sessions", { held: {} }, { "idempotency-key": readKey });
    assert.equal(before.status, 200, before.text);
    assert.deepEqual(before.json?.order, []);

    // 2. Create a session with its own write Idempotency-Key (retrying returns the same session).
    const writeKey = "idem-write-create-1";
    const s1 = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Fresh Read" }, { "idempotency-key": writeKey });
    assert.equal(s1.status, 200, s1.text);
    const s1Retry = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Fresh Read" }, { "idempotency-key": writeKey });
    assert.equal(s1Retry.status, 200, s1Retry.text);
    assert.equal(s1Retry.json?.key, s1.json?.key);

    // 3. Re-issuing POST /changed/sessions with the SAME readKey MUST re-read and see the new session!
    const after = await ask("POST", "/changed/sessions", { held: {} }, { "idempotency-key": readKey });
    assert.equal(after.status, 200, after.text);
    assert.deepEqual(after.json?.order, [s1.json.key]);

    // 4. GET /threads/:id/entries & GET /sessions/:key succeed cleanly.
    const tid = s1.json.thread.id as number;
    const entries = await ask("GET", `/threads/${tid}/entries`);
    assert.equal(entries.status, 200, entries.text);
    const sess = await ask("GET", `/sessions/${encodeURIComponent(s1.json.key)}`);
    assert.equal(sess.status, 200, sess.text);
    assert.equal(sess.json?.session?.key ?? sess.json?.key, s1.json.key);
  } finally {
    await ep.close();
    await station.stop();
  }
});
