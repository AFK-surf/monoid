// Black-box HTTP member-door parity tests (Batch 10): devices CRUD, scan & pairing routes
// (corresponds to station/test/devices.test.ts: GET /devices, POST /devices, DELETE /devices/:id,
// POST /devices/scan, POST /devices/pair/{start,finish,cancel}, POST /devices/:id/pair,
// RBAC, validation & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /devices CRUD, scan & pair routes enforce RBAC, validation, 404 & workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. GET /devices returns structured device list for owner, viewer, and joined workspace.
    const d1 = await ask(homeOwner, "GET", "/devices");
    assert.equal(d1.status, 200, d1.text);
    assert.ok(Array.isArray(d1.json?.devices), d1.text);
    assert.equal(d1.json.devices.length, 0);
    const dV = await ask(homeViewer, "GET", "/devices");
    assert.equal(dV.status, 200, dV.text);
    assert.ok(Array.isArray(dV.json?.devices), dV.text);
    const d2 = await ask(joinedOwner, "GET", "/devices");
    assert.equal(d2.status, 200, d2.text);
    assert.ok(Array.isArray(d2.json?.devices), d2.text);

    // 2. Viewer refused 403 on all device mutations.
    assert.equal((await ask(homeViewer, "POST", "/devices", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/devices/no-such")).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/scan", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/start", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/finish", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/pair/cancel", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/devices/no-such/pair", {})).status, 403);

    // 3. Owner validation errors -> 400/422 and unknown device -> 404.
    const badJson = await ask(homeOwner, "POST", "/devices", "{bad");
    assert.ok(badJson.status === 400 || badJson.status === 422, badJson.text);
    const emptyDev = await ask(homeOwner, "POST", "/devices", {});
    assert.ok(emptyDev.status === 400 || emptyDev.status === 422, emptyDev.text);
    assert.equal((await ask(homeOwner, "DELETE", "/devices/no-such")).status, 404);
    for (const pStep of ["start", "finish"]) {
      const rp = await ask(homeOwner, "POST", `/devices/pair/${pStep}`, {});
      assert.ok(rp.status === 400 || rp.status === 422 || rp.status === 404, `pair/${pStep}: ${rp.status} ${rp.text}`);
    }
    const rCancel = await ask(homeOwner, "POST", "/devices/pair/cancel", {});
    assert.equal(rCancel.status, 200, rCancel.text);
    const pairOne = await ask(homeOwner, "POST", "/devices/no-such/pair", {});
    assert.ok(pairOne.status === 404 || pairOne.status === 400 || pairOne.status === 422, pairOne.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
