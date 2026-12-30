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
      if (state.deleteSandboxStatus !== null) return { status: state.deleteSandboxStatus };
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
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

  // 4. Mixed-member platform station (>1 workspace): even when wsNew has platform_hub_opt_in=1, Hub routing & Hub wake MUST be refused!
  const wsExtra = ((await (await lin("POST", "/v1/workspaces", { name: "Extra" })).json()) as { id: string }).id;
  await dir.sqlRun(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, 'JoinedExtra', ?, ?)",
    wsExtra,
    stNew.id,
    h.now() + 1,
    linTokens.subject,
  );
  const mixedFrame = JSON.parse((await dir.stationState(stNew.id)) as string) as any;
  assert.equal("hub" in mixedFrame, false, "mixed-member platform station must return hub: null");
  const mixedTok = await signStationPost(h, stNew, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: "c".repeat(64) });
  assert.equal(mixedTok.status, 403);
  const mixedWake = await callHubWake(wsNew, stNew.id);
  assert.equal(mixedWake.status, 404);
  assert.equal(((await mixedWake.json()) as any).code, "station_not_managed");

  // Remove extra membership -> single-workspace Hub works again.
  await dir.sqlRun("DELETE FROM station_members WHERE workspace = ? AND station = ?", wsExtra, stNew.id);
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

  // Re-enable before expiry test so we verify expiry alone disables Hub.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsNew}/hub`, { platform_hub_opt_in: true })).status, 200);
  await presence.take();
  presence.ws.close();

  // 6. Advance clock past cloud_stations_expires_at: caps zero out, create/wake/Hub refused, durable cleanup queued & never deletes local rows before L4ES confirms!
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

  // Durable cleanup: when L4ES DELETE returns 503, station is queued in platform_l4es_cleanup and local rows stay intact!
  plat.state.deleteSandboxStatus = 503;
  await cronMinute(h);
  const cleanupRows = await dir.sqlRows("SELECT id FROM platform_l4es_cleanup WHERE id = ?", managedNew.id);
  assert.equal(cleanupRows.length, 1, "expired platform station must enqueue into platform_l4es_cleanup");
  const managedStillThere = await dir.sqlRows("SELECT id FROM managed_stations WHERE id = ?", managedNew.id);
  assert.equal(managedStillThere.length, 1, "local managed_stations row must not be deleted before L4ES confirms delete");
  const memberStillThere = await dir.sqlRows("SELECT station FROM station_members WHERE workspace = ? AND station = ?", wsNew, stNew.id);
  assert.equal(memberStillThere.length, 1, "station_members row must not be deleted before L4ES confirms delete");

  // Once L4ES DELETE succeeds and the retry backoff window elapses, cron cleans up remote sandbox/volume AND local managed_stations, station_members, and cleanup queue!
  plat.state.deleteSandboxStatus = null;
  await stepClock(61);
  await cronMinute(h);
  assert.equal(plat.sandboxes.has(`monoid-${managedNew.id}`), false);
  assert.equal(plat.volumes.has(`monoid-${managedNew.id}`), false);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup WHERE id = ?", managedNew.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", managedNew.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", wsNew, stNew.id))[0] as any).n, 0);
});
