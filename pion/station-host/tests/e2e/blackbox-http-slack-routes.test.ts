// Black-box HTTP member-door parity tests (Batch 9C): Slack & connect CRUD routes
// (corresponds to station/test/slack-routes.test.ts: PUT /connects/:id preserves blanked
// secrets, invalid edits return 400 leaving config.json unchanged, enabling/disabling &
// deleting connects updates config.json, POST /connects/:id/reconnect & /session validate
// unknown connects with 404, viewer 403 RBAC, and cross-workspace isolation) against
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

test("blackbox HTTP: /connects/:id CRUD, blank-token preservation, invalid-edit rollback, RBAC & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [
      {
        id: "ds",
        kind: "slack",
        name: "Team Bot",
        workspace: "w1",
        enabled: false,
        slack: { appToken: "xapp-1-secret-app-token", botToken: "xoxb-secret-bot-token" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      },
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

    // 1. Viewer 403 RBAC & cross-workspace 404 isolation.
    assert.equal((await ask(homeViewer, "PUT", "/connects/ds", { name: "Hijack" })).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/connects/ds")).status, 403);
    assert.equal((await ask(joinedOwner, "PUT", "/connects/ds", { name: "W2 Hijack" })).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", "/connects/ds")).status, 404);
    assert.equal((await ask(joinedOwner, "POST", "/connects/ds/reconnect", {})).status, 404);

    // 2. Editing a connect keeps tokens left blank & updates requireMention in config.json.
    const editOk = await ask(homeOwner, "PUT", "/connects/ds", {
      enabled: false,
      requireMention: false,
      slack: { appToken: "", botToken: "" },
    });
    assert.equal(editOk.status, 200, editOk.text);
    const saved = readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds");
    assert.equal(saved?.requireMention, false);
    assert.equal(saved?.slack?.appToken, "xapp-1-secret-app-token");
    assert.equal(saved?.slack?.botToken, "xoxb-secret-bot-token");

    // 3. Invalid edit (unknown profile in bind) returns 400 and leaves config unchanged.
    const badEdit = await ask(homeOwner, "PUT", "/connects/ds", {
      requireMention: true,
      bind: { runtime: "claude", profile: "does-not-exist", model: "claude-opus-5-5" },
    });
    assert.equal(badEdit.status, 400, badEdit.text);
    assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds")?.requireMention, false);

    // 4. Nonexistent connect: reconnect is a 200 no-op (matching Node mine()), DELETE returns 404.
    const goneRec = await ask(homeOwner, "POST", "/connects/gone/reconnect", {});
    assert.equal(goneRec.status, 200, goneRec.text);
    assert.equal(goneRec.json?.ok, true);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/gone")).status, 404);

    // 5. Deleting connect removes it from config.json; second delete returns 404.
    const del1 = await ask(homeOwner, "DELETE", "/connects/ds");
    assert.equal(del1.status, 200, del1.text);
    assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds"), undefined);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/ds")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
