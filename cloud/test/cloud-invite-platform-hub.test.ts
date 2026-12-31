import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { harness, type OutboundRequest } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const PLATFORM_URL = "https://platform-l4es.example.test";
const PLATFORM_ORG = 99;
const PLATFORM_TOKEN = "sbx_plat_secret_token_do_not_leak";
const PLATFORM_JSON = JSON.stringify({ url: PLATFORM_URL, org_id: PLATFORM_ORG, token: PLATFORM_TOKEN });
const IMAGE_MANIFEST = {
  file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`,
  sha256: "a".repeat(64),
  verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 },
};

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function putImageManifest(h: Harness) {
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  await bucket.put("l4es/monoid-station.json", JSON.stringify(IMAGE_MANIFEST));
}

async function enrollWithToken(h: Harness, token: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signStr = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  const signature = await signStr(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`);
  const r = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: id, signature, version: "0.5.0" }),
  });
  return { status: r.status, body: await r.json().catch(() => null), id, sign: signStr };
}

async function signStationPost(h: Harness, station: { id: string; sign(m: string): Promise<string> }, path: string, tag: string, payload: unknown, now = h.now()) {
  const body = JSON.stringify(payload);
  const ts = now;
  const digest = createHash("sha256").update(body).digest("hex");
  const sig = await station.sign(`${tag}:${h.origin}:${station.id}:${ts}:${digest}`);
  return h.fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": sig,
    },
    body,
  });
}

async function connectStation(h: Harness, station: { id: string; sign(msg: string): Promise<string> }, version = "0.5.0") {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
      "x-stillfail-version": version,
    },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    got.push(JSON.parse(event.data as string));
  });
  return {
    ws,
    async take(): Promise<any[]> {
      await h.settled();
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

async function seedPaidSub(h: Harness, sub: string, plan: "pro" | "team") {
  const dir = await h.object("DIRECTORY", "primary");
  const now = h.now();
  await dir.sqlRun(
    `INSERT INTO billing_subscriptions
       (env, subscription_id, sub, customer_id, plan, interval, status, current_period_end, cancel_at, cancel_at_period_end, ended_at, updated_at, sync_version)
     VALUES ('live', ?, ?, ?, ?, 'month', 'active', ?, NULL, 0, NULL, ?, 1)
     ON CONFLICT (env, subscription_id) DO UPDATE SET plan = excluded.plan, status = 'active'`,
    `sub_${sub}_${plan}`,
    sub,
    `cus_${sub}`,
    plan,
    now + 30 * 86_400,
    now,
  );
}

async function advanceClock(h: Harness, seconds: number) {
  const r = await h.fetch("/__test/later", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seconds }),
  });
  assert.equal(r.status, 200);
  await r.body?.cancel();
}

async function cronMinute(h: Harness) {
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date("2026-01-01T00:01:00Z") })).outcome, "ok");
}

function fakePlatformL4es() {
  const calls: Array<{ method: string; path: string; auth?: string; body: string }> = [];
  let nextId = 200;
  const sandboxes = new Map<string, { id: number; name: string; workspace: string; payload: any }>();
  const volumes = new Set<string>();
  const state = {
    images: [] as { name: string; sha256: string }[],
    wakeStatus: 200,
    wakeBody: { status: "running", code: "ok" } as Record<string, unknown>,
    deleteSandboxStatus: null as null | number,
    deleteVolumeStatus: null as null | number,
    sandboxCreateReply: null as null | { status: number; body: Record<string, unknown> },
    beforeCreate: null as null | ((name: string, payload: any) => Promise<void>),
    beforeDeleteSandbox: null as null | ((name: string) => Promise<void>),
  };
  const respond = async (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value), headers: { "content-type": "application/json" } });
    if (request.headers.authorization !== `Bearer ${PLATFORM_TOKEN}`) return json(401, { error: "invalid_token" });
    if (url.pathname === `/api/workspaces/${PLATFORM_ORG}/images`) {
      if (request.method === "GET") return json(200, { default: "standard", standard: {}, max: 5, images: state.images });
      const added = JSON.parse(body) as { name: string; sha256: string };
      state.images.push({ name: added.name, sha256: added.sha256 });
      return json(201, added);
    }
    if (request.method === "POST" && url.pathname === `/api/workspaces/${PLATFORM_ORG}/sandboxes`) {
      const payload = JSON.parse(body) as any;
      if (state.beforeCreate) await state.beforeCreate(payload.name, payload);
      if (state.sandboxCreateReply) return json(state.sandboxCreateReply.status, state.sandboxCreateReply.body);
      const id = nextId++;
      sandboxes.set(payload.name, { id, name: payload.name, workspace: payload.metadata?.monoid_workspace ?? "", payload });
      volumes.add(payload.volume ?? payload.name);
      return json(201, { id, name: payload.name, state: "pending" });
    }
    if (request.method === "GET" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/sandboxes/`)) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const sbx = sandboxes.get(name);
      if (!sbx) return json(404, { error: `There is no sandbox named ${name}.` });
      return json(200, { id: sbx.id, name: sbx.name, state: "running", metadata: { monoid_workspace: sbx.workspace, monoid_pool: "platform" } });
    }
    if (request.method === "DELETE" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/sandboxes/`)) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (state.beforeDeleteSandbox) await state.beforeDeleteSandbox(name);
      if (state.deleteSandboxStatus !== null) return { status: state.deleteSandboxStatus };
      if (!sandboxes.delete(name)) return json(404, { error: `There is no sandbox named ${name}.` });
      return { status: 204 };
    }
    if (request.method === "DELETE" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/volumes/`)) {
      if (state.deleteVolumeStatus !== null) return { status: state.deleteVolumeStatus };
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (!volumes.delete(name)) return json(404, { error: `There is no volume named ${name}.` });
      return { status: 204 };
    }
    if (request.method === "GET" && url.pathname === `/api/workspaces/${PLATFORM_ORG}/volumes`) {
      return json(200, { volumes: [...volumes].map((name) => ({ name })) });
    }
    if (request.method === "POST" && url.pathname === "/v1/wake") {
      return json(state.wakeStatus, state.wakeBody);
    }
    return json(404, { error: "not_found" });
  };
  return { calls, sandboxes, volumes, state, respond };
}

test("Personal Pro/Team platform station stays Hub-free and refuses Hub wake even under hub.mode=all", async (t) => {
  const plat = fakePlatformL4es();
  const hubKey = makeHubIdentityKey();
  const h = await harness({
    l4es: { origin: PLATFORM_URL, respond: plat.respond },
    l4esPlatform: PLATFORM_JSON,
    hubIdentity: () => ({ status: 200, body: hubIdentityPayload([hubKey]) }),
  });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);

  for (const [who, plan] of [["bob", "pro"], ["carol", "team"]] as const) {
    const tokens = await h.login(who);
    const client = h.as(tokens);
    await seedPaidSub(h, tokens.subject, plan);
    const ws = ((await (await client("POST", "/v1/workspaces", { name: `${plan}-ws` })).json()) as { id: string }).id;
    const made = await client("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
    assert.equal(made.status, 200);
    const managed = ((await made.json()) as any).managed;
    const enrollToken = plat.sandboxes.get(`monoid-${managed.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
    const station = await enrollWithToken(h, enrollToken);
    assert.equal(station.status, 200);

    // Even if hub_enabled=1 is explicitly set without platform_hub_opt_in=1, Hub stays strictly off.
    const dir = await h.object("DIRECTORY", "primary");
    await dir.sqlRun("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", ws);

    const frame = JSON.parse((await dir.stationState(station.id)) as string) as any;
    assert.equal("hub" in frame, false, `${plan} personal platform station must have hub: null`);

    const tokRes = await signStationPost(h, station, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "a".repeat(64) });
    assert.equal(tokRes.status, 403);
    assert.equal(((await tokRes.json()) as any).error, "hub_not_enabled");

    const wakeBody = JSON.stringify({ workspace: ws, station: station.id, target: "1:1", attempt: 1, maxAttempts: 3 });
    const wakeJwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: wakeBody, now: h.now() });
    const wakeRes = await h.fetch("/v1/hub/wake", {
      method: "POST",
      headers: { authorization: `Bearer ${wakeJwt}`, "content-type": "application/json" },
      body: wakeBody,
    });
    assert.equal(wakeRes.status, 404);
    assert.equal(((await wakeRes.json()) as any).code, "station_not_managed");
  }
});

