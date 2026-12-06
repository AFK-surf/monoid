// Black-box HTTP member-door parity tests (Batch 9A): PUT /agent-env
// (corresponds to station/test/agent-env.test.ts: manager-only RBAC 403 for member/viewer,
// `{ env }` patch with secret masking + null deletion + omission preservation, `{ text }`
// .env parser with masked secret retention + line-numbered 400 errors + empty text clearing
// agentEnv from config.json, invalid variable names/types/newlines 400, and overview projection)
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

test("blackbox HTTP: PUT /agent-env enforces manager RBAC, secret masking, .env parsing, validation & config persistence", { skip, timeout: 60000 }, async () => {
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

    // 1. RBAC: member and viewer are refused 403; config.json unchanged.
    assert.equal((await ask(member, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://p:1" } })).status, 403);
    assert.equal((await ask(viewer, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://p:1" } })).status, 403);
    assert.equal(readJson(join(a.data, "config.json"))?.agentEnv, undefined);

    // 2. Patch `{ env }` sets variables, masks secrets in response, stores raw in config.json.
    const set = await ask(owner, "PUT", "/agent-env", {
      env: { HTTPS_PROXY: "http://user:secret-password@proxy.corp:3128", API_TOKEN: "tok-1234567890", NO_PROXY: "corp.example" },
    });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(set.json?.env, [
      { key: "API_TOKEN", value: "tok-1…7890", secret: true },
      { key: "HTTPS_PROXY", value: "http:…3128", secret: true },
      { key: "NO_PROXY", value: "corp.example", secret: false },
    ]);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, {
      API_TOKEN: "tok-1234567890",
      HTTPS_PROXY: "http://user:secret-password@proxy.corp:3128",
      NO_PROXY: "corp.example",
    });

    // Overview reflects masked agentEnv.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.deepEqual(ov.json?.agentEnv, set.json?.env);

    // 3. Omitted keys stay; null removes a key; removing all deletes agentEnv from config.json.
    const delOne = await ask(owner, "PUT", "/agent-env", { env: { API_TOKEN: null } });
    assert.equal(delOne.status, 200, delOne.text);
    assert.deepEqual(Object.keys(readJson(join(a.data, "config.json"))?.agentEnv ?? {}).sort(), ["HTTPS_PROXY", "NO_PROXY"]);

    const delAll = await ask(owner, "PUT", "/agent-env", { env: { HTTPS_PROXY: null, NO_PROXY: null } });
    assert.equal(delAll.status, 200, delAll.text);
    assert.deepEqual(delAll.json?.env, []);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);

    // 4. `{ text }` .env parsing: keeps masked secret verbatim, drops omitted keys, reports bad line 400.
    const seed = await ask(owner, "PUT", "/agent-env", { env: { API_TOKEN: "tok-1234567890", HTTPS_PROXY: "http://p:1" } });
    assert.equal(seed.status, 200, seed.text);
    const written = await ask(owner, "PUT", "/agent-env", { text: "# comment\nAPI_TOKEN=tok-1…7890\nNO_PROXY=x\n" });
    assert.equal(written.status, 200, written.text);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, { API_TOKEN: "tok-1234567890", NO_PROXY: "x" });

    const badLine = await ask(owner, "PUT", "/agent-env", { text: "NO_PROXY=y\nnot a pair" });
    assert.equal(badLine.status, 400, badLine.text);
    assert.match(String(badLine.json?.error ?? ""), /Line 2/);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, { API_TOKEN: "tok-1234567890", NO_PROXY: "x" });

    // Empty text clears all variables.
    const cleared = await ask(owner, "PUT", "/agent-env", { text: "" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);

    // 5. Validation errors: bad JSON, bad name, non-string value, multiline value -> 400.
    assert.equal((await ask(owner, "PUT", "/agent-env", "{bad")).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { "BAD NAME": "x" } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: 1 } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: "a\nb" } })).status, 400);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
