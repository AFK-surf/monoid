// Black-box HTTP member-door parity tests (Batch 9A): PUT /diagnostics/settings
// (corresponds to station/test/log-export.test.ts: manager-only RBAC 403 for member/viewer,
// validation of boolean `logs`, toggling telemetry.logs off/on while preserving sibling
// telemetry fields in config.json, and overview.diagnostics projection) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: PUT /diagnostics/settings enforces manager RBAC, validates boolean & preserves sibling telemetry", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    telemetry: { errors: true },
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
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-a", email: "a@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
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

    // 1. Default diagnostics.logs is true in overview.
    const ov0 = await ask(owner, "GET", "/overview");
    assert.equal(ov0.status, 200, ov0.text);
    assert.deepEqual(ov0.json?.diagnostics, { logs: true });

    // 2. RBAC: member and viewer are refused 403.
    assert.equal((await ask(member, "PUT", "/diagnostics/settings", { logs: false })).status, 403);
    assert.equal((await ask(viewer, "PUT", "/diagnostics/settings", { logs: false })).status, 403);

    // 3. Validation: non-boolean logs and invalid JSON -> 400.
    assert.equal((await ask(owner, "PUT", "/diagnostics/settings", { logs: "no" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/diagnostics/settings", "{bad")).status, 400);

    // 4. Admin turns logs off -> 200, config.json preserves sibling telemetry.errors=true.
    const off = await ask(admin, "PUT", "/diagnostics/settings", { logs: false });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.json, { logs: false });
    assert.deepEqual(readJson(join(a.data, "config.json"))?.telemetry, { errors: true, logs: false });
    const ov1 = await ask(owner, "GET", "/overview");
    assert.deepEqual(ov1.json?.diagnostics, { logs: false });

    // 5. Owner turns logs back on -> 200, telemetry.logs removed while errors=true preserved.
    const on = await ask(owner, "PUT", "/diagnostics/settings", { logs: true });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(on.json, { logs: true });
    assert.deepEqual(readJson(join(a.data, "config.json"))?.telemetry, { errors: true });
    const ov2 = await ask(owner, "GET", "/overview");
    assert.deepEqual(ov2.json?.diagnostics, { logs: true });
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