test("Invite code timed cloud_stations + platform_hub_opt_in: validation, new & standard accounts, single-workspace Hub & wake, mixed-member refusal, expiry cleanup, and revocation", async (t) => {
  const plat = fakePlatformL4es();
  const hubKey = makeHubIdentityKey();
  const h = await harness({
    l4es: { origin: PLATFORM_URL, respond: plat.respond },
    l4esPlatform: PLATFORM_JSON,
    hubIdentity: () => ({ status: 200, body: hubIdentityPayload([hubKey]) }),
  });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const dir = await h.object("DIRECTORY", "primary");

  // Configure Hub in allowlist mode.
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" })).status, 200);

  // 1. Invite code creation validation (ordinary code unchanged; bad combos rejected 400).
  const plainCodeRes = await admin("POST", "/v1/admin/invite-codes", { note: "plain" });
  assert.equal(plainCodeRes.status, 200);
  const plainCode = (await plainCodeRes.json()) as any;
  assert.equal("cloud_stations" in plainCode, false);
  assert.equal("cloud_station_size" in plainCode, false);
  assert.equal("cloud_station_ttl_seconds" in plainCode, false);
  assert.equal("platform_hub_opt_in" in plainCode, false);

  assert.equal((await admin("POST", "/v1/admin/invite-codes", { cloud_station_ttl_seconds: 3600 })).status, 400);
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { cloud_station_size: "standard" })).status, 400);
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { cloud_stations: 1, cloud_station_size: "huge" })).status, 400);
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { cloud_stations: 1, cloud_station_ttl_seconds: 0 })).status, 400);
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { cloud_stations: 1, platform_hub_opt_in: "yes" })).status, 400);

  // Issue two timed invite codes (for a new pending account and an existing standard account).
  const issueTimedCode = async (note: string) => {
    const r = await admin("POST", "/v1/admin/invite-codes", {
      note,
      cloud_stations: 1,
      cloud_station_size: "standard",
      cloud_station_ttl_seconds: 120,
      platform_hub_opt_in: true,
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.cloud_stations, 1);
    assert.equal(body.cloud_station_size, "standard");
    assert.equal(body.cloud_station_ttl_seconds, 120);
    assert.equal(body.platform_hub_opt_in, true);
    assert.equal(body.beta, false);
    return body.code as string;
  };
  const codeForNew = await issueTimedCode("new-user");
  const codeForStd = await issueTimedCode("std-user");

  let clockOffset = 0;
  const stepClock = async (seconds: number) => {
    await advanceClock(h, seconds);
    clockOffset += seconds;
  };
  const currentNow = () => h.now() + clockOffset;

  // Helper to call /v1/hub/wake signed by Hub.
  const callHubWake = async (workspace: string, stationId: string) => {
    const wakeBody = JSON.stringify({ workspace, station: stationId, target: "1:1", attempt: 1, maxAttempts: 3 });
    const wakeJwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: wakeBody, now: currentNow() });
    return h.fetch("/v1/hub/wake", {
      method: "POST",
      headers: { authorization: `Bearer ${wakeJwt}`, "content-type": "application/json" },
      body: wakeBody,
    });
  };

  // 2a. New pending account redeems timed invite code.
  const linTokens = await h.login("lin");
  const lin = h.as(linTokens);
  const startNow = h.now();
  const wsNewRes = await lin("POST", "/v1/workspaces", { name: "Trial-New", invite_code: codeForNew });
  assert.equal(wsNewRes.status, 200);
  const wsNew = ((await wsNewRes.json()) as { id: string }).id;

  // Must NOT set users.beta = 1.
  const linUser = (await dir.sqlRows("SELECT beta FROM users WHERE sub = ?", linTokens.subject))[0] as any;
  assert.equal(linUser.beta, null, "timed cloud invite code must never set beta=1");

  const wsNewRow = (await dir.sqlRows(
    "SELECT cloud_stations, cloud_station_size, cloud_stations_expires_at, platform_hub_opt_in, hub_enabled FROM workspaces WHERE id = ?",
    wsNew,
  ))[0] as any;
  assert.equal(wsNewRow.cloud_stations, 1);
  assert.equal(wsNewRow.cloud_station_size, "standard");
  assert.ok(wsNewRow.cloud_stations_expires_at >= startNow + 120 && wsNewRow.cloud_stations_expires_at <= startNow + 125);
  assert.equal(wsNewRow.platform_hub_opt_in, 1);
  assert.equal(wsNewRow.hub_enabled, 1);

  const wsNewView = (await (await lin("GET", `/v1/workspaces/${wsNew}`)).json()) as any;
  assert.equal(wsNewView.cloud_station.limit, 1);
  assert.equal(wsNewView.cloud_station.used, 0);
  assert.equal(wsNewView.cloud_station.scope, "workspace");
  assert.equal(wsNewView.cloud_station.expires_at, wsNewRow.cloud_stations_expires_at);
  assert.equal(wsNewView.platform_hub_opt_in, true);

  // Reusing the same code fails 409 invite_code_used.
  const reuseRes = await lin("POST", "/v1/workspaces", { name: "Reuse", invite_code: codeForNew });
  assert.equal(reuseRes.status, 409);
  assert.equal(((await reuseRes.json()) as any).error, "invite_code_used");

  // 2b. Existing `standard` account redeems timed invite code (atomically consumed, never sets beta=1).
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  assert.equal((await admin("POST", `/v1/admin/users/${encodeURIComponent(bobTokens.subject)}/may-create`, { on: true })).status, 200);
  const wsStdRes = await bob("POST", "/v1/workspaces", { name: "Trial-Std", invite_code: codeForStd });
  assert.equal(wsStdRes.status, 200);
  const wsStd = ((await wsStdRes.json()) as { id: string }).id;
  const bobUser = (await dir.sqlRows("SELECT beta FROM users WHERE sub = ?", bobTokens.subject))[0] as any;
  assert.equal(bobUser.beta, null, "standard account redeeming timed invite must not get beta=1");
  const wsStdRow = (await dir.sqlRows(
    "SELECT cloud_stations, cloud_stations_expires_at, platform_hub_opt_in, hub_enabled FROM workspaces WHERE id = ?",
    wsStd,
  ))[0] as any;
  assert.equal(wsStdRow.cloud_stations, 1);
  assert.ok(wsStdRow.cloud_stations_expires_at > h.now());
  assert.equal(wsStdRow.platform_hub_opt_in, 1);
  assert.equal(wsStdRow.hub_enabled, 1);

  // 3. Single-workspace opted-in platform station receives state.hub, mints Hub token, and succeeds /v1/hub/wake (with cooldown & zero token leak).
  const madeNew = await lin("POST", `/v1/workspaces/${wsNew}/serverless-stations`, { pool: "platform" });
  assert.equal(madeNew.status, 200);
  const managedNew = ((await madeNew.json()) as any).managed;
  const enrollTokNew = plat.sandboxes.get(`monoid-${managedNew.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const stNew = await enrollWithToken(h, enrollTokNew);
  assert.equal(stNew.status, 200);

  const presence = await connectStation(h, stNew);
  const initFrames = await presence.take();
  const initState = initFrames.find((f) => f.type === "state");
  assert.deepEqual(initState.hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [wsNew] });

  const stTokRes = await signStationPost(h, stNew, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "b".repeat(64) });
  assert.equal(stTokRes.status, 200);
  const stTok = (await stTokRes.json()) as any;
  assert.deepEqual(stTok.workspaces, [wsNew]);
  assert.ok(stTok.expires_at <= wsNewRow.cloud_stations_expires_at, "station Hub JWT expires_at must be capped at cloud_stations_expires_at");

  // Direct Directory RPC hubWakeTarget never returns platform credentials/token.
  const rpcBody = JSON.stringify({ workspace: wsNew, station: stNew.id, target: "1:1", attempt: 1, maxAttempts: 3 });
  const rpcJwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: rpcBody, now: currentNow() });
  const rpcBodyHash = createHash("sha256").update(rpcBody).digest("base64url");
  const rpcTarget = (await dir.hubWakeTarget(rpcJwt, rpcBodyHash, wsNew, stNew.id)) as any;
  assert.equal(rpcTarget.pool, "platform");
  assert.equal(rpcTarget.managed, managedNew.id);
  assert.equal("token" in rpcTarget, false, "hubWakeTarget RPC must never include platform token");
  assert.ok(!JSON.stringify(rpcTarget).includes(PLATFORM_TOKEN));
  await stepClock(4);

  plat.state.wakeBody = { status: "running", code: "ok", error: `leaked ${PLATFORM_TOKEN}` };
  const hw1 = await callHubWake(wsNew, stNew.id);
  assert.equal(hw1.status, 200);
  const hw1Text = await hw1.text();
  assert.ok(!hw1Text.includes(PLATFORM_TOKEN), "Hub wake response must never leak platform token");
  assert.deepEqual(JSON.parse(hw1Text), { status: "running", code: "ok" });

  // Immediate 2nd Hub wake hits 3s cooldown (202).
  const hwCooldown = await callHubWake(wsNew, stNew.id);
  assert.equal(hwCooldown.status, 202);
  const hwCoolBody = (await hwCooldown.json()) as any;
  assert.equal(hwCoolBody.status, "retry");
  assert.ok(hwCoolBody.retry_after_ms > 0 && hwCoolBody.retry_after_ms <= 3000);
  await stepClock(4);

  // 4. Real multi-workspace join via POST /v1/stations/join: even when wsNew has platform_hub_opt_in=1, Hub routing & Hub wake MUST be refused immediately!
  const wsExtra = ((await (await lin("POST", "/v1/workspaces", { name: "Extra" })).json()) as { id: string }).id;
  const joinEnrollRes = await lin("POST", `/v1/workspaces/${wsExtra}/enrollments`, { name: "JoinedExtra" });
  assert.equal(joinEnrollRes.status, 200);
  const joinToken = ((await joinEnrollRes.json()) as { token: string }).token;
  const joinSig = await stNew.sign(`stillfail-station-enroll-v1:${h.origin}:${joinToken}:${stNew.id}`);
  const joinRes = await h.fetch("/v1/stations/join", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: joinToken, station: stNew.id, signature: joinSig, version: "0.5.0" }),
  });
  assert.equal(joinRes.status, 200);
  const framesAfterJoin = await presence.take();
  const stateAfterJoin = framesAfterJoin.filter((f) => f.type === "state").at(-1);
  assert.ok(stateAfterJoin, "joining 2nd workspace must push live state frame");
  assert.equal("hub" in stateAfterJoin, false, "mixed-member platform station must drop hub immediately");
  const mixedFrame = JSON.parse((await dir.stationState(stNew.id)) as string) as any;
  assert.equal("hub" in mixedFrame, false, "mixed-member platform station must return hub: null");
  const mixedTok = await signStationPost(h, stNew, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "c".repeat(64) }, currentNow());
  assert.equal(mixedTok.status, 403);
  const mixedWake = await callHubWake(wsNew, stNew.id);
  assert.equal(mixedWake.status, 404);
  assert.equal(((await mixedWake.json()) as any).code, "station_not_managed");

  // Remove extra membership -> single-workspace Hub works again.
  assert.equal((await lin("DELETE", `/v1/workspaces/${wsExtra}/stations/${stNew.id}`)).status, 200);
  await presence.take();
  const restoredFrame = JSON.parse((await dir.stationState(stNew.id)) as string) as any;
  assert.deepEqual(restoredFrame.hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [wsNew] });

  // 5. Revoking platform_hub_opt_in (owner & admin) immediately pushes Hub-free frame & refuses Hub wake.
  assert.equal((await lin("POST", `/v1/workspaces/${wsNew}/members`, { emails: ["dave@example.test"], role: "member" })).status, 200);
  const dave = h.as(await h.login("dave"));
  assert.equal((await dave("DELETE", `/v1/workspaces/${wsNew}/platform-hub`)).status, 403, "non-owner member cannot revoke platform_hub_opt_in");

  // Owner revokes -> live WS immediately drops hub.
  const ownerRevoke = await lin("DELETE", `/v1/workspaces/${wsNew}/platform-hub`);
  assert.equal(ownerRevoke.status, 200);
  assert.deepEqual(await ownerRevoke.json(), { ok: true });
  const framesAfterOwnerRevoke = await presence.take();
  const stateAfterOwnerRevoke = framesAfterOwnerRevoke.filter((f) => f.type === "state").at(-1);
  assert.ok(stateAfterOwnerRevoke, "revocation must push live state frame");
  assert.equal("hub" in stateAfterOwnerRevoke, false, "revoked platform station must drop hub immediately");
  assert.equal((await callHubWake(wsNew, stNew.id)).status, 404);
  assert.equal((await signStationPost(h, stNew, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "d".repeat(64) })).status, 403);

  // Admin re-enables and then revokes via POST /v1/admin/workspaces/:id/hub.
  const adminReenable = await admin("POST", `/v1/admin/workspaces/${wsNew}/hub`, { platform_hub_opt_in: true });
  assert.equal(adminReenable.status, 200);
  assert.deepEqual(await adminReenable.json(), { id: wsNew, hub_enabled: true, platform_hub_opt_in: true });
  const framesReenabled = await presence.take();
  assert.deepEqual(framesReenabled.filter((f) => f.type === "state").at(-1)?.hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [wsNew] });

  const adminRevoke = await admin("POST", `/v1/admin/workspaces/${wsNew}/hub`, { platform_hub_opt_in: false });
  assert.equal(adminRevoke.status, 200);
  assert.deepEqual(await adminRevoke.json(), { id: wsNew, hub_enabled: true, platform_hub_opt_in: false });
  const framesAfterAdminRevoke = await presence.take();
  assert.equal("hub" in framesAfterAdminRevoke.filter((f) => f.type === "state").at(-1), false);
  assert.equal((await callHubWake(wsNew, stNew.id)).status, 404);

  // Re-enable before expiry test and keep presence WS OPEN across expiry to verify live Hub disconnect push!
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsNew}/hub`, { platform_hub_opt_in: true })).status, 200);
  await presence.take();

  // 6. Advance clock past cloud_stations_expires_at: caps zero out, create/wake/Hub refused, live WS receives Hub-free frame, durable cleanup queued & never deletes local rows before L4ES confirms!
  await stepClock(130);

  const expiredView = (await (await lin("GET", `/v1/workspaces/${wsNew}`)).json()) as any;
  assert.equal("cloud_station" in expiredView, false, "expired workspace must zero out cloud_station caps");

  const expiredCreate = await lin("POST", `/v1/workspaces/${wsNew}/serverless-stations`, { pool: "platform" });
  assert.equal(expiredCreate.status, 429);
  assert.equal(((await expiredCreate.json()) as any).error, "too_many_cloud_stations");

  const expiredDirectWake = await lin("POST", `/v1/workspaces/${wsNew}/serverless-stations/${managedNew.id}/wake`);
  assert.equal(expiredDirectWake.status, 403);
  assert.equal(((await expiredDirectWake.json()) as any).error, "cloud_station_expired");

  const expiredFrame = JSON.parse((await dir.stationState(stNew.id)) as string) as any;
  assert.equal("hub" in expiredFrame, false, "expired platform station must stop receiving hub");

  const expiredHubTok = await signStationPost(h, stNew, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "e".repeat(64) }, currentNow());
  assert.equal(expiredHubTok.status, 403);

  const expiredHubWake = await callHubWake(wsNew, stNew.id);
  assert.equal(expiredHubWake.status, 404);
  assert.equal(((await expiredHubWake.json()) as any).code, "station_not_managed");

  // Durable cleanup: when L4ES DELETE (sandbox or volume) returns 503, station is queued in platform_l4es_cleanup, live WS gets Hub-free frame, and local rows stay intact!
  plat.state.deleteVolumeStatus = 503;
  await cronMinute(h);
  const framesAfterExpiry = await presence.take();
  const stateAfterExpiry = framesAfterExpiry.filter((f) => f.type === "state").at(-1);
  assert.ok(stateAfterExpiry, "expiry sweep must push live state frame to connected station");
  assert.equal("hub" in stateAfterExpiry, false, "live presence WS must receive Hub-free state frame on expiry");
  presence.ws.close();

  const cleanupRows = await dir.sqlRows("SELECT id, reason, claimed_at FROM platform_l4es_cleanup WHERE id = ?", managedNew.id);
  assert.equal(cleanupRows.length, 1, "expired platform station must enqueue into platform_l4es_cleanup");
  assert.equal((cleanupRows[0] as any).reason, "expired");
  assert.ok((cleanupRows[0] as any).claimed_at !== null, "cron must stamp claimed_at when attempting remote deletion");
  const managedStillThere = await dir.sqlRows("SELECT id FROM managed_stations WHERE id = ?", managedNew.id);
  assert.equal(managedStillThere.length, 1, "local managed_stations row must not be deleted while volume DELETE returns 503");
  const memberStillThere = await dir.sqlRows("SELECT station FROM station_members WHERE workspace = ? AND station = ?", wsNew, stNew.id);
  assert.equal(memberStillThere.length, 1, "station_members row must not be deleted while volume DELETE returns 503");

  // Within backoff window, immediate cron must NOT retry volume DELETE.
  plat.state.deleteVolumeStatus = null;
  const volDeleteCallsBeforeBackoff = plat.calls.filter((c) => c.method === "DELETE" && c.path.includes(`/volumes/monoid-${managedNew.id}`)).length;
  await cronMinute(h);
  const volDeleteCallsDuringBackoff = plat.calls.filter((c) => c.method === "DELETE" && c.path.includes(`/volumes/monoid-${managedNew.id}`)).length;
  assert.equal(volDeleteCallsDuringBackoff, volDeleteCallsBeforeBackoff, "backed-off cleanup entry must not retry during backoff window");

  // Once backoff elapses, cron cleans up remote volume AND local managed_stations, station_members, and cleanup queue!
  await stepClock(61);
  await cronMinute(h);
  assert.equal(plat.sandboxes.has(`monoid-${managedNew.id}`), false);
  assert.equal(plat.volumes.has(`monoid-${managedNew.id}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", managedNew.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", managedNew.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", wsNew, stNew.id))[0] as any).n, 0);
});


async function listenEvents(h: Harness, accessToken: string) {
  const res = await h.fetch("/v1/events", {
    headers: {
      upgrade: "websocket",
      "sec-websocket-protocol": `stillfail-events, stillfail-token.${accessToken}`,
    },
  });
  assert.equal(res.status, 101);
  const ws = res.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    got.push(JSON.parse(event.data as string));
  });
  return {
    ws,
    async take(): Promise<any[]> {
      await h.settled();
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

test("R1 P0 regressions: admin reset leaves zero zombie rows, admin renew cancels unclaimed expiry cleanup, and in-flight create colliding with expiry keeps 90s grace and blocks late enroll", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const dir = await h.object("DIRECTORY", "primary");
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" })).status, 200);

  const issueTimed = async (ttl: number) => {
    const r = await admin("POST", "/v1/admin/invite-codes", {
      cloud_stations: 1,
      cloud_station_size: "standard",
      cloud_station_ttl_seconds: ttl,
      platform_hub_opt_in: true,
    });
    assert.equal(r.status, 200);
    return ((await r.json()) as { code: string }).code;
  };

  // (a) Expired station queued -> admin calls reset:true -> platform_hub_opt_in cleared AND cron removes local managed_stations & station_members (0 zombies).
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const wsReset = ((await (await bob("POST", "/v1/workspaces", { name: "ResetRace", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  const madeReset = await bob("POST", `/v1/workspaces/${wsReset}/serverless-stations`, { pool: "platform" });
  assert.equal(madeReset.status, 200);
  const mReset = ((await madeReset.json()) as any).managed;
  const tokReset = plat.sandboxes.get(`monoid-${mReset.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const stReset = await enrollWithToken(h, tokReset);
  assert.equal(stReset.status, 200);

  await advanceClock(h, 12);
  // Queue cleanup while L4ES delete returns 503.
  plat.state.deleteSandboxStatus = 503;
  await cronMinute(h);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mReset.id))[0] as any).n, 1);

  // Admin resets limits (clears cloud_stations_expires_at & platform_hub_opt_in).
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsReset}/limits`, { reset: true })).status, 200);
  const wsResetRow = (await dir.sqlRows("SELECT cloud_stations, cloud_stations_expires_at, platform_hub_opt_in FROM workspaces WHERE id = ?", wsReset))[0] as any;
  assert.equal(wsResetRow.cloud_stations, null);
  assert.equal(wsResetRow.cloud_stations_expires_at, null);
  assert.equal(wsResetRow.platform_hub_opt_in, null);

  // L4ES delete now succeeds after backoff -> local managed_stations and station_members MUST be cleanly deleted (0 zombies).
  plat.state.deleteSandboxStatus = null;
  await advanceClock(h, 61);
  await cronMinute(h);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mReset.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", mReset.id))[0] as any).n, 0, "admin reset must not leave zombie managed_stations row");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", wsReset, stReset.id))[0] as any).n, 0, "admin reset must not leave zombie station_members row");

  // (b) Real alarm sweep renewal:
  // (b1) Enrolled station queued (unclaimed) by real alarm sweep -> admin renews with cloud_stations: 1 -> expires_at cleared, unclaimed cleanup cancelled, cron keeps station.
  const carolTokens = await h.login("carol");
  const carol = h.as(carolTokens);
  const wsRenew = ((await (await carol("POST", "/v1/workspaces", { name: "RenewRace", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  const madeRenew = await carol("POST", `/v1/workspaces/${wsRenew}/serverless-stations`, { pool: "platform" });
  assert.equal(madeRenew.status, 200);
  const mRenew = ((await madeRenew.json()) as any).managed;
  const tokRenew = plat.sandboxes.get(`monoid-${mRenew.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const stRenew = await enrollWithToken(h, tokRenew);
  assert.equal(stRenew.status, 200);

  // (b2) Unenrolled station queued (unclaimed) by real alarm sweep -> admin renews with cloud_stations: 1 -> cleanup MUST NOT be cancelled; cron deletes remote & local placeholder with zero orphans!
  const erinTokens = await h.login("erin");
  const erin = h.as(erinTokens);
  const wsRenewUnenrolled = ((await (await erin("POST", "/v1/workspaces", { name: "RenewUnenrolled", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  const madeUnenrolled = await erin("POST", `/v1/workspaces/${wsRenewUnenrolled}/serverless-stations`, { pool: "platform" });
  assert.equal(madeUnenrolled.status, 200);
  const mUnenrolled = ((await madeUnenrolled.json()) as any).managed;

  await advanceClock(h, 12);
  // Trigger REAL Directory alarm sweep (queues platform_l4es_cleanup with reason='expired', claimed_at=NULL).
  const sweepRing = await dir.ring();
  assert.equal(sweepRing.failed, null);
  const renewQueueBefore = (await dir.sqlRows("SELECT reason, claimed_at FROM platform_l4es_cleanup WHERE id = ?", mRenew.id))[0] as any;
  assert.equal(renewQueueBefore.reason, "expired");
  assert.equal(renewQueueBefore.claimed_at, null);
  const unenrolledQueueBefore = (await dir.sqlRows("SELECT reason, claimed_at FROM platform_l4es_cleanup WHERE id = ?", mUnenrolled.id))[0] as any;
  assert.equal(unenrolledQueueBefore.reason, "expired");
  assert.equal(unenrolledQueueBefore.claimed_at, null);

  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsRenew}/limits`, { cloud_stations: 1 })).status, 200);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsRenewUnenrolled}/limits`, { cloud_stations: 1 })).status, 200);
  const wsRenewRow = (await dir.sqlRows("SELECT cloud_stations, cloud_stations_expires_at FROM workspaces WHERE id = ?", wsRenew))[0] as any;
  assert.equal(wsRenewRow.cloud_stations, 1);
  assert.equal(wsRenewRow.cloud_stations_expires_at, null, "positive adminSetLimits must clear cloud_stations_expires_at");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mRenew.id))[0] as any).n, 0, "unclaimed expiry cleanup for enrolled station must be cancelled on admin renew");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mUnenrolled.id))[0] as any).n, 1, "expiry cleanup for unenrolled station must NOT be cancelled on admin renew");

  await cronMinute(h);
  assert.equal(plat.sandboxes.has(`monoid-${mRenew.id}`), true, "renewed enrolled station must not be deleted by cron");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", mRenew.id))[0] as any).n, 1);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", wsRenew, stRenew.id))[0] as any).n, 1);
  assert.equal(plat.sandboxes.has(`monoid-${mUnenrolled.id}`), false, "expired unenrolled station must be deleted by cron even after admin renew");
  assert.equal(plat.volumes.has(`monoid-${mUnenrolled.id}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mUnenrolled.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", mUnenrolled.id))[0] as any).n, 0, "expired unenrolled station must leave zero orphan rows after cron confirms deletion");

  // (c) P0 barrier test: station enrolls while unexpired, then L4ES create 201 lands right after expiry -> managedMade stamps claimed_at atomically;
  // adminSetLimits({ cloud_stations: 1 }) during paused direct DELETE must NOT cancel cleanup; after DELETE finishes, remote & local state are 100% consistent!
  const frankTokens = await h.login("frank");
  const frank = h.as(frankTokens);
  const wsBarrier = ((await (await frank("POST", "/v1/workspaces", { name: "BarrierRace", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  let barrierManagedId = "";
  let barrierStationId = "";
  let barrierHit = false;
  plat.state.beforeCreate = async (sbxName: string, payload: any) => {
    barrierManagedId = sbxName.replace(/^monoid-/, "");
    // Station enrolls while workspace is still unexpired!
    const st = await enrollWithToken(h, payload.secrets.STILLFAIL_ENROLL_TOKEN as string);
    assert.equal(st.status, 200);
    barrierStationId = st.id;
    // Now workspace expires right before L4ES create returns 201!
    await advanceClock(h, 12);
  };
  plat.state.beforeDeleteSandbox = async (sbxName: string) => {
    if (sbxName !== `monoid-${barrierManagedId}`) return;
    barrierHit = true;
    // Cleanup row MUST already be claimed by managedMade!
    const qRow = (await dir.sqlRows("SELECT reason, claimed_at FROM platform_l4es_cleanup WHERE id = ?", barrierManagedId))[0] as any;
    assert.equal(qRow.reason, "expired");
    assert.ok(typeof qRow.claimed_at === "number", "managedMade must atomically stamp claimed_at before direct remote DELETE");
    // Admin renews during paused direct DELETE -> must NOT cancel claimed cleanup!
    assert.equal((await admin("POST", `/v1/admin/workspaces/${wsBarrier}/limits`, { cloud_stations: 1 })).status, 200);
    assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", barrierManagedId))[0] as any).n, 1, "claimed direct-delete cleanup must survive admin renew");
  };
  const barrierRes = await frank("POST", `/v1/workspaces/${wsBarrier}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.beforeDeleteSandbox = null;
  assert.equal(barrierRes.status, 404);
  assert.equal(barrierHit, true);
  assert.equal(plat.sandboxes.has(`monoid-${barrierManagedId}`), false);
  assert.equal(plat.volumes.has(`monoid-${barrierManagedId}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", barrierManagedId))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", barrierManagedId))[0] as any).n, 0, "no zombie managed_stations after direct-delete + concurrent admin renew");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", wsBarrier, barrierStationId))[0] as any).n, 0, "no zombie station_members after direct-delete + concurrent admin renew");

  // (d) In-flight platform create colliding with expiry: keeps 90s grace window AND keeps local placeholder row until remote deletion confirmed!
  const daveTokens = await h.login("dave");
  const dave = h.as(daveTokens);
  const wsFlight = ((await (await dave("POST", "/v1/workspaces", { name: "InFlightExp", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  let capturedEnrollTok = "";
  let inFlightId = "";
  plat.state.sandboxCreateReply = { status: 502, body: { error: "upstream_timeout" } };
  plat.state.beforeCreate = async (sbxName: string, payload: any) => {
    inFlightId = sbxName.replace(/^monoid-/, "");
    capturedEnrollTok = payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
    // Advance clock past workspace expiry WHILE upstream create is still in flight!
    await advanceClock(h, 12);
    // Run cron while create is in flight -> sweepExpiredCloudStations must queue with 90s grace (not immediate delete).
    await cronMinute(h);
  };
  const flightRes = await dave("POST", `/v1/workspaces/${wsFlight}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.sandboxCreateReply = null;
  assert.equal(flightRes.status, 502);
  assert.ok(inFlightId !== "" && capturedEnrollTok !== "");

  // Cleanup entry AND local managed_stations placeholder MUST remain queued under 90s grace even after an early cron!
  await cronMinute(h);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", inFlightId))[0] as any).n, 1, "in-flight create hitting expiry must keep 90s grace window");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", inFlightId))[0] as any).n, 1, "expired unenrolled station must keep local placeholder until L4ES delete confirmed");

  // Upstream lands late during grace window; once 90s grace elapses, cron cleans up remote sandbox & volume, local placeholder, and dequeues!
  plat.sandboxes.set(`monoid-${inFlightId}`, { id: 888, name: `monoid-${inFlightId}`, workspace: wsFlight, payload: {} });
  plat.volumes.add(`monoid-${inFlightId}`);
  await advanceClock(h, 95);
  await cronMinute(h);
  assert.equal(plat.sandboxes.has(`monoid-${inFlightId}`), false);
  assert.equal(plat.volumes.has(`monoid-${inFlightId}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", inFlightId))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", inFlightId))[0] as any).n, 0);

  // (e) Late enroll hits stations.ts expiry branch directly BEFORE any cron/alarm sweep (while enrollment row is still in DB):
  // atomically deletes token, enqueues platform_l4es_cleanup (reason='expired'), returns 404; even if admin renews immediately,
  // cron cleans up the expired unenrolled station and releases quota so a replacement station can be created!
  const graceTokens = await h.login("grace");
  const grace = h.as(graceTokens);
  const wsLate = ((await (await grace("POST", "/v1/workspaces", { name: "LateEnrollDirect", invite_code: await issueTimed(10) })).json()) as { id: string }).id;
  const madeLate = await grace("POST", `/v1/workspaces/${wsLate}/serverless-stations`, { pool: "platform" });
  assert.equal(madeLate.status, 200);
  const mLate = ((await madeLate.json()) as any).managed;
  const tokLate = plat.sandboxes.get(`monoid-${mLate.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM enrollments WHERE workspace = ?", wsLate))[0] as any).n, 1);
  // Advance clock past expiry WITHOUT running cron or alarm!
  await advanceClock(h, 12);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM enrollments WHERE workspace = ?", wsLate))[0] as any).n, 1, "enrollment row must still exist before direct late enroll");
  const directLate = await enrollWithToken(h, tokLate);
  assert.equal(directLate.status, 404);
  assert.equal((directLate.body as any)?.error, "enrollment_not_found");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM enrollments WHERE workspace = ?", wsLate))[0] as any).n, 0, "stations.ts expiry fence must delete the enrollment token");
  const lateQueued = (await dir.sqlRows("SELECT reason, claimed_at FROM platform_l4es_cleanup WHERE id = ?", mLate.id))[0] as any;
  assert.equal(lateQueued?.reason, "expired", "stations.ts expiry fence must atomically enqueue platform_l4es_cleanup");
  assert.equal(lateQueued?.claimed_at, null);
  // Admin renews immediately -> unenrolled expired cleanup MUST NOT be cancelled; cron cleans up remote & local placeholder, freeing quota!
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsLate}/limits`, { cloud_stations: 1 })).status, 200);
  await cronMinute(h);
  assert.equal(plat.sandboxes.has(`monoid-${mLate.id}`), false);
  assert.equal(plat.volumes.has(`monoid-${mLate.id}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", mLate.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", mLate.id))[0] as any).n, 0);
  const replacement = await grace("POST", `/v1/workspaces/${wsLate}/serverless-stations`, { pool: "platform" });
  assert.equal(replacement.status, 200, "quota must be freed so a replacement platform station can be created after cleanup");
});

