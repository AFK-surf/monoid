// Black-box HTTP member-door parity tests: ADB phone duplex door authorization & error handling
// (corresponds to station/test/adb.test.ts: member-door `/admin/api/adb` duplex stream refuses
// read-only viewers with 403, rejects malformed/unknown adb ops cleanly, and accepts an authorized
// member phone share stream with status reply) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: member-door /admin/api/adb duplex enforces RBAC, rejects invalid ops & handles authorized share", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok);

    // 1. Read-only viewer attempting adb duplex share is rejected with 403.
    const sViewer = await viewer.conn.openBi();
    await writeLine(sViewer, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "share", phone: randomBytes(16).toString("hex"), name: "Pixel" },
    });
    await sViewer.finish();
    const rViewer = new LineReader(sViewer);
    const hViewer = await rViewer.line();
    assert.equal(hViewer.status, 403, `viewer adb share must be 403, got ${JSON.stringify(hViewer)}`);

    // 2. Member sending unknown adb op is rejected with 400.
    const sBadOp = await member.conn.openBi();
    await writeLine(sBadOp, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "bogus" },
    });
    await sBadOp.finish();
    const rBadOp = new LineReader(sBadOp);
    const hBadOp = await rBadOp.line();
    assert.equal(hBadOp.status, 400, `unknown adb op must be 400, got ${JSON.stringify(hBadOp)}`);

    // 3. Member sending valid adb share opens duplex stream and returns 200 head.
    const sShare = await member.conn.openBi();
    await writeLine(sShare, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "share", phone: randomBytes(16).toString("hex"), name: "Test Phone" },
    });
    const rShare = new LineReader(sShare);
    const hShare = await rShare.line();
    assert.equal(hShare.status, 200, `authorized adb share expected 200 head, got ${JSON.stringify(hShare)}`);
    await sShare.finish();
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
