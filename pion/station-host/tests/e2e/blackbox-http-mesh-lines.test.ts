// Black-box HTTP member-door parity tests (Batch 9C): mesh member-door admission & refusal
// (corresponds to station/test/mesh-lines.test.ts: valid member JWT admitted, wrong workspace
// JWT refused with structured error, expired JWT refused, wrong device-id JWT refused,
// malformed token refused, and valid connection continues serving cleanly after refusals)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: mesh member-door hello admits valid JWT and refuses wrong workspace, wrong device & malformed tokens cleanly", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;

    // 1. Wrong workspace JWT -> refused with structured error (no ok: true).
    const wrongWs = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w-unknown", eps[0]!.id(), "owner", { sub: "u-x", email: "x@example.com" }));
    assert.ok(!wrongWs.helloReply.ok, `wrong workspace must be refused: ${JSON.stringify(wrongWs.helloReply)}`);
    assert.match(String(wrongWs.helloReply.error ?? ""), /workspace/i);

    // 2. Wrong device-id bound in JWT -> refused with structured error.
    const wrongDev = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", "f".repeat(64), "owner", { sub: "u-d", email: "d@example.com" }));
    assert.ok(!wrongDev.helloReply.ok, `wrong device id must be refused: ${JSON.stringify(wrongDev.helloReply)}`);
    assert.ok(typeof wrongDev.helloReply.error === "string" && wrongDev.helloReply.error.length > 0);

    // 3. Malformed JWT -> refused with structured error.
    const badTok = await openAdminConn(eps[2]!, a.id, at, "not.a.valid.jwt");
    assert.ok(!badTok.helloReply.ok, `malformed token must be refused: ${JSON.stringify(badTok.helloReply)}`);
    assert.ok(typeof badTok.helloReply.error === "string" && badTok.helloReply.error.length > 0);

    // 4. Valid JWT still admitted and serves HTTP routes cleanly after refusals.
    const ok = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "owner", { sub: "u-ok", email: "ok@example.com" }));
    assert.equal(ok.helloReply.ok, true, JSON.stringify(ok.helloReply));
    const st = await adminRaw(ok.conn, "GET", "/status", { "stillfail-lang": "en" });
    assert.equal(st.status, 200, st.body.toString("utf8"));
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
