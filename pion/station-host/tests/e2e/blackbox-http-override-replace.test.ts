// Black-box HTTP member-door parity tests (Batch 6D): override-replace.test.ts
// (GET /overview station update override metadata, POST /updates/auto RBAC & refusal while overridden,
// restoreAuto clearing on disable, and POST /updates/wait set/clear with forOverride persistence)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: OVERRIDE exposes metadata in GET /overview, refuses POST /updates/auto enable, clears restoreAuto, and supports /updates/wait", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // Place app at <data>/app so station_note considers it an installer-managed station.
  const appDir = join(a.data, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "1200\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };

  // Phase 1 (Positive control without OVERRIDE): POST /updates/auto { on: true } succeeds for owner, 403 for member/viewer.
  let station = await launch(a.data, appDir, env);
  let eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-mem", email: "member@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    assert.equal((await ask(member, "POST", "/updates/auto", { on: true })).status, 403, "non-manager must get 403");
    const autoOn = await ask(owner, "POST", "/updates/auto", { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);
    const ov1 = await ask(owner, "GET", "/overview");
    assert.equal(ov1.status, 200, ov1.text);
    const st1 = (ov1.json.updates as any[]).find((u) => u.id === "station");
    assert.ok(st1, ov1.text);
    assert.equal(st1.overridden, undefined);
    assert.equal(st1.auto, true);

    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    // Phase 2: Write OVERRIDE + autoUpdateWhen.restoreAuto=true into config.json and relaunch.
    writeFileSync(join(appDir, "OVERRIDE"), JSON.stringify({
      kind: "overlay",
      baseVersion: "0.1.1200",
      baseBuild: 1200,
      baseCommit: "deadbeef1234",
      replacedAt: Date.now(),
      note: "local-patch-test",
    }));
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    cfg.autoUpdate = false;
    cfg.autoUpdateWhen = { wait: ["pr:9999"], restoreAuto: true, forOverride: true, setAt: Date.now() };
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));

    station = await launch(a.data, appDir, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner2.helloReply.ok);

    const ov2 = await ask(owner2, "GET", "/overview");
    assert.equal(ov2.status, 200, ov2.text);
    const st2 = (ov2.json.updates as any[]).find((u) => u.id === "station");
    assert.ok(st2, ov2.text);
    assert.equal(st2.overridden, true);
    assert.equal(st2.overrideBase, "0.1.1200");
    assert.equal(st2.overrideKind, "overlay");
    assert.equal(st2.overrideNote, "local-patch-test");

    // Enabling autoUpdate while overridden must be refused with 400.
    const refused = await ask(owner2, "POST", "/updates/auto", { on: true });
    assert.equal(refused.status, 400, refused.text);

    // Disabling autoUpdate while overridden succeeds and clears restoreAuto in config.json.
    const disabled = await ask(owner2, "POST", "/updates/auto", { on: false });
    assert.equal(disabled.status, 200, disabled.text);
    const cfgAfterDisable = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfgAfterDisable.autoUpdateWhen?.restoreAuto, false, JSON.stringify(cfgAfterDisable.autoUpdateWhen));

    // POST /updates/wait updates wait conditions and null clears them.
    const setWait = await ask(owner2, "POST", "/updates/wait", { wait: ["pr:10477", "fix:FB-1"] });
    assert.equal(setWait.status, 200, setWait.text);
    const cfgAfterWait = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.deepEqual(cfgAfterWait.autoUpdateWhen?.wait, [{ kind: "pr", value: 10477 }, { kind: "fix", value: 1 }]);
    assert.equal(cfgAfterWait.autoUpdateWhen?.forOverride, true);

    const clearWait = await ask(owner2, "POST", "/updates/wait", { wait: null });
    assert.equal(clearWait.status, 200, clearWait.text);
    const cfgAfterClear = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfgAfterClear.autoUpdateWhen, undefined);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
