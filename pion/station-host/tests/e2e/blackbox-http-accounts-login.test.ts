// Black-box HTTP member-door parity tests: profile login-token & claude-token routes
// (corresponds to station/test/accounts-login.test.ts: POST /profiles/:id/login-token and
// POST /profiles/claude-token enforce manager-only RBAC, validate non-empty tokens & profile
// existence, reject unsupported runtimes/kinds cleanly, and isolate cross-workspace access)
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

test("blackbox HTTP: /profiles/:id/login-token & /profiles/claude-token enforce RBAC, validation & 404", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc-sub", name: "Claude Sub", runtime: "claude", home: "homes/cc-sub", access: { kind: "subscription" } },
      { id: "cc-api", name: "Claude API", runtime: "claude", home: "homes/cc-api", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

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

    // 1. RBAC: read-only viewer refused 403 on login-token and claude-token routes.
    assert.equal((await ask(viewer, "POST", "/profiles/cc-sub/login-token", { token: "sk-ant-oat01-abc" })).status, 403);
    assert.equal((await ask(viewer, "POST", "/profiles/claude-token", { token: "sk-ant-oat01-abc" })).status, 403);
    // Non-owner member cannot update an unowned/manager profile's login-token with an invalid token (400/403).
    const rMem = await ask(member, "POST", "/profiles/cc-sub/login-token", { token: "sk-ant-oat01-abc" });
    assert.ok(rMem.status === 400 || rMem.status === 403, rMem.text);

    // 2. Validation: empty token, malformed JSON, unknown profile -> 400/404.
    assert.equal((await ask(owner, "POST", "/profiles/cc-sub/login-token", { token: "" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/cc-sub/login-token", "{bad")).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/nonexistent/login-token", { token: "sk-ant-oat01-abc" })).status, 404);
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "not-a-setup-token" })).status, 400);

    // 3. Non-subscription profile (anthropic-api) refuses login-token with 400.
    const rApi = await ask(owner, "POST", "/profiles/cc-api/login-token", { token: "sk-ant-oat01-abc" });
    assert.equal(rApi.status, 400, rApi.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
