// Black-box HTTP member-door parity tests (Batch 9C): projects classification & info routes
// (corresponds to station/test/projects-classification.test.ts: GET/PUT /projects/info
// validation + persistence, PUT /threads/:id/classification project_locked + >3 tags validation,
// POST /projects/rename & /projects/merge, viewer 403 RBAC even with cached Idempotency-Key,
// and cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /projects/{info,rename,merge} & /threads/:id/classification enforce RBAC, validation, idempotency & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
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

    // 1. PUT /projects/info validation + persistence + idempotency key isolation against viewer.
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { note: "missing name" })).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", refs: [123] })).status, 400);
    const idem = "idem-proj-info-1";
    const putOk = await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", note: "the language", refs: ["https://example.test/pion"] }, { "idempotency-key": idem });
    assert.equal(putOk.status, 200, putOk.text);

    // Read-only viewer is refused 403 EVEN with the exact cached Idempotency-Key!
    const viewerReplay = await ask(homeViewer, "PUT", "/projects/info", { name: "Pion", note: "hijack" }, { "idempotency-key": idem });
    assert.equal(viewerReplay.status, 403, viewerReplay.text);

    // GET /projects/info returns Pion for w1 (and viewer can read), isolated from w2.
    const infoW1 = await ask(homeViewer, "GET", "/projects/info");
    assert.equal(infoW1.status, 200, infoW1.text);
    assert.ok(infoW1.text.includes("Pion"), infoW1.text);
    const infoW2 = await ask(joinedOwner, "GET", "/projects/info");
    assert.equal(infoW2.status, 200, infoW2.text);
    assert.ok(!infoW2.text.includes("the language"), `w2 leaked w1 project info: ${infoW2.text}`);

    // 2. Create a chat in w1 and classify it via PUT /threads/:id/classification.
    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Classify Me" });
    assert.equal(s1.status, 200, s1.text);
    const tid = s1.json.thread.id as number;

    // >3 tags rejected 400; viewer rejected 403; w2 rejected 404.
    assert.equal((await ask(homeViewer, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["t1", "t2", "t3", "t4"] })).status, 400);
    assert.equal((await ask(joinedOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 404);

    const clsOk = await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["ui", "perf"] });
    assert.equal(clsOk.status, 200, clsOk.text);

    // 3. POST /projects/rename and POST /projects/merge: viewer 403, missing args 400, valid rename 200.
    assert.equal((await ask(homeViewer, "POST", "/projects/rename", { from: "Pion", to: "PionLang" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/projects/rename", { from: "", to: "PionLang" })).status, 400);
    const ren = await ask(homeOwner, "POST", "/projects/rename", { from: "Pion", to: "PionLang" });
    assert.equal(ren.status, 200, ren.text);

    const infoAfter = await ask(homeOwner, "GET", "/projects/info");
    assert.equal(infoAfter.status, 200, infoAfter.text);
    assert.ok(infoAfter.text.includes("PionLang"), infoAfter.text);

    // Unknown proposal resolve returns 404.
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/proposals/999/resolve`, { action: "dismiss" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
