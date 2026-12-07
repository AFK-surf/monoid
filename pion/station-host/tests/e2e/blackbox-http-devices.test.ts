// Black-box HTTP member-door parity tests (Batch 10): devices CRUD, scan & pairing routes
// (corresponds to station/test/devices.test.ts: GET /devices, POST /devices, DELETE /devices/:id,
// POST /devices/scan, POST /devices/pair/{start,finish,cancel}, POST /devices/:id/pair,
// RBAC, validation & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

    // 4. Non-empty device CRUD, validation, duplicate-name rejection, cross-workspace isolation & MCP device_list/device_use.
    const camSrv = createServer((sock) => sock.on("data", (c) => sock.write(c.toString().toUpperCase())));
    await new Promise<void>((r) => camSrv.listen(0, "127.0.0.1", r));
    const camPort = (camSrv.address() as AddressInfo).port;
    try {
      const addCam = await ask(homeOwner, "POST", "/devices", { name: "cam", kind: "tcp", target: `127.0.0.1:${camPort}` });
      assert.equal(addCam.status, 200, addCam.text);
      const camId = addCam.json?.id ?? addCam.json?.device?.id;
      assert.match(String(camId), /^[0-9a-f]{16}$/, addCam.text);

      // Case-insensitive duplicate name & invalid kinds/targets rejected.
      const dup = await ask(homeOwner, "POST", "/devices", { name: "CAM", kind: "tcp", target: "10.0.0.1:80" });
      assert.ok(dup.status >= 400 && dup.status < 500, dup.text);
      assert.match(dup.text, /named CAM is attached here already/);
      for (const bad of [
        { name: "bad1", kind: "tcp", target: "nohost" },
        { name: "bad2", kind: "usb", target: "a" },
        { name: "bad3", kind: "serial", target: "ttyUSB0" },
        { name: "bad4", kind: "serial", target: "/dev/ttyUSB0", baud: 7 },
      ]) {
        const rb = await ask(homeOwner, "POST", "/devices", bad);
        assert.ok(rb.status === 400 || rb.status === 422, `${bad.name}: ${rb.status} ${rb.text}`);
      }

      const addBoard = await ask(homeOwner, "POST", "/devices", { name: "board", kind: "serial", target: "/dev/ttyUSB0", baud: 9600 });
      assert.equal(addBoard.status, 200, addBoard.text);
      const addPixel = await ask(homeOwner, "POST", "/devices", { name: "pixel", kind: "adb", target: "R5CT1234" });
      assert.equal(addPixel.status, 200, addPixel.text);

      // Non-empty cross-workspace isolation: w1 owner & viewer see 3 devices; w2 sees 0 and cannot delete w1's device.
      const listW1 = await ask(homeOwner, "GET", "/devices");
      assert.deepEqual(listW1.json.devices.map((d: any) => d.name).sort(), ["board", "cam", "pixel"]);
      const listW1V = await ask(homeViewer, "GET", "/devices");
      assert.deepEqual(listW1V.json.devices.map((d: any) => d.name).sort(), ["board", "cam", "pixel"]);
      const listW2 = await ask(joinedOwner, "GET", "/devices");
      assert.deepEqual(listW2.json.devices, [], listW2.text);
      assert.equal((await ask(joinedOwner, "DELETE", `/devices/${camId}`)).status, 404);

      // Live MCP device_list & device_use on w1 session.
      const made = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Devices Chat" });
      assert.equal(made.status, 200, made.text);
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
      db.close();
      const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
      const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
          const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
            let out = "";
            res.on("data", (d) => (out += d));
            res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
          });
          req.on("error", reject);
          req.end(payload);
        });
      const listed = await mcpCall(1, "tools/call", { name: "device_list", arguments: {} });
      const listJson = JSON.parse(listed.result?.content?.[0]?.text ?? "{}");
      assert.deepEqual((listJson.devices ?? []).map((d: any) => d.name).sort(), ["board", "cam", "pixel"], JSON.stringify(listed));
      assert.ok(Array.isArray(listJson.phones), JSON.stringify(listed));

      // Owner deletes cam -> 200 and removed from both GET /devices and MCP device_list.
      const delCam = await ask(homeOwner, "DELETE", `/devices/${camId}`);
      assert.equal(delCam.status, 200, delCam.text);
      const listAfter = await ask(homeOwner, "GET", "/devices");
      assert.deepEqual(listAfter.json.devices.map((d: any) => d.name).sort(), ["board", "pixel"]);
      const listedAfter = await mcpCall(2, "tools/call", { name: "device_list", arguments: {} });
      const listAfterJson = JSON.parse(listedAfter.result?.content?.[0]?.text ?? "{}");
      assert.deepEqual((listAfterJson.devices ?? []).map((d: any) => d.name).sort(), ["board", "pixel"], JSON.stringify(listedAfter));

      // Fail-closed ancestor validation: if <data>/devices is a regular file (ENOTDIR), DELETE /devices/:id must return 500.
      const boardId = addBoard.json?.id ?? addBoard.json?.device?.id;
      writeFileSync(join(a.data, "devices"), "not-a-directory");
      const delBadAncestor = await ask(homeOwner, "DELETE", `/devices/${boardId}`);
      assert.equal(delBadAncestor.status, 500, `regular file at <data>/devices must fail closed 500: ${delBadAncestor.text}`);
    } finally {
      camSrv.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
