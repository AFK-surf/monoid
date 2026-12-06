// Black-box HTTP member-door parity tests: managed MCP server configuration, secret masking & reload
// (corresponds to station/test/managed-mcp.test.ts: GET/PUT /mcp-servers validates reserved/malformed
// server names, rejects command+url / invalid protocol / mismatched headers/env with 400, preserves
// masked env/headers values on patch, deletes null entries, enforces manager RBAC, and handles
// POST /mcp-servers/reload & POST /mcp-servers/:name/reload) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /mcp-servers validates names/transports, preserves masked secrets on patch, deletes null & reloads", { skip, timeout: 60000 }, async () => {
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
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

    // 1. RBAC: member and viewer refused 403 on PUT /mcp-servers; viewer allowed GET /mcp-servers.
    assert.equal((await ask(viewer, "GET", "/mcp-servers")).status, 200);
    assert.equal((await ask(viewer, "PUT", "/mcp-servers", { servers: {} })).status, 403);
    assert.equal((await ask(member, "PUT", "/mcp-servers", { servers: {} })).status, 403);

    // 2. Validation: reserved names, malformed names, conflicting command+url, bad url scheme, env on http.
    for (const bad of ["stillfail", "chat_post", "station_tool", "foo__bar", "-bad"]) {
      const r = await ask(owner, "PUT", "/mcp-servers", { servers: { [bad]: { command: "echo", enabled: false } } });
      assert.equal(r.status, 400, `expected 400 for reserved/bad name ${bad}, got ${r.status}: ${r.text}`);
    }
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad1: { command: "echo", url: "https://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad2: { type: "http", url: "ftp://x.test", enabled: false } } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { servers: { bad3: { type: "http", url: "https://x.test", env: { A: "1" }, enabled: false } } })).status, 400);

    // 3. Save disabled stdio + http servers with secrets; verify masked in GET and raw in config.json.
    const secretEnv = "sk_live_1234567890abcdef";
    const secretHdr = "Bearer super_secret_token_999";
    const put1 = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        s1: { command: "node", args: ["a.js"], env: { API_KEY: secretEnv, MODE: "prod" }, enabled: false },
        s2: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: secretHdr }, enabled: false },
      },
    });
    assert.equal(put1.status, 200, put1.text);
    const get1 = await ask(owner, "GET", "/mcp-servers");
    assert.equal(get1.status, 200, get1.text);
    const s1View = (get1.json?.servers ?? []).find((s: any) => s.name === "s1");
    const s2View = (get1.json?.servers ?? []).find((s: any) => s.name === "s2");
    assert.ok(s1View && s2View, get1.text);
    const maskedEnv = s1View.env?.API_KEY;
    const maskedHdr = s2View.headers?.Authorization;
    assert.ok(typeof maskedEnv === "string" && maskedEnv !== secretEnv && maskedEnv.includes("…"), `expected masked env: ${JSON.stringify(s1View)}`);
    assert.ok(typeof maskedHdr === "string" && maskedHdr !== secretHdr && maskedHdr.includes("…"), `expected masked hdr: ${JSON.stringify(s2View)}`);

    // 4. Patch sending back masked values preserves raw secrets in config.json; null deletes s2.
    const put2 = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        s1: { command: "node", args: ["b.js"], env: { API_KEY: maskedEnv, MODE: "staging" }, enabled: false },
        s2: null,
      },
    });
    assert.equal(put2.status, 200, put2.text);
    const cfg = readJson(join(a.data, "config.json"));
    assert.equal(cfg?.mcpServers?.s1?.env?.API_KEY, secretEnv);
    assert.equal(cfg?.mcpServers?.s1?.env?.MODE, "staging");
    assert.equal("s2" in (cfg?.mcpServers ?? {}), false);

    // 5. Reload routes: POST /mcp-servers/reload -> 200; unknown name -> 404.
    assert.equal((await ask(owner, "POST", "/mcp-servers/reload", {})).status, 200);
    assert.equal((await ask(owner, "POST", "/mcp-servers/no-such-server/reload", {})).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
