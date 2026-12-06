// Black-box HTTP member-door parity tests (Batch 9B): accounts & profile routes
// (corresponds to station/test/accounts-routes.test.ts: PUT /profiles/:id disable/re-enable
// without losing key, withheld workspace scoping for joined workspaces, PUT /auto-chats,
// PUT /runtimes disable/enable runtime refusing disabled runtime on POST /sessions, and RBAC)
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

test("blackbox HTTP: PUT /profiles/:id (enabled, withheld), PUT /auto-chats & PUT /runtimes enforce RBAC and config persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "openai-api", key: "sk-openai-fixture-key" }, models: ["gpt-6"] },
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
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. Disable and re-enable an API key profile without losing its key.
    assert.equal((await ask(homeMember, "PUT", "/profiles/cc", { enabled: false })).status, 403);
    const dis = await ask(homeOwner, "PUT", "/profiles/cc", { enabled: false });
    assert.equal(dis.status, 200, dis.text);
    const cfgAfterDis = readJson(join(a.data, "config.json"));
    const ccDis = cfgAfterDis?.profiles?.find((x: any) => x.id === "cc");
    assert.equal(ccDis?.enabled, false);
    assert.equal(ccDis?.access?.key, "sk-ant-fixture-key");

    const en = await ask(homeOwner, "PUT", "/profiles/cc", { enabled: true });
    assert.equal(en.status, 200, en.text);
    assert.equal(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === "cc")?.enabled, true);

    // 2. Withheld workspace editing: withholding w2 marks profile serves=false in w2 overview & refuses session creation in w2.
    const wh = await ask(homeOwner, "PUT", "/profiles/cx", { withheld: ["w2"] });
    assert.equal(wh.status, 200, wh.text);
    const w2Ov = await ask(joinedOwner, "GET", "/overview");
    assert.equal(w2Ov.status, 200, w2Ov.text);
    const w2Cx = (w2Ov.json?.profiles ?? []).find((x: any) => x.id === "cx");
    const w2Cc = (w2Ov.json?.profiles ?? []).find((x: any) => x.id === "cc");
    assert.equal(w2Cx?.serves, false, `w2 cx must have serves=false: ${w2Ov.text}`);
    assert.equal(w2Cc?.serves, true, `w2 cc must have serves=true: ${w2Ov.text}`);
    const w2Refused = await ask(joinedOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(w2Refused.status, 400, `w2 must not start session on withheld profile cx: ${w2Refused.text}`);

    // Clear withheld back to null.
    const unwh = await ask(homeOwner, "PUT", "/profiles/cx", { withheld: null });
    assert.equal(unwh.status, 200, unwh.text);

    // 3. PUT /auto-chats: member 403, invalid payload 400, owner toggle persisted.
    assert.equal((await ask(homeMember, "PUT", "/auto-chats", { enabled: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/auto-chats", { enabled: "nope" })).status, 400);
    const acOff = await ask(homeOwner, "PUT", "/auto-chats", { enabled: false });
    assert.equal(acOff.status, 200, acOff.text);
    const acOn = await ask(homeOwner, "PUT", "/auto-chats", { enabled: true });
    assert.equal(acOn.status, 200, acOn.text);

    // 4. PUT /runtimes: disabling codex refuses new codex session; re-enabling allows it.
    assert.equal((await ask(homeMember, "PUT", "/runtimes", { runtime: "codex", enabled: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "not-a-runtime", enabled: false })).status, 400);
    const rtDis = await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: false });
    assert.equal(rtDis.status, 200, rtDis.text);
    const refusedCodex = await ask(homeOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(refusedCodex.status, 400, refusedCodex.text);

    const rtEn = await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: true });
    assert.equal(rtEn.status, 200, rtEn.text);
    const allowedCodex = await ask(homeOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(allowedCodex.status, 200, allowedCodex.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
