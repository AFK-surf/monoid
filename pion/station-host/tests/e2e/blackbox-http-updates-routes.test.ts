// Black-box HTTP member-door parity tests (Batch 9A): POST /updates/* routes
// (corresponds to station/test/updates-routes.test.ts: POST /updates/check, /updates/channel,
// /updates/auto, /updates/wait, /updates: manager-only 403 RBAC, invalid JSON/channel/on/id/repair
// 400 validation, config.json persistence of updateChannel & autoUpdate, and overview projection)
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

test("blackbox HTTP: POST /updates/{check,channel,auto,wait,} enforces RBAC, validation & config persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // Place app inside data/app with BUILD and CHANNEL so station_note() recognizes an installed station.
  const installedApp = join(a.data, "app");
  mkdirSync(installedApp, { recursive: true });
  writeFileSync(join(installedApp, "BUILD"), "1300\n");
  writeFileSync(join(installedApp, "CHANNEL"), "beta\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    npm_config_registry: p.origin,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, installedApp, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-a", email: "a@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok);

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

    const stationOf = (lines: any) => (Array.isArray(lines) ? lines.find((v: any) => v?.id === "station") : undefined);

    // 1. Member is refused 403 on all /updates/* routes.
    assert.equal((await ask(member, "POST", "/updates/check", {})).status, 403);
    assert.equal((await ask(member, "POST", "/updates/channel", { channel: "stable" })).status, 403);
    assert.equal((await ask(member, "POST", "/updates/auto", { on: true })).status, 403);
    assert.equal((await ask(member, "POST", "/updates", { id: "codex", repair: true })).status, 403);

    // 2. POST /updates/check returns station + runtime lines, with beta channel from app/CHANNEL.
    const chk = await ask(owner, "POST", "/updates/check", {});
    assert.equal(chk.status, 200, chk.text);
    assert.ok(Array.isArray(chk.json), chk.text);
    const stLine = stationOf(chk.json);
    assert.ok(stLine, `missing station line: ${chk.text}`);
    assert.equal(stLine.channel, "beta");
    assert.equal(stLine.auto, false);
    assert.equal(typeof stLine.checkedAt, "number");

    // 3. Channel validation & update by admin -> persisted in config.json.
    assert.equal((await ask(admin, "POST", "/updates/channel", { channel: "nightly" })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates/channel", "{bad")).status, 400);
    const chOk = await ask(admin, "POST", "/updates/channel", { channel: "stable" });
    assert.equal(chOk.status, 200, chOk.text);
    assert.equal(stationOf(chOk.json)?.channel, "stable");
    assert.equal(readJson(join(a.data, "config.json"))?.updateChannel, "stable");

    // 4. Auto-update validation & toggle on/off -> persisted in config.json.
    assert.equal((await ask(admin, "POST", "/updates/auto", { on: "yes" })).status, 400);
    const autoOn = await ask(admin, "POST", "/updates/auto", { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);
    assert.equal(stationOf(autoOn.json)?.auto, true);
    assert.equal(readJson(join(a.data, "config.json"))?.autoUpdate, true);

    const autoOff = await ask(admin, "POST", "/updates/auto", { on: false });
    assert.equal(autoOff.status, 200, autoOff.text);
    assert.equal(stationOf(autoOff.json)?.auto, false);
    assert.equal(readJson(join(a.data, "config.json"))?.autoUpdate, false);

    // 5. POST /updates/wait validation & clear.
    assert.equal((await ask(admin, "POST", "/updates/wait", { wait: 123 })).status, 400);
    const waitNull = await ask(admin, "POST", "/updates/wait", { wait: null });
    assert.equal(waitNull.status, 200, waitNull.text);

    // 6. POST /updates validation: unknown id, empty id, station repair, undiagnosed codex repair -> 400.
    assert.equal((await ask(owner, "POST", "/updates", { id: "nope" })).status, 400);
    assert.equal((await ask(owner, "POST", "/updates", {})).status, 400);
    assert.equal((await ask(admin, "POST", "/updates", { id: "station", repair: true })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates", { id: "codex", repair: true })).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
