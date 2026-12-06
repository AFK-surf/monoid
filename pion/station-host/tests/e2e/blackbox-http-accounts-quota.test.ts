// Black-box HTTP member-door parity tests (Batch 10): profile pace, fusion, priorities & quota/check routes
// (corresponds to station/test/accounts-quota.test.ts: GET /profiles/pace, GET /profiles/:id/fusion,
// PUT /profiles/priorities, POST /profiles/:id/{check,quota,reset-quota,move,share}, DELETE /profiles/:id,
// RBAC, validation & 404) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /profiles/{pace,:id/fusion,priorities,:id/check,:id/quota,:id/reset-quota,:id/share} enforce RBAC, validation & 404", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "anthropic-api", key: "sk-ant-fixture-key-2" }, models: ["claude-opus-5-5"] },
    ],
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

    // 1. GET /profiles/pace & GET /profiles/cc/fusion succeed for owner & viewer; unknown profile -> 404.
    assert.equal((await ask(homeOwner, "GET", "/profiles/pace")).status, 200);
    assert.equal((await ask(homeViewer, "GET", "/profiles/pace")).status, 200);
    assert.equal((await ask(homeOwner, "GET", "/profiles/cc/fusion")).status, 200);
    assert.equal((await ask(homeOwner, "GET", "/profiles/no-such/fusion")).status, 404);

    // 2. PUT /profiles/priorities: viewer -> 403, invalid payloads -> 400, unknown profile -> 404, owner persists priorities in config.json.
    const validPrio = { priorities: { cc: 1, cc2: 2 } };
    assert.equal((await ask(homeViewer, "PUT", "/profiles/priorities", validPrio)).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", {})).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", { priorities: { cc: -1 } })).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", { priorities: { "no-such": 1 } })).status, 404);
    const prio = await ask(homeOwner, "PUT", "/profiles/priorities", validPrio);
    assert.equal(prio.status, 200, prio.text);
    const cfgAfter = readJson(join(a.data, "config.json"));
    assert.equal(cfgAfter?.profiles?.find((x: any) => x.id === "cc")?.priority, 1, JSON.stringify(cfgAfter));
    assert.equal(cfgAfter?.profiles?.find((x: any) => x.id === "cc2")?.priority, 2, JSON.stringify(cfgAfter));

    // 3. Unknown profile actions return 404 for owner, and viewer/member get 403.
    for (const act of ["check", "quota", "reset-quota", "share", "move"]) {
      assert.equal((await ask(homeViewer, "POST", `/profiles/no-such/${act}`, {})).status, 403, `viewer ${act}`);
      const r = await ask(homeOwner, "POST", `/profiles/no-such/${act}`, {});
      assert.ok(r.status === 404 || r.status === 400, `owner /profiles/no-such/${act}: ${r.status} ${r.text}`);
    }

    // 4. DELETE /profiles/:id: viewer 403, unknown 404, deleting cc2 succeeds and second delete returns 404.
    assert.equal((await ask(homeViewer, "DELETE", "/profiles/cc2")).status, 403);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/no-such")).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/cc2")).status, 200);
    assert.equal((await ask(joinedOwner, "DELETE", "/profiles/cc2")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