test("R1 P1/P2 matrix: paid account redeem, standard backward-compat with ordinary codes, beta mix 400, concurrency race, too_many_workspaces preserves code, hub.mode=all, rig refusal, zero-station expiry event, member WS filter, and index EQP", async (t) => {
  const plat = fakePlatformL4es();
  const hubKey = makeHubIdentityKey();
  const h = await harness({
    l4es: { origin: PLATFORM_URL, respond: plat.respond },
    l4esPlatform: PLATFORM_JSON,
    hubIdentity: () => ({ status: 200, body: hubIdentityPayload([hubKey]) }),
  });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const dir = await h.object("DIRECTORY", "primary");

  // 1. beta: true mixed with cloud_stations or platform_hub_opt_in -> 400 invalid_request.
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { beta: true, cloud_stations: 1 })).status, 400);
  assert.equal((await admin("POST", "/v1/admin/invite-codes", { beta: true, platform_hub_opt_in: true })).status, 400);

  // 2. Paid account redeems timed invite code (sets workspace-scoped grant + hub_enabled=1 even while Hub is off, never sets beta=1).
  const paidTokens = await h.login("paiduser");
  const paidClient = h.as(paidTokens);
  await seedPaidSub(h, paidTokens.subject, "pro");
  const paidCode = ((await (await admin("POST", "/v1/admin/invite-codes", {
    cloud_stations: 1,
    cloud_station_size: "standard",
    cloud_station_ttl_seconds: 300,
    platform_hub_opt_in: true,
  })).json()) as { code: string }).code;
  const wsPaid = ((await (await paidClient("POST", "/v1/workspaces", { name: "PaidTrial", invite_code: paidCode })).json()) as { id: string }).id;
  const paidWsRow = (await dir.sqlRows("SELECT cloud_stations, cloud_stations_expires_at, platform_hub_opt_in, hub_enabled FROM workspaces WHERE id = ?", wsPaid))[0] as any;
  assert.equal(paidWsRow.cloud_stations, 1);
  assert.ok(paidWsRow.cloud_stations_expires_at > h.now());
  assert.equal(paidWsRow.platform_hub_opt_in, 1);
  assert.equal(paidWsRow.hub_enabled, 1, "platform_hub_opt_in invite must set hub_enabled=1 even when Hub is initially off");
  assert.equal(((await dir.sqlRows("SELECT beta FROM users WHERE sub = ?", paidTokens.subject))[0] as any).beta, null);

  // 3. Standard account passing already-used and expired ORDINARY invite codes still returns 200 (100% backward compat).
  const ordCode1 = ((await (await admin("POST", "/v1/admin/invite-codes", { note: "ord-used" })).json()) as { code: string }).code;
  const ordCode2 = ((await (await admin("POST", "/v1/admin/invite-codes", { note: "ord-expired" })).json()) as { code: string }).code;
  const firstUser = h.as(await h.login("firstuser"));
  assert.equal((await firstUser("POST", "/v1/workspaces", { name: "UseOrd", invite_code: ordCode1 })).status, 200);
  await dir.sqlRun("UPDATE invite_codes SET expires_at = ? WHERE code = ?", h.now() - 10, ordCode2);
  const stdTokens = await h.login("stduser");
  const stdClient = h.as(stdTokens);
  assert.equal((await admin("POST", `/v1/admin/users/${encodeURIComponent(stdTokens.subject)}/may-create`, { on: true })).status, 200);
  assert.equal((await stdClient("POST", "/v1/workspaces", { name: "StdOrdUsed", invite_code: ordCode1 })).status, 200);
  assert.equal((await stdClient("POST", "/v1/workspaces", { name: "StdOrdExp", invite_code: ordCode2 })).status, 200);

  // 4. Concurrent 2-user race for the same timed invite code -> strictly 1 succeeds (200), 1 fails (409).
  const raceCode = ((await (await admin("POST", "/v1/admin/invite-codes", { cloud_stations: 1, cloud_station_ttl_seconds: 300 })).json()) as { code: string }).code;
  const r1User = h.as(await h.login("racer1"));
  const r2User = h.as(await h.login("racer2"));
  const [raceA, raceB] = await Promise.all([
    r1User("POST", "/v1/workspaces", { name: "RaceA", invite_code: raceCode }),
    r2User("POST", "/v1/workspaces", { name: "RaceB", invite_code: raceCode }),
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 409]);

  // 5. Account at too_many_workspaces cap passing a timed invite code -> 429 AND code is NOT consumed!
  const cappedCode = ((await (await admin("POST", "/v1/admin/invite-codes", { cloud_stations: 1, cloud_station_ttl_seconds: 300 })).json()) as { code: string }).code;
  // Standard workspace cap is 5; stdClient already created 2, create 3 more to hit 5.
  for (let i = 0; i < 3; i++) {
    assert.equal((await stdClient("POST", "/v1/workspaces", { name: `Fill${i}` })).status, 200);
  }
  const overCap = await stdClient("POST", "/v1/workspaces", { name: "OverCap", invite_code: cappedCode });
  assert.equal(overCap.status, 429);
  assert.equal(((await overCap.json()) as any).error, "too_many_workspaces");
  const otherUser = h.as(await h.login("otheruser"));
  assert.equal((await otherUser("POST", "/v1/workspaces", { name: "StillValid", invite_code: cappedCode })).status, 200, "failed too_many_workspaces must not consume invite code");

  // 6. hub.mode = "all" with ONLY platform_hub_opt_in=true (hub_enabled=NULL) allows workspace-scoped platform station, while rig is refused!
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
  const wsModeAll = ((await (await otherUser("POST", "/v1/workspaces", { name: "ModeAllWs" })).json()) as { id: string }).id;
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsModeAll}/limits`, { cloud_stations: 1, cloud_station_size: "standard" })).status, 200);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsModeAll}/hub`, { platform_hub_opt_in: true })).status, 200);
  const modeAllMade = await otherUser("POST", `/v1/workspaces/${wsModeAll}/serverless-stations`, { pool: "platform" });
  assert.equal(modeAllMade.status, 200);
  const modeAllManaged = ((await modeAllMade.json()) as any).managed;
  const modeAllTok = plat.sandboxes.get(`monoid-${modeAllManaged.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const modeAllSt = await enrollWithToken(h, modeAllTok);
  assert.equal(modeAllSt.status, 200);
  const modeAllFrame = JSON.parse((await dir.stationState(modeAllSt.id)) as string) as any;
  assert.deepEqual(modeAllFrame.hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [wsModeAll] });

  // A rig membership (`rig = 1`) on a platform station immediately refuses Hub!
  await dir.sqlRun("UPDATE station_members SET rig = 1 WHERE workspace = ? AND station = ?", wsModeAll, modeAllSt.id);
  const rigFrame = JSON.parse((await dir.stationState(modeAllSt.id)) as string) as any;
  assert.equal("hub" in rigFrame, false, "rig platform station must never receive hub");
  const rigTok = await signStationPost(h, modeAllSt, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "f".repeat(64) });
  assert.equal(rigTok.status, 403);

  // 7. Ordinary member never sees platform_hub_opt_in in GET view OR incremental /v1/events WS!
  const memTokens = await h.login("plainmember");
  const memClient = h.as(memTokens);
  assert.equal((await otherUser("POST", `/v1/workspaces/${wsModeAll}/members`, { emails: ["plainmember@example.test"], role: "member" })).status, 200);
  const memView = (await (await memClient("GET", `/v1/workspaces/${wsModeAll}`)).json()) as any;
  assert.equal("platform_hub_opt_in" in memView, false, "member GET view must omit platform_hub_opt_in");
  const memEvents = await listenEvents(h, memTokens.access_token);
  await memEvents.take();
  // Toggle platform_hub_opt_in false -> true AND rename workspace so member receives real incremental WS events;
  // assert events are non-empty and NEVER include platform_hub_opt_in!
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsModeAll}/hub`, { platform_hub_opt_in: false })).status, 200);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsModeAll}/hub`, { platform_hub_opt_in: true })).status, 200);
  assert.equal((await otherUser("PATCH", `/v1/workspaces/${wsModeAll}`, { name: "ModeAllWs-Renamed" })).status, 200);
  const memDiffEvents = await memEvents.take();
  assert.ok(
    memDiffEvents.some((ev) => ev.type === "workspace" && ev.id === wsModeAll),
    "plain member must receive non-empty incremental workspace WS events",
  );
  for (const ev of memDiffEvents) {
    assert.equal(JSON.stringify(ev).includes("platform_hub_opt_in"), false, "member incremental WS event must not leak platform_hub_opt_in");
  }
  memEvents.ws.close();

  // 8. Zero-station timed workspace expiring via REAL Directory alarm (dir.ring()) pushes `changed` event over /v1/events WS once (no alarm loop),
  // AND preserves #18743 storage_gib / replica_monthly_puts overrides on the same workspace!
  const zeroTokens = await h.login("zerostation");
  const zeroClient = h.as(zeroTokens);
  const zeroCode = ((await (await admin("POST", "/v1/admin/invite-codes", {
    cloud_stations: 1,
    cloud_station_ttl_seconds: 25,
    platform_hub_opt_in: true,
  })).json()) as { code: string }).code;
  const wsZero = ((await (await zeroClient("POST", "/v1/workspaces", { name: "ZeroStationExp", invite_code: zeroCode })).json()) as { id: string }).id;
  // Set #18743 replica storage quotas alongside timed cloud_stations on the same workspace.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsZero}/limits`, { storage_gib: 25, replica_monthly_puts: 5000 })).status, 200);
  // Seed told view via a workspace mutation so incremental diff is tracked.
  const zeroBefore = (await (await zeroClient("PATCH", `/v1/workspaces/${wsZero}`, { name: "ZeroStationExp-Seeded" })).json()) as any;
  assert.equal(zeroBefore.cloud_station.limit, 1);
  assert.equal(zeroBefore.platform_hub_opt_in, true);
  const zeroEvents = await listenEvents(h, zeroTokens.access_token);
  await zeroEvents.take();
  await advanceClock(h, 30);
  // Trigger standalone Directory alarm directly (NOT cronMinute)!
  const ring1 = await dir.ring();
  assert.equal(ring1.failed, null);
  const zeroAfterEvents = await zeroEvents.take();
  assert.ok(
    zeroAfterEvents.some((ev) => ev.type === "workspace" && ev.id === wsZero && Array.isArray(ev.unset) && ev.unset.includes("cloud_station")),
    "zero-station expired workspace alarm must push incremental workspace changed event unsetting cloud_station",
  );
  // Alarm must NOT re-arm immediately for this already-notified zero-station workspace.
  const ring2 = await dir.ring();
  assert.equal(ring2.failed, null);
  const zeroDupEvents = await zeroEvents.take();
  assert.equal(zeroDupEvents.filter((ev) => ev.type === "workspace" && ev.id === wsZero).length, 0, "zero-station expiry must notify once without looping");
  zeroEvents.ws.close();

  // #18743 coexistence: storage_gib & replica_monthly_puts remain intact after cloud_stations expiry!
  const wsZeroAfterRow = (await dir.sqlRows("SELECT storage_gib, replica_monthly_puts, cloud_stations_expired_notified_at FROM workspaces WHERE id = ?", wsZero))[0] as any;
  assert.equal(wsZeroAfterRow.storage_gib, 25, "storage_gib must remain intact after timed cloud_stations expiry");
  assert.equal(wsZeroAfterRow.replica_monthly_puts, 5000, "replica_monthly_puts must remain intact after timed cloud_stations expiry");
  assert.ok(typeof wsZeroAfterRow.cloud_stations_expired_notified_at === "number");
  const notifiedMs = (wsZeroAfterRow.cloud_stations_expired_notified_at as number) * 1000;
  assert.ok(ring1.next === null || ring1.next > notifiedMs, `ring1.next must not re-arm immediately: ${ring1.next} vs ${notifiedMs}`);
  assert.ok(ring2.next === null || ring2.next > notifiedMs, `ring2.next must not re-arm immediately: ${ring2.next} vs ${notifiedMs}`);
  const wsZeroAfterView = (await (await zeroClient("GET", `/v1/workspaces/${wsZero}`)).json()) as any;
  assert.equal("cloud_station" in wsZeroAfterView, false);

  // 9. P2: EXPLAIN QUERY PLAN uses partial index `managed_stations_platform_by_station`.
  const planRows = await dir.sqlRows(
    "EXPLAIN QUERY PLAN SELECT 1 AS x FROM managed_stations WHERE station = ? AND pool = 'platform' LIMIT 1",
    modeAllSt.id,
  );
  const planText = planRows.map((r: any) => String(r.detail ?? "")).join(" | ");
  assert.ok(planText.includes("managed_stations_platform_by_station"), `expected managed_stations_platform_by_station in EQP, got: ${planText}`);
});
