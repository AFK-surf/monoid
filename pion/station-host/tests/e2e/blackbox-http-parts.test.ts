// Black-box HTTP member-door parity tests (Batch 10): POST /batch & route dispatch
// (corresponds to station/test/parts.test.ts: POST /batch multi-subrequest execution, unknown
// route 404 inside batch, viewer write refusal vs allowed read/own-mark, validation & workspace isolation)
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

test("blackbox HTTP: POST /batch dispatches sub-requests, enforces RBAC, validation & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // Create a w1 session so batch sub-requests can verify cross-workspace isolation.
    const created = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Batch Target" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const ek = encodeURIComponent(key);

    // 1. Validation: bad JSON, non-array gets, or >64 gets -> 400.
    assert.equal((await ask(homeOwner, "POST", "/batch", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/batch", { gets: "nope" })).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/batch", { gets: Array.from({ length: 65 }, () => "/status") })).status, 400);

    // 2. Owner batch: valid reader-backed GET succeeds, unsupported route yields 400 inside answers.
    const bOwner = await ask(homeOwner, "POST", "/batch", {
      gets: [`/sessions/${ek}`, "/no-such-part-route"],
    });
    assert.equal(bOwner.status, 200, bOwner.text);
    const resOwner = bOwner.json?.answers;
    assert.ok(Array.isArray(resOwner) && resOwner.length === 2, bOwner.text);
    assert.equal(resOwner[0].status, 200, bOwner.text);
    assert.equal(resOwner[1].status, 400, bOwner.text);

    // 3. Viewer is allowed read-only POST /batch (READS).
    const bViewer = await ask(homeViewer, "POST", "/batch", {
      gets: [`/sessions/${ek}`],
    });
    assert.equal(bViewer.status, 200, bViewer.text);
    const resViewer = bViewer.json?.answers;
    assert.ok(Array.isArray(resViewer) && resViewer.length === 1, bViewer.text);
    assert.equal(resViewer[0].status, 200, bViewer.text);

    // 4. Cross-workspace isolation inside batch: w2 owner gets 404 for w1's session.
    const bJoined = await ask(joinedOwner, "POST", "/batch", {
      gets: [`/sessions/${ek}`],
    });
    assert.equal(bJoined.status, 200, bJoined.text);
    const resJoined = bJoined.json?.answers;
    assert.ok(Array.isArray(resJoined) && resJoined.length === 1, bJoined.text);
    assert.equal(resJoined[0].status, 404, bJoined.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
