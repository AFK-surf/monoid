// Black-box HTTP member-door parity tests: cross-workspace vault isolation
// (corresponds to station/test/vault-elsewhere.test.ts: plain vault items saved in w1 are
// strictly isolated from w2 on GET /vault/plain, GET /vault/plain/item, and deletion attempts,
// and w2 can manage its own independent plain items) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/plain isolates secrets strictly between w1 and w2 workspaces", { skip, timeout: 60000 }, async () => {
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

    // 1. Save a plain secret in w1 (optimistic concurrency requires version: 0 on create; wrong version returns 409).
    const itemId = "i_01J00000000000000000000009";
    const nowSec = Math.floor(Date.now() / 1000);
    const conflict = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 3,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json?.code, "vault_conflict");

    const putW1 = await ask(w1, "PUT", "/vault/plain", {
      id: itemId,
      version: 0,
      at: nowSec,
      kind: "token",
      name: "w1-only-secret",
      notes: "",
      fields: { value: "top-secret-w1" },
    });
    assert.equal(putW1.status, 200, putW1.text);

    // 2. w1 sees w1-only-secret in GET /vault/plain and GET /vault/plain/item; w2 sees neither.
    const listW1 = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1.status, 200, listW1.text);
    assert.ok(listW1.text.includes(itemId), listW1.text);

    const listW2 = await ask(w2, "GET", "/vault/plain");
    assert.equal(listW2.status, 200, listW2.text);
    assert.ok(!listW2.text.includes(itemId), `w2 /vault/plain leaked w1 secret: ${listW2.text}`);

    const itemW2 = await ask(w2, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`);
    assert.equal(itemW2.status, 404, `w2 must get 404 for w1 plain item: ${itemW2.text}`);

    // 3. w2 attempting to overwrite/delete w1's item id does not affect w1's secret.
    await ask(w2, "PUT", "/vault/plain", { id: itemId, version: 1, at: nowSec, deleted: true });
    const listW1After = await ask(w1, "GET", "/vault/plain");
    assert.equal(listW1After.status, 200, listW1After.text);
    assert.ok(listW1After.text.includes(itemId), `w2 delete must not affect w1: ${listW1After.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
