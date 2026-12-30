import assert from "node:assert/strict";
import test from "node:test";
import { parsePlatformL4es } from "../src/l4es.ts";
import { PLANS } from "../src/directory/types.ts";
import { harness, type OutboundRequest } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;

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

type Call = { method: string; path: string; auth?: string; body: string };

function fakePlatformL4es() {
  const calls: Call[] = [];
  let nextId = 100;
  const sandboxes = new Map<string, { id: number; name: string; workspace: string; payload: any }>();
  const volumes = new Set<string>();
  const state = {
    images: [] as { name: string; sha256: string }[],
    wakeStatus: 200,
    wakeBody: { status: "running", code: "ok" } as Record<string, unknown>,
    sandboxRead: null as null | { status: number; body: Record<string, unknown> },
    imageAddReply: null as null | { status: number; body: Record<string, unknown> },
    sandboxCreateReply: null as null | { status: number; body: Record<string, unknown> },
    sandboxCreateAfterPersist: null as null | { status: number; body: Record<string, unknown> },
    deleteSandboxStatus: null as null | number,
    deleteVolumeStatus: null as null | number,
    failingDeleteSandboxes: new Set<string>(),
    beforeCreate: null as null | ((name: string) => Promise<void>),
    onVolumesGet: null as null | (() => Promise<void>),
    deleted: 204,
  };
  const respond = async (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value), headers: { "content-type": "application/json" } });
    if (request.headers.authorization !== `Bearer ${PLATFORM_TOKEN}`) {
      return json(401, { error: "invalid_token" });
    }
    if (url.pathname === `/api/workspaces/${PLATFORM_ORG}/images`) {
      if (request.method === "GET") return json(200, { default: "standard", standard: {}, max: 5, images: state.images });
      if (state.imageAddReply) return json(state.imageAddReply.status, state.imageAddReply.body);
      const added = JSON.parse(body) as { name: string; sha256: string };
      state.images.push({ name: added.name, sha256: added.sha256 });
      return json(201, added);
    }
    if (request.method === "POST" && url.pathname === `/api/workspaces/${PLATFORM_ORG}/sandboxes`) {
      const payload = JSON.parse(body) as any;
      if (state.beforeCreate) await state.beforeCreate(payload.name);
      if (state.sandboxCreateReply) return json(state.sandboxCreateReply.status, state.sandboxCreateReply.body);
      const id = nextId++;
      sandboxes.set(payload.name, { id, name: payload.name, workspace: payload.metadata?.monoid_workspace ?? "", payload });
      volumes.add(payload.volume ?? payload.name);
      if (state.sandboxCreateAfterPersist) return json(state.sandboxCreateAfterPersist.status, state.sandboxCreateAfterPersist.body);
      return json(201, { id, name: payload.name, state: "pending" });
    }
    if (request.method === "GET" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/sandboxes/`)) {
      if (state.sandboxRead) return json(state.sandboxRead.status, state.sandboxRead.body);
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const sbx = sandboxes.get(name);
      if (!sbx) return json(404, { error: `There is no sandbox named ${name}.` });
      return json(200, { id: sbx.id, name: sbx.name, state: "running", metadata: { monoid_workspace: sbx.workspace, monoid_pool: "platform" } });
    }
    if (request.method === "DELETE" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/sandboxes/`)) {
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (state.deleteSandboxStatus !== null || state.failingDeleteSandboxes.has(name)) {
        return { status: state.deleteSandboxStatus ?? 503 };
      }
      if (!sandboxes.delete(name)) return json(404, { error: `There is no sandbox named ${name}.` });
      return { status: state.deleted };
    }
    if (request.method === "DELETE" && url.pathname.startsWith(`/api/workspaces/${PLATFORM_ORG}/volumes/`)) {
      if (state.deleteVolumeStatus !== null) return { status: state.deleteVolumeStatus };
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (!volumes.delete(name)) return json(404, { error: `There is no volume named ${name}.` });
      return { status: state.deleted };
    }
    if (request.method === "GET" && url.pathname === `/api/workspaces/${PLATFORM_ORG}/volumes`) {
      if (state.onVolumesGet) await state.onVolumesGet();
      return json(200, { volumes: [...volumes].map((name) => ({ name })) });
    }
    if (request.method === "POST" && url.pathname === "/v1/wake") {
      return json(state.wakeStatus, state.wakeBody);
    }
    return json(404, { error: "not_found" });
  };
  return { calls, sandboxes, volumes, state, respond };
}

async function cronMinute(h: Harness) {
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: new Date("2026-01-01T00:01:00Z") })).outcome, "ok");
}

test("parsePlatformL4es validates strictly and fails closed to null", () => {
  assert.equal(parsePlatformL4es({}), null);
  assert.equal(parsePlatformL4es({ L4ES_PLATFORM_JSON: "" }), null);
  assert.equal(parsePlatformL4es({ L4ES_PLATFORM_JSON: "not-json" }), null);
  assert.equal(parsePlatformL4es({ L4ES_PLATFORM_JSON: "[]" }), null);
  assert.deepEqual(
    parsePlatformL4es({ L4ES_PLATFORM_JSON: JSON.stringify({ url: "https://l4es.example.test///", org_id: 12, token: "tok_abc" }) }),
    { url: "https://l4es.example.test", org_id: 12, token: "tok_abc" },
  );
  assert.deepEqual(
    parsePlatformL4es({ L4ES_PLATFORM_JSON: JSON.stringify({ url: "https://l4es.example.test:8443/", org_id: 9007199254740991, token: "tok_port" }) }),
    { url: "https://l4es.example.test:8443", org_id: 9007199254740991, token: "tok_port" },
  );
  assert.deepEqual(
    parsePlatformL4es({ L4ES_PLATFORM_JSON: JSON.stringify({ url: "https://l4es.example.test", org_id: 1.0, token: "tok_float_int" }) }),
    { url: "https://l4es.example.test", org_id: 1, token: "tok_float_int" },
  );
  const valid = { url: "https://l4es.example.test", org_id: 12, token: "tok_abc" };
  for (const bad of [
    { ...valid, url: "http://l4es.example.test" },
    { ...valid, url: "https://user:pass@l4es.example.test" },
    { ...valid, url: "https://l4es.example.test?x=1" },
    { ...valid, url: "https://l4es.example.test?" },
    { ...valid, url: "https://l4es.example.test#hash" },
    { ...valid, url: "https://l4es.example.test#" },
    { ...valid, url: "https://l4es.example.test/prefix" },
    { ...valid, url: "https://l4es.example.test/api/v1" },
    { ...valid, url: "https://l4es.example.test/." },
    { ...valid, url: "https://l4es.example.test/x;p=1" },
    { ...valid, url: "https://l4es.example.test/a b" },
    { ...valid, url: "https://l4es.example.test:abc" },
    { ...valid, url: "https://l4es.example.test:0" },
    { ...valid, url: "https://l4es.example.test:99999" },
    { ...valid, url: "https://l4es.example.test:" },
    { ...valid, url: "https://192.0.2.999" },
    { ...valid, url: "https://[::1" },
    { ...valid, org_id: 0 },
    { ...valid, org_id: -1 },
    { ...valid, org_id: 9007199254740992 },
    { ...valid, org_id: 1.5 },
    { ...valid, org_id: true },
    { ...valid, org_id: "12" },
    { ...valid, token: "" },
    { ...valid, token: "tok space" },
    { ...valid, token: "tok\n" },
    { ...valid, token: " tok" },
  ]) {
    assert.equal(parsePlatformL4es({ L4ES_PLATFORM_JSON: JSON.stringify(bad) }), null, JSON.stringify(bad));
  }
});

test("Free/Standard/Pro/Team quotas, cross-workspace account cap, size/system refusal, and dark-launch visibility", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  const ws1 = ((await (await bob("POST", "/v1/workspaces", { name: "W1" })).json()) as { id: string }).id;
  const ws2 = ((await (await bob("POST", "/v1/workspaces", { name: "W2" })).json()) as { id: string }).id;

  // Free plan has no cloud_stations quota.
  const freeView = (await (await bob("GET", `/v1/workspaces/${ws1}`)).json()) as any;
  assert.equal("cloud_station" in freeView, false);
  const freeAttempt = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, {});
  assert.equal(freeAttempt.status, 403);
  assert.equal(((await freeAttempt.json()) as any).error, "l4es_not_enabled");
  const freeExplicit = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform" });
  assert.equal(freeExplicit.status, 429);
  assert.equal(((await freeExplicit.json()) as any).error, "too_many_cloud_stations");

  // Upgrade to Pro: 1 standard platform station shared across all personal workspaces.
  await seedPaidSub(h, bobTokens.subject, "pro");
  assert.equal(PLANS.pro.cloud_stations, 1);
  assert.equal(PLANS.pro.cloud_station_size, "standard");

  // Invalid pool / sleep_mode rejected 400.
  assert.equal((await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "invalid" })).status, 400);
  assert.equal((await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { sleep_mode: "never" })).status, 400);

  // macOS and large rejected on Pro.
  const macAttempt = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform", system: "macos" });
  assert.equal(macAttempt.status, 403);
  assert.equal(((await macAttempt.json()) as any).error, "cloud_station_system_not_allowed");
  const largeAttempt = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform", size: "large" });
  assert.equal(largeAttempt.status, 403);
  assert.equal(((await largeAttempt.json()) as any).error, "cloud_station_size_not_allowed");

  // Create Pro platform station on W1 without workspace_l4es or Hub!
  const created1 = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, {});
  assert.equal(created1.status, 200);
  const managed1 = ((await created1.json()) as any).managed;
  assert.equal(managed1.pool, "platform");
  assert.equal(managed1.sleep_mode, "auto");
  assert.equal(managed1.size, "standard");

  // Verify L4ES received platform env & metadata.
  const sbx1 = plat.sandboxes.get(`monoid-${managed1.id}`)!;
  assert.equal(sbx1.payload.env.STILLFAIL_ORIGIN, h.origin);
  assert.equal(sbx1.payload.env.STILLFAIL_SLEEP_MODE, "auto");
  assert.equal(sbx1.payload.env.STILLFAIL_CLOUD_STATION, "1");
  assert.equal(sbx1.payload.metadata.monoid_workspace, ws1);
  assert.equal(sbx1.payload.metadata.monoid_pool, "platform");

  // Pro account-level limit blocks creating a 2nd platform station in W2!
  const secondWsAttempt = await bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, {});
  assert.equal(secondWsAttempt.status, 429, "Pro cross-workspace limit must fail 429");
  assert.equal(((await secondWsAttempt.json()) as any).error, "too_many_cloud_stations");

  // Manager sees cloud_station summary; member does not.
  assert.equal((await bob("POST", `/v1/workspaces/${ws1}/members`, { emails: ["carol@example.test"], role: "member" })).status, 200);
  const carol = h.as(await h.login("carol"));
  const ownerView = (await (await bob("GET", `/v1/workspaces/${ws1}`)).json()) as any;
  assert.deepEqual(ownerView.cloud_station, { limit: 1, used: 1, size: "standard", scope: "account" });
  const memberView = (await (await carol("GET", `/v1/workspaces/${ws1}`)).json()) as any;
  assert.equal("cloud_station" in memberView, false);

  // Upgrade to Team: 3 large stations, default size is "large".
  await seedPaidSub(h, bobTokens.subject, "team");
  const created2 = await bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, { sleep_mode: "always_on" });
  assert.equal(created2.status, 200);
  const managed2 = ((await created2.json()) as any).managed;
  assert.equal(managed2.size, "large");
  assert.equal(managed2.sleep_mode, "always_on");
  const created3 = await bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, {});
  assert.equal(created3.status, 200);
  const created4 = await bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, {});
  assert.equal(created4.status, 429);
  assert.equal(((await created4.json()) as any).error, "too_many_cloud_stations");

  // Failed record still counts toward quota.
  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("UPDATE managed_stations SET failed = 1 WHERE id = ?", managed2.id);
  const createdWhileFailed = await bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, {});
  assert.equal(createdWhileFailed.status, 429);

  // Admin overview reports { total, platform, always_on }.
  const admin = h.as(await h.login("alice"), "admin");
  const overview = (await (await admin("GET", "/v1/admin/overview")).json()) as any;
  assert.deepEqual(overview.cloud_stations, { total: 3, platform: 3, always_on: 1 });
});

test("Enterprise/CFT explicit cloud_stations override works without personal Stripe and resets cleanly", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const bob = h.as(await h.login("bob"));
  const madeWs = await admin("POST", "/v1/admin/workspaces", { name: "Acme", owners: ["bob@example.test"], members: 5, stations: 1 });
  assert.equal(madeWs.status, 200);
  const ws = ((await madeWs.json()) as { id: string }).id;

  // Enterprise workspace defaults to 0 cloud stations until explicitly granted.
  assert.equal((await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" })).status, 429);

  // Grant 2 large cloud stations independently of members/stations.
  const setRes = await admin("POST", `/v1/admin/workspaces/${ws}/limits`, { cloud_stations: 2, cloud_station_size: "large" });
  assert.equal(setRes.status, 200);
  assert.deepEqual(await setRes.json(), { members: 5, stations: 1, cloud_stations: 2, cloud_station_size: "large" });

  const adminWs = ((await (await admin("GET", `/v1/admin/workspaces/${ws}`)).json()) as any).workspace;
  assert.equal(adminWs.cloud_stations, 2);
  assert.equal(adminWs.cloud_station_size, "large");

  const view = (await (await bob("GET", `/v1/workspaces/${ws}`)).json()) as any;
  assert.deepEqual(view.cloud_station, { limit: 2, used: 0, size: "large", scope: "workspace" });

  const c1 = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, {});
  assert.equal(c1.status, 200);
  assert.equal(((await c1.json()) as any).managed.size, "large");

  // Reset clears cloud_stations & cloud_station_size back to NULL.
  const resetRes = await admin("POST", `/v1/admin/workspaces/${ws}/limits`, { reset: true });
  assert.equal(resetRes.status, 200);
  const adminWsAfter = ((await (await admin("GET", `/v1/admin/workspaces/${ws}`)).json()) as any).workspace;
  assert.equal("cloud_stations" in adminWsAfter, false);
  assert.equal("cloud_station_size" in adminWsAfter, false);
});

test("Platform station requires no Hub, stays isolated under hub.mode=all, and does not consume BYO stationCap", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");

  // Set Hub mode = "all" to confirm personal platform cloud stations do NOT get Hub enabled!
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
  const ws = ((await (await bob("POST", "/v1/workspaces", { name: "Solo" })).json()) as { id: string }).id;

  // Fill BYO stations up to Pro cap (10).
  const dir = await h.object("DIRECTORY", "primary");
  await dir.fillStations(ws, PLANS.pro.stations);

  // Creating a platform station succeeds even when BYO stationCap is full!
  const made = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  assert.equal(made.status, 200);
  const managed = ((await made.json()) as any).managed;

  // Grab enrollment token from L4ES sandbox payload and enroll!
  const enrollToken = plat.sandboxes.get(`monoid-${managed.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const enrolled = await enrollWithToken(h, enrollToken);
  assert.equal(enrolled.status, 200, "platform station must enroll even when BYO stations are full");

  // Verify Hub was NOT enabled on the workspace and /v1/me exposes no hub_url.
  const row = (await dir.sqlRows("SELECT hub_enabled FROM workspaces WHERE id = ?", ws))[0] as any;
  assert.equal(row.hub_enabled, null);
  const me = (await (await bob("GET", "/v1/me")).json()) as any;
  assert.equal(me.workspaces.find((w: any) => w.id === ws).hub_url, undefined);

  // Removing 1 BYO station leaves room for 1 more BYO station despite the enrolled platform station!
  const viewBefore = (await (await bob("GET", `/v1/workspaces/${ws}`)).json()) as any;
  const byoStation = viewBefore.stations.find((s: any) => s.id !== enrolled.id);
  assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/stations/${byoStation.id}`)).status, 200);
  const byoIssued = await bob("POST", `/v1/workspaces/${ws}/enrollments`, { name: "Extra BYO" });
  assert.equal(byoIssued.status, 200, "BYO station cap must exclude platform cloud stations");
  const byoToken = ((await byoIssued.json()) as { token: string }).token;
  assert.equal((await enrollWithToken(h, byoToken)).status, 200);
  // Now BYO is full again (10 BYO + 1 platform = 11 total).
  assert.equal((await bob("POST", `/v1/workspaces/${ws}/enrollments`, { name: "Overflow BYO" })).status, 429);
});

test("Direct wake (id & station hex), member/outsider auth, cooldown, recoverSandbox, token redaction, sleep_mode PATCH + state frame, delete & disconnectL4es", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const ws = ((await (await bob("POST", "/v1/workspaces", { name: "WakeWs" })).json()) as { id: string }).id;
  assert.equal((await bob("POST", `/v1/workspaces/${ws}/members`, { emails: ["carol@example.test"], role: "member" })).status, 200);
  const carol = h.as(await h.login("carol"));
  const outsider = h.as(await h.login("dave"));

  // Create & enroll platform station.
  const made = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  assert.equal(made.status, 200);
  const managed = ((await made.json()) as any).managed;
  const enrollToken = plat.sandboxes.get(`monoid-${managed.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const enrolled = await enrollWithToken(h, enrollToken);
  assert.equal(enrolled.status, 200);

  // Outsider refused; ordinary member can wake by managed id.
  assert.equal((await outsider("POST", `/v1/workspaces/${ws}/serverless-stations/${managed.id}/wake`)).status, 404);
  plat.state.wakeBody = { status: "running", code: "ok", error: `leaked ${PLATFORM_TOKEN}` };
  const w1 = await carol("POST", `/v1/workspaces/${ws}/serverless-stations/${managed.id}/wake`);
  assert.equal(w1.status, 200);
  const w1Text = await w1.text();
  assert.ok(!w1Text.includes(PLATFORM_TOKEN), "wake response must never leak platform token");
  assert.deepEqual(JSON.parse(w1Text), { status: "running", code: "ok" });

  // Immediate 2nd wake hits 3s cooldown (202 retrying).
  const wCooldown = await bob("POST", `/v1/workspaces/${ws}/serverless-stations/${enrolled.id}/wake`);
  assert.equal(wCooldown.status, 202);
  const cooldownBody = (await wCooldown.json()) as any;
  assert.equal(cooldownBody.status, "retry");
  assert.equal(cooldownBody.code, "waking");
  assert.ok(cooldownBody.retry_after_ms > 0 && cooldownBody.retry_after_ms <= 3000);

  // Advance clock past cooldown, clear external_id, wake by 64-hex station ID -> recovers sandbox_id automatically!
  const later = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 4 }) });
  assert.equal(later.status, 200);
  await later.body?.cancel();
  const dir = await h.object("DIRECTORY", "primary");
  await dir.sqlRun("UPDATE managed_stations SET external_id = NULL WHERE id = ?", managed.id);
  plat.state.wakeBody = { status: "running", code: "recovered" };
  const wRecovered = await carol("POST", `/v1/workspaces/${ws}/serverless-stations/${enrolled.id}/wake`);
  assert.equal(wRecovered.status, 200);
  assert.equal(((await wRecovered.json()) as any).code, "recovered");
  const recoveredRow = (await dir.sqlRows("SELECT external_id FROM managed_stations WHERE id = ?", managed.id))[0] as any;
  assert.ok(recoveredRow.external_id !== null && Number(recoveredRow.external_id) > 0);

  // PATCH sleep_mode: member refused 403, manager succeeds and state frame reflects managed.sleep_mode.
  assert.equal((await carol("PATCH", `/v1/workspaces/${ws}/serverless-stations/${managed.id}`, { sleep_mode: "always_on" })).status, 403);
  assert.equal((await bob("PATCH", `/v1/workspaces/${ws}/serverless-stations/${managed.id}`, { sleep_mode: "bogus" })).status, 400);
  const patched = await bob("PATCH", `/v1/workspaces/${ws}/serverless-stations/${managed.id}`, { sleep_mode: "always_on" });
  assert.equal(patched.status, 200);
  assert.equal(((await patched.json()) as any).managed.sleep_mode, "always_on");
  const frameRaw = (await dir.stationState(enrolled.id)) as string;
  const frame = JSON.parse(frameRaw) as any;
  assert.deepEqual(frame.managed, { id: managed.id, pool: "platform", sleep_mode: "always_on" });

  // Starting and failed rows refuse wake with 409.
  await dir.sqlRun("UPDATE managed_stations SET external_id = NULL, station = NULL WHERE id = ?", managed.id);
  const startingWake = await bob("POST", `/v1/workspaces/${ws}/serverless-stations/${managed.id}/wake`);
  assert.equal(startingWake.status, 409);
  assert.equal(((await startingWake.json()) as any).error, "station_starting");

  await dir.sqlRun("UPDATE managed_stations SET failed = 1 WHERE id = ?", managed.id);
  const failedWake = await bob("POST", `/v1/workspaces/${ws}/serverless-stations/${managed.id}/wake`);
  assert.equal(failedWake.status, 409);
  assert.equal(((await failedWake.json()) as any).error, "station_failed");

  // Workspace deletion and sole-member account deletion remain blocked by platform stations.
  const delWs = await bob("DELETE", `/v1/workspaces/${ws}`);
  assert.equal(delWs.status, 409);
  assert.equal(((await delWs.json()) as any).error, "l4es_in_use");

  // disconnectL4es is NOT blocked by platform stations (seed a real binding to exercise the guard).
  await dir.sqlRun(
    "INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ws,
    "https://byo-l4es.example.test",
    7,
    "Byo Org",
    "sbx_byo_",
    "sealed1:dummy",
    h.now(),
    bobTokens.subject,
  );
  assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/l4es`)).status, 200);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM workspace_l4es WHERE workspace = ?", ws))[0] as any).n, 0);

  // Restore enrolled station link before normal delete so we verify both managed_stations and station_members are removed.
  await dir.sqlRun("UPDATE managed_stations SET station = ?, failed = NULL WHERE id = ?", enrolled.id, managed.id);
  const delRes = await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${managed.id}`);
  assert.equal(delRes.status, 200);
  assert.ok(plat.calls.some((c) => c.method === "DELETE" && c.path.includes(`/sandboxes/monoid-${managed.id}`)));
  assert.ok(plat.calls.some((c) => c.method === "DELETE" && c.path.includes(`/volumes/monoid-${managed.id}`)));
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", managed.id))[0] as any).n, 0);
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND station = ?", ws, enrolled.id))[0] as any).n, 0);
});

test("R1 regressions: force=1 forbidden, mid-create cancel compensation, error zero-leak, starting wake guard, live sleep_mode WS, sole-member delete, sibling refresh, concurrency, lock cap, and Hub isolation", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const admin = h.as(await h.login("alice"), "admin");
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const dir = await h.object("DIRECTORY", "primary");

  // 1. adminSetLimits rejects non-null cloud_station_size when effective cloud_stations is null or 0.
  const wsEnt = ((await (await admin("POST", "/v1/admin/workspaces", { name: "EntCloud", owners: ["bob@example.test"], members: 5, stations: 2 })).json()) as { id: string }).id;
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsEnt}/limits`, { cloud_station_size: "large" })).status, 400);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsEnt}/limits`, { cloud_stations: 0, cloud_station_size: "standard" })).status, 400);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsEnt}/limits`, { cloud_stations: 1, cloud_station_size: "large" })).status, 200);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsEnt}/limits`, { cloud_stations: null })).status, 200);
  const entAfterNull = ((await (await admin("GET", `/v1/admin/workspaces/${wsEnt}`)).json()) as any).workspace;
  assert.equal("cloud_stations" in entAfterNull, false);
  assert.equal("cloud_station_size" in entAfterNull, false);

  // 2. Upstream errors never leak details or token on platform pool (image add + sandbox create).
  const ws1 = ((await (await bob("POST", "/v1/workspaces", { name: "W1" })).json()) as { id: string }).id;
  const ws2 = ((await (await bob("POST", "/v1/workspaces", { name: "W2" })).json()) as { id: string }).id;
  plat.state.imageAddReply = { status: 400, body: { error: `image boom ${PLATFORM_TOKEN}` } };
  const imgFail = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform" });
  assert.equal(imgFail.status, 502);
  assert.deepEqual(await imgFail.json(), { error: "l4es_refused" });
  plat.state.imageAddReply = null;
  plat.state.sandboxCreateReply = { status: 400, body: { error: `sandbox boom ${PLATFORM_TOKEN}` } };
  const sbxFail = await bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform" });
  assert.equal(sbxFail.status, 502);
  assert.deepEqual(await sbxFail.json(), { error: "l4es_refused" });
  plat.state.sandboxCreateReply = null;

  // 3. Concurrent cross-workspace creation under Pro (cap = 1): exactly 1 succeeds, 1 gets 429.
  const [rA, rB] = await Promise.all([
    bob("POST", `/v1/workspaces/${ws1}/serverless-stations`, { pool: "platform" }),
    bob("POST", `/v1/workspaces/${ws2}/serverless-stations`, { pool: "platform" }),
  ]);
  const statuses = [rA.status, rB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 429]);
  const winnerWs = rA.status === 200 ? ws1 : ws2;
  const siblingWs = rA.status === 200 ? ws2 : ws1;
  const winnerManaged = ((await (rA.status === 200 ? rA : rB).json()) as any).managed;
  assert.equal(((await (rA.status === 200 ? rB : rA).json()) as any).error, "too_many_cloud_stations");

  // 4. Sibling workspace told.rev increments immediately on create, explicit override, reset, failed create, and delete.
  const toldRev = async (wsId: string) => Number(((await dir.sqlRows("SELECT rev FROM told WHERE workspace = ?", wsId))[0] as any)?.rev ?? 0);
  const revAfterCreate = await toldRev(siblingWs);
  const siblingView = (await (await bob("GET", `/v1/workspaces/${siblingWs}`)).json()) as any;
  assert.equal(siblingView.cloud_station.used, 1);
  assert.ok(revAfterCreate > 0);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${winnerWs}/limits`, { cloud_stations: 2, cloud_station_size: "standard" })).status, 200);
  const revAfterOverride = await toldRev(siblingWs);
  assert.ok(revAfterOverride > revAfterCreate, "explicit override must bump sibling told.rev");
  const siblingAfterOverride = (await (await bob("GET", `/v1/workspaces/${siblingWs}`)).json()) as any;
  assert.equal(siblingAfterOverride.cloud_station.used, 0);
  assert.equal((await admin("POST", `/v1/admin/workspaces/${winnerWs}/limits`, { reset: true })).status, 200);
  const revAfterReset = await toldRev(siblingWs);
  assert.ok(revAfterReset > revAfterOverride, "reset must bump sibling told.rev");
  const siblingAfterReset = (await (await bob("GET", `/v1/workspaces/${siblingWs}`)).json()) as any;
  assert.equal(siblingAfterReset.cloud_station.used, 1);

  // 5. wakeManagedTarget returns 409 station_starting even when external_id is already saved if station is NULL.
  const startingRow = (await dir.sqlRows("SELECT external_id, station FROM managed_stations WHERE id = ?", winnerManaged.id))[0] as any;
  assert.ok(startingRow.external_id !== null && startingRow.station === null);
  const wakeWhileStarting = await bob("POST", `/v1/workspaces/${winnerWs}/serverless-stations/${winnerManaged.id}/wake`);
  assert.equal(wakeWhileStarting.status, 409);
  assert.equal(((await wakeWhileStarting.json()) as any).error, "station_starting");

  // 6. ?force=1 is forbidden on platform stations and keeps the record intact.
  const forceDel = await bob("DELETE", `/v1/workspaces/${winnerWs}/serverless-stations/${winnerManaged.id}?force=1`);
  assert.equal(forceDel.status, 409);
  assert.equal(((await forceDel.json()) as any).error, "platform_force_delete_forbidden");
  assert.equal(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE id = ?", winnerManaged.id))[0] as any).n, 1);

  // 7. Real sole-member account deletion (DELETE /v1/me) is blocked by platform station.
  const soloTokens = await h.login("dave");
  const solo = h.as(soloTokens);
  await seedPaidSub(h, soloTokens.subject, "pro");
  const soloWs = ((await (await solo("POST", "/v1/workspaces", { name: "SoloDel" })).json()) as { id: string }).id;
  const soloMade = await solo("POST", `/v1/workspaces/${soloWs}/serverless-stations`, { pool: "platform" });
  assert.equal(soloMade.status, 200);
  const soloManaged = ((await soloMade.json()) as any).managed;
  const delMe = await solo("DELETE", "/v1/me");
  assert.equal(delMe.status, 409);
  assert.equal(((await delMe.json()) as any).error, "l4es_in_use");

  // 8. Enroll winner station, connect live WS, toggle sleep_mode auto -> always_on -> auto, and verify Hub-free state frames across personal / enterprise / mixed-pool.
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
  const winnerToken = plat.sandboxes.get(`monoid-${winnerManaged.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const winnerStation = await enrollWithToken(h, winnerToken);
  assert.equal(winnerStation.status, 200);
  const presence = await connectStation(h, winnerStation);
  const initialFrames = await presence.take();
  const initState = initialFrames.find((f) => f.type === "state");
  assert.ok(initState);
  assert.equal("hub" in initState, false, "personal platform station must not receive hub");
  assert.deepEqual(initState.managed, { id: winnerManaged.id, pool: "platform", sleep_mode: "auto" });

  assert.equal((await bob("PATCH", `/v1/workspaces/${winnerWs}/serverless-stations/${winnerManaged.id}`, { sleep_mode: "always_on" })).status, 200);
  const onFrames = await presence.take();
  assert.equal(onFrames.filter((f) => f.type === "state").at(-1)?.managed?.sleep_mode, "always_on");
  assert.equal((await bob("PATCH", `/v1/workspaces/${winnerWs}/serverless-stations/${winnerManaged.id}`, { sleep_mode: "auto" })).status, 200);
  const autoFrames = await presence.take();
  assert.equal(autoFrames.filter((f) => f.type === "state").at(-1)?.managed?.sleep_mode, "auto");
  presence.ws.close();

  // Mixed-pool workspace: add a workspace-pool managed station (enables Hub under mode=all) + a BYO station (gets hub) alongside the platform station (no hub).
  await dir.sqlRun(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, pool, created_by, created_at) VALUES (?, ?, 'l4es', 'ByoPool', 'standard', 'workspace', ?, ?)",
    "byopool001",
    winnerWs,
    bobTokens.subject,
    h.now(),
  );
  const byoIssued = await bob("POST", `/v1/workspaces/${winnerWs}/enrollments`, { name: "BYO1" });
  const byoToken = ((await byoIssued.json()) as { token: string }).token;
  const byoStation = await enrollWithToken(h, byoToken);
  assert.equal(byoStation.status, 200);
  const byoFrame = JSON.parse((await dir.stationState(byoStation.id)) as string);
  assert.ok(byoFrame.hub, "BYO station in mixed workspace still receives hub");
  const platFrameMixed = JSON.parse((await dir.stationState(winnerStation.id)) as string);
  assert.equal("hub" in platFrameMixed, false, "platform station in mixed workspace still gets no hub");
  // Clean up seeded workspace-pool row so later checks see only real stations.
  await dir.sqlRun("DELETE FROM managed_stations WHERE id = ?", "byopool001");

  // Enterprise workspace with hub_enabled=1 and mode=all: platform station still gets no hub!
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsEnt}/limits`, { cloud_stations: 1, cloud_station_size: "standard" })).status, 200);
  await dir.sqlRun("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", wsEnt);
  const entMade = await bob("POST", `/v1/workspaces/${wsEnt}/serverless-stations`, { pool: "platform" });
  assert.equal(entMade.status, 200);
  const entManaged = ((await entMade.json()) as any).managed;
  const entToken = plat.sandboxes.get(`monoid-${entManaged.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const entStation = await enrollWithToken(h, entToken);
  assert.equal(entStation.status, 200);
  const entFrame = JSON.parse((await dir.stationState(entStation.id)) as string);
  assert.equal("hub" in entFrame, false, "enterprise platform station must not receive hub");

  // 9. Workspace lock cap allows 10 BYO + 1 platform station (11 total) on Pro, refuses 11th BYO.
  const lockOwner = signer(bobTokens.subject);
  const byoIds = [byoStation.id, ...Array.from({ length: 10 }, (_, i) => (i + 1).toString(16).padStart(64, "f"))];
  const g = await lockOwner.genesis(winnerWs, {
    stations: [...byoIds.slice(0, 10), winnerStation.id].map((key, idx) => ({ key, name: `st${idx}` })),
  });
  assert.equal((await bob("POST", `/v1/workspaces/${winnerWs}/lock`, { entries: [g], cas: true })).status, 200);
  const overflow = await lockOwner.entry(winnerWs, g, "station", { key: byoIds[10]!, name: "byo11" });
  const overflowRes = await bob("POST", `/v1/workspaces/${winnerWs}/lock`, { entries: [overflow], cas: true });
  assert.equal(overflowRes.status, 429);
  assert.equal(((await overflowRes.json()) as any).error, "too_many_stations");

  // 10. Mid-create cancellation triggers compensation delete of sandbox + volume.
  assert.equal((await bob("DELETE", `/v1/workspaces/${winnerWs}/serverless-stations/${winnerManaged.id}`)).status, 200);
  assert.equal((await solo("DELETE", `/v1/workspaces/${soloWs}/serverless-stations/${soloManaged.id}`)).status, 200);
  let cancelledId: string | null = null;
  plat.state.beforeCreate = async (sbxName: string) => {
    cancelledId = sbxName.replace(/^monoid-/, "");
    const delDuring = await bob("DELETE", `/v1/workspaces/${winnerWs}/serverless-stations/${cancelledId}`);
    assert.equal(delDuring.status, 200);
  };
  const cancelledCreate = await bob("POST", `/v1/workspaces/${winnerWs}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  assert.equal(cancelledCreate.status, 404);
  assert.equal(((await cancelledCreate.json()) as any).error, "managed_not_found");
  assert.ok(cancelledId !== null);
  assert.equal(plat.sandboxes.has(`monoid-${cancelledId}`), false, "mid-create cancel must compensate-delete sandbox");
  assert.ok(plat.calls.filter((c) => c.method === "DELETE" && c.path.includes(`/volumes/monoid-${cancelledId}`)).length >= 2);
});

test("R2 regressions: operator delete blocked, durable cleanup queue retries (vol 503, sbx 503, lost 502), mode switch cap bypass, cross-ws home ordering, hub wake refused, and sibling told.rev on fail/delete", async (t) => {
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
  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const dir = await h.object("DIRECTORY", "primary");
  const cleanupCount = async () => Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup"))[0] as any).n);
  const toldRev = async (wsId: string) => Number(((await dir.sqlRows("SELECT rev FROM told WHERE workspace = ?", wsId))[0] as any)?.rev ?? 0);

  const wsA = ((await (await bob("POST", "/v1/workspaces", { name: "R2A" })).json()) as { id: string }).id;
  const wsB = ((await (await bob("POST", "/v1/workspaces", { name: "R2B" })).json()) as { id: string }).id;
  await bob("GET", `/v1/workspaces/${wsB}`);
  const revBase = await toldRev(wsB);

  // Failed create (400) bumps sibling told.rev when slot is allocated and released.
  plat.state.sandboxCreateReply = { status: 400, body: { error: "bad" } };
  assert.equal((await bob("POST", `/v1/workspaces/${wsA}/serverless-stations`, { pool: "platform" })).status, 502);
  plat.state.sandboxCreateReply = null;
  const revAfterFail = await toldRev(wsB);
  assert.ok(revAfterFail > revBase, "failed create must notify sibling workspace");

  // Create & enroll a platform station in wsA.
  const made = await bob("POST", `/v1/workspaces/${wsA}/serverless-stations`, { pool: "platform" });
  assert.equal(made.status, 200);
  const managed = ((await made.json()) as any).managed;
  const revAfterCreate = await toldRev(wsB);
  assert.ok(revAfterCreate > revAfterFail, "create must bump sibling told.rev");

  // P1.1: Operator workspace delete (force=true internally) is blocked while a platform station exists.
  const adminDel = await admin("POST", `/v1/admin/workspaces/${wsA}/delete`);
  assert.equal(adminDel.status, 409);
  assert.equal(((await adminDel.json()) as any).error, "l4es_in_use");

  // Workspace-pool-only workspace can still be operator-deleted.
  const wsPoolOnly = ((await (await bob("POST", "/v1/workspaces", { name: "WsPoolOnly" })).json()) as { id: string }).id;
  await dir.sqlRun(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, pool, created_by, created_at) VALUES (?, ?, 'l4es', 'Legacy', 'standard', 'workspace', ?, ?)",
    "legacypool1",
    wsPoolOnly,
    bobTokens.subject,
    h.now(),
  );
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsPoolOnly}/delete`)).status, 200);

  // Enroll platform station in wsA.
  const enrollToken = plat.sandboxes.get(`monoid-${managed.id}`)!.payload.secrets.STILLFAIL_ENROLL_TOKEN as string;
  const platStation = await enrollWithToken(h, enrollToken);
  assert.equal(platStation.status, 200);

  // P1.5: /v1/hub/wake rejects platform stations both without Hub enabled (403) and with Hub enabled (404 station_not_managed).
  assert.equal((await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" })).status, 200);
  const callHubWake = async () => {
    const wakeBody = JSON.stringify({ workspace: wsA, station: platStation.id, target: "1:1", attempt: 1, maxAttempts: 3 });
    const wakeJwt = signHubServiceJwt(hubKey, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: wakeBody, now: h.now() });
    return h.fetch("/v1/hub/wake", {
      method: "POST",
      headers: { authorization: `Bearer ${wakeJwt}`, "content-type": "application/json" },
      body: wakeBody,
    });
  };
  const hubWakeDisabled = await callHubWake();
  assert.equal(hubWakeDisabled.status, 403);
  assert.equal(((await hubWakeDisabled.json()) as any).code, "station_not_member");
  await dir.sqlRun("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", wsA);
  const hubWakeRes = await callHubWake();
  assert.equal(hubWakeRes.status, 404);
  assert.equal(((await hubWakeRes.json()) as any).code, "station_not_managed");
  await dir.sqlRun("UPDATE workspaces SET hub_enabled = NULL WHERE id = ?", wsA);

  // P1.3: With 10 BYO + 1 platform station on Pro, platform full -> tasks -> full succeeds (200),
  // while an extra BYO rig attempting tasks -> full returns 429 too_many_stations.
  await dir.fillStations(wsA, PLANS.pro.stations);
  assert.equal((await bob("PATCH", `/v1/workspaces/${wsA}/stations/${platStation.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await bob("PATCH", `/v1/workspaces/${wsA}/stations/${platStation.id}`, { mode: "full" })).status, 200);
  await dir.fillRigs(wsA, 1, bobTokens.subject);
  const wsAView = (await (await bob("GET", `/v1/workspaces/${wsA}`)).json()) as any;
  const byoRig = wsAView.rigs?.[0];
  assert.ok(byoRig);
  const byoBack = await bob("PATCH", `/v1/workspaces/${wsA}/stations/${byoRig.id}`, { mode: "full" });
  assert.equal(byoBack.status, 429);
  assert.equal(((await byoBack.json()) as any).error, "too_many_stations");

  // P1.4: Platform station joins wsB (via station_members), then wsA switches to tasks so wsB becomes home (found[0]);
  // Hub is enabled on wsB under mode=all, yet PATCH wsA sleep_mode still shows managed.sleep_mode="always_on" and NO hub.
  await dir.sqlRun("UPDATE workspaces SET hub_enabled = 1 WHERE id = ?", wsB);
  await dir.sqlRun(
    "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES (?, ?, 'JoinedB', ?, ?)",
    wsB,
    platStation.id,
    h.now() + 10,
    bobTokens.subject,
  );
  assert.equal((await bob("PATCH", `/v1/workspaces/${wsA}/stations/${platStation.id}`, { mode: "tasks" })).status, 200);
  assert.equal((await bob("PATCH", `/v1/workspaces/${wsA}/serverless-stations/${managed.id}`, { sleep_mode: "always_on" })).status, 200);
  const crossWsFrame = JSON.parse((await dir.stationState(platStation.id)) as string) as any;
  assert.equal(crossWsFrame.workspace, wsB, "wsB must be home after wsA switched to tasks");
  assert.equal("hub" in crossWsFrame, false, "platform station in non-home workspace must still exclude hub");
  assert.deepEqual(crossWsFrame.managed, { id: managed.id, pool: "platform", sleep_mode: "always_on" });

  // Delete enrolled platform station; confirm sibling told.rev increments and operator delete succeeds once gone.
  const revBeforeDel = await toldRev(wsB);
  assert.equal((await bob("DELETE", `/v1/workspaces/${wsA}/serverless-stations/${managed.id}`)).status, 200);
  assert.ok((await toldRev(wsB)) > revBeforeDel, "delete must bump sibling told.rev");
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);

  // P1.2: 4 mid-create cancellation scenarios (immediate OK, volume 503 -> cron, sandbox 503 -> cron, lost 502 receipt -> cron).
  const cancelMidCreate = async (opts: { deleteVolumeStatus?: number; deleteSandboxStatus?: number; createAfterPersist?: { status: number; body: Record<string, unknown> } }) => {
    plat.state.deleteVolumeStatus = null;
    plat.state.deleteSandboxStatus = null;
    plat.state.sandboxCreateAfterPersist = opts.createAfterPersist ?? null;
    let cancelledId = "";
    let deleteStatus = 0;
    plat.state.beforeCreate = async (sbxName: string) => {
      cancelledId = sbxName.replace(/^monoid-/, "");
      deleteStatus = (await bob("DELETE", `/v1/workspaces/${wsA}/serverless-stations/${cancelledId}`)).status;
      plat.state.deleteVolumeStatus = opts.deleteVolumeStatus ?? null;
      plat.state.deleteSandboxStatus = opts.deleteSandboxStatus ?? null;
    };
    const res = await bob("POST", `/v1/workspaces/${wsA}/serverless-stations`, { pool: "platform" });
    plat.state.beforeCreate = null;
    plat.state.deleteVolumeStatus = null;
    plat.state.deleteSandboxStatus = null;
    plat.state.sandboxCreateAfterPersist = null;
    assert.equal(deleteStatus, 200);
    return { res, cancelledId };
  };

  // (a) Immediate compensation succeeds and clears queue right away.
  const imm = await cancelMidCreate({});
  assert.equal(imm.res.status, 404);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);

  // (b) Volume DELETE returns 503 -> stays queued, then cron retry finishes cleanup.
  const vol503 = await cancelMidCreate({ deleteVolumeStatus: 503 });
  assert.equal(vol503.res.status, 404);
  assert.equal(await cleanupCount(), 1);
  assert.equal(plat.volumes.size, 1);
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);

  // (c) Sandbox DELETE returns 503 -> stays queued, then cron retry finishes cleanup.
  const sbx503 = await cancelMidCreate({ deleteSandboxStatus: 503 });
  assert.equal(sbx503.res.status, 404);
  assert.equal(await cleanupCount(), 1);
  assert.equal(plat.sandboxes.size, 1);
  assert.equal(plat.volumes.size, 1);
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);

  // (d) Lost receipt (POST returns 502 after creating sandbox & volume) -> keeps 90s grace window, then cron clears after grace expires.
  const lost502 = await cancelMidCreate({ createAfterPersist: { status: 502, body: { error: "bad_gateway" } } });
  assert.equal(lost502.res.status, 502);
  assert.equal(await cleanupCount(), 1);
  assert.equal(plat.sandboxes.size, 1);
  assert.equal(plat.volumes.size, 1);
  const advanceLost = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 91 }) });
  assert.equal(advanceLost.status, 200);
  await advanceLost.body?.cancel();
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);

  // Now wsA has no platform stations, so operator delete succeeds.
  assert.equal((await admin("POST", `/v1/admin/workspaces/${wsA}/delete`)).status, 200);
});

test("R3 regressions: DELETE in-flight race (201/502), premature cron grace window, 400 immediate dequeue, and 17-item rotation backoff", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const dir = await h.object("DIRECTORY", "primary");
  const ws = ((await (await bob("POST", "/v1/workspaces", { name: "R3Ws" })).json()) as { id: string }).id;
  const cleanupCount = async () => Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup"))[0] as any).n);
  const managedCount = async () => Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE workspace = ?", ws))[0] as any).n);
  const advanceClock = async (seconds: number) => {
    const r = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
    assert.equal(r.status, 200);
    await r.body?.cancel();
  };

  // 1. DELETE sees 404, pauses on GET /volumes while create lands (both 201 and 502).
  for (const mode of ["201", "502"] as const) {
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    let createDone!: () => void;
    const createFinished = new Promise<void>((resolve) => { createDone = resolve; });
    let delPromise: ReturnType<typeof bob> | null = null;
    let pausedOnce = false;
    plat.state.sandboxCreateAfterPersist = mode === "502" ? { status: 502, body: { error: "bad_gateway" } } : null;
    plat.state.onVolumesGet = async () => {
      if (pausedOnce) return;
      pausedOnce = true;
      releaseCreate();
      await createFinished;
    };
    plat.state.beforeCreate = async (sbxName: string) => {
      const id = sbxName.replace(/^monoid-/, "");
      delPromise = bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${id}`);
      await createGate;
    };
    const createRes = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
    plat.state.beforeCreate = null;
    createDone();
    assert.ok(delPromise !== null);
    assert.equal((await (delPromise as ReturnType<typeof bob>)).status, 200);
    plat.state.onVolumesGet = null;
    plat.state.sandboxCreateAfterPersist = null;
    assert.equal(createRes.status, mode === "201" ? 404 : 502);
    if (mode === "502") {
      assert.equal(await cleanupCount(), 1, "502 after managedDeleting mark must keep 90s grace period");
      await advanceClock(91);
      await cronMinute(h);
    }
    assert.equal(plat.sandboxes.size, 0, `race ${mode}: sandboxes must be 0`);
    assert.equal(plat.volumes.size, 0, `race ${mode}: volumes must be 0`);
    assert.equal(await managedCount(), 0, `race ${mode}: managed_stations must be 0`);
    assert.equal(await cleanupCount(), 0, `race ${mode}: platform_l4es_cleanup must be 0`);
  }

  // 2. Cancel followed by premature cron BEFORE upstream create lands keeps queue intact until create finishes (502 and 201+vol503).
  for (const mode of ["502", "201-vol503"] as const) {
    plat.state.deleteVolumeStatus = null;
    plat.state.sandboxCreateAfterPersist = mode === "502" ? { status: 502, body: { error: "bad_gateway" } } : null;
    plat.state.beforeCreate = async (sbxName: string) => {
      const id = sbxName.replace(/^monoid-/, "");
      assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${id}`)).status, 200);
      assert.equal(await cleanupCount(), 1);
      // Premature cron while upstream still hasn't created anything (404) must NOT drop the cleanup entry.
      await cronMinute(h);
      assert.equal(await cleanupCount(), 1, `grace window ${mode}: premature cron must not clear cleanup queue`);
      if (mode === "201-vol503") plat.state.deleteVolumeStatus = 503;
    };
    const res = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
    plat.state.beforeCreate = null;
    plat.state.deleteVolumeStatus = null;
    plat.state.sandboxCreateAfterPersist = null;
    assert.equal(res.status, mode === "502" ? 502 : 404);
    assert.equal(await cleanupCount(), 1);
    if (mode === "502") await advanceClock(91);
    await cronMinute(h);
    assert.equal(plat.sandboxes.size, 0, `grace ${mode}: sandboxes must be 0`);
    assert.equal(plat.volumes.size, 0, `grace ${mode}: volumes must be 0`);
    assert.equal(await managedCount(), 0, `grace ${mode}: managed_stations must be 0`);
    assert.equal(await cleanupCount(), 0, `grace ${mode}: platform_l4es_cleanup must be 0`);
  }

  // 3. Cancel followed by explicit 400 refusal clears platform_l4es_cleanup immediately without waiting for cron.
  plat.state.sandboxCreateReply = { status: 400, body: { error: "rejected" } };
  plat.state.beforeCreate = async (sbxName: string) => {
    const id = sbxName.replace(/^monoid-/, "");
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${id}`)).status, 200);
    assert.equal(await cleanupCount(), 1);
  };
  const refusedRes = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.sandboxCreateReply = null;
  assert.equal(refusedRes.status, 502);
  assert.equal(await cleanupCount(), 0, "4xx explicit refusal must immediately clear platform_l4es_cleanup");
  assert.equal(await managedCount(), 0);

  // 4. Queue rotation backoff: 16 failing items do not starve the 17th item.
  const now = h.now();
  for (let i = 1; i <= 17; i++) {
    const id = `rot${String(i).padStart(2, "0")}`;
    const name = `monoid-${id}`;
    plat.sandboxes.set(name, { id: 500 + i, name, workspace: ws, payload: {} });
    plat.volumes.add(name);
    if (i <= 16) plat.state.failingDeleteSandboxes.add(name);
    await dir.sqlRun("INSERT INTO platform_l4es_cleanup (id, at) VALUES (?, ?)", id, now - (18 - i));
  }
  await cronMinute(h);
  assert.equal(await cleanupCount(), 17, "first cron backs off 16 failing entries");
  assert.equal(plat.sandboxes.has("monoid-rot17"), true);
  await cronMinute(h);
  assert.equal(await cleanupCount(), 16, "second cron rotates past backed-off entries and clears #17");
  assert.equal(plat.sandboxes.has("monoid-rot17"), false);
  assert.equal(plat.volumes.has("monoid-rot17"), false);
});

test("R4 regressions: enrollment revoked on deleting, uncertain 502 keeps 90s grace across late upstream land, and double-crash residue cleanup frees quota", async (t) => {
  const plat = fakePlatformL4es();
  const h = await harness({ l4es: { origin: PLATFORM_URL, respond: plat.respond }, l4esPlatform: PLATFORM_JSON });
  t.after(() => h.close());
  await putImageManifest(h);

  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const dir = await h.object("DIRECTORY", "primary");
  const ws = ((await (await bob("POST", "/v1/workspaces", { name: "R4Ws" })).json()) as { id: string }).id;
  const cleanupCount = async () => Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM platform_l4es_cleanup"))[0] as any).n);
  const managedCount = async () => Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM managed_stations WHERE workspace = ?", ws))[0] as any).n);
  const advanceClock = async (seconds: number) => {
    const r = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
    assert.equal(r.status, 200);
    await r.body?.cancel();
  };

  // 1. After managedDeleting marks an in-flight platform station cancelling, enrolling with its original token fails with zero orphan station_members.
  let enrollAttemptStatus = 0;
  let capturedEnrollToken = "";
  let releaseCreate1!: () => void;
  const createGate1 = new Promise<void>((resolve) => { releaseCreate1 = resolve; });
  let delDone1!: () => void;
  const deletingFinished1 = new Promise<void>((resolve) => { delDone1 = resolve; });
  let delPromise1: ReturnType<typeof bob> | null = null;
  let pausedOnce1 = false;
  plat.state.onVolumesGet = async () => {
    if (pausedOnce1) return;
    pausedOnce1 = true;
    const enrolledAfterMark = await enrollWithToken(h, capturedEnrollToken);
    enrollAttemptStatus = enrolledAfterMark.status;
    releaseCreate1();
    await deletingFinished1;
  };
  plat.state.beforeCreate = async (sbxName: string) => {
    const id = sbxName.replace(/^monoid-/, "");
    // Capture the enrollment token from the outbound POST /sandboxes payload.
    const postCall = plat.calls.filter((c) => c.method === "POST" && c.path.includes("/sandboxes")).at(-1)!;
    capturedEnrollToken = (JSON.parse(postCall.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } }).secrets.STILLFAIL_ENROLL_TOKEN;
    delPromise1 = bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${id}`);
    await createGate1;
  };
  const createRes1 = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.onVolumesGet = null;
  delDone1();
  assert.ok(delPromise1 !== null);
  assert.equal((await (delPromise1 as ReturnType<typeof bob>)).status, 200);
  assert.equal(createRes1.status, 404);
  assert.ok(enrollAttemptStatus === 401 || enrollAttemptStatus === 404, `expected 401/404 after deleting revoked enrollment, got ${enrollAttemptStatus}`);
  assert.equal(Number(((await dir.sqlRows("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ?", ws))[0] as any).n), 0);
  assert.equal(await managedCount(), 0);
  assert.equal(await cleanupCount(), 0);

  // 2. Cancel -> 10s later POST times out (502, upstream not persisted yet) -> 11s cron sees double 404 (must NOT dequeue) -> 12s upstream lands -> past 90s grace cron clears everything.
  let lateLanding: { name: string } | null = null;
  plat.state.sandboxCreateReply = { status: 502, body: { error: "upstream_timeout" } };
  plat.state.beforeCreate = async (sbxName: string) => {
    const id = sbxName.replace(/^monoid-/, "");
    lateLanding = { name: sbxName };
    assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${id}`)).status, 200);
    await advanceClock(10);
  };
  const timeoutRes = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.sandboxCreateReply = null;
  assert.equal(timeoutRes.status, 502);
  assert.ok(lateLanding !== null);
  const landedName = (lateLanding as { name: string }).name;
  // At +11s, cron sees double 404 and MUST keep the entry queued under the 90s grace period.
  await advanceClock(1);
  await cronMinute(h);
  assert.equal(await cleanupCount(), 1, "cron at 11s must not clear cleanup entry under 90s grace");
  // At +12s, upstream finally creates the sandbox and volume.
  await advanceClock(1);
  plat.sandboxes.set(landedName, { id: 999, name: landedName, workspace: ws, payload: {} });
  plat.volumes.add(landedName);
  // Advance past the remaining 90s grace period and run cron -> sandbox, volume, and queue all cleared.
  await advanceClock(90);
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);
  assert.equal(await managedCount(), 0);

  // 3. Double-worker crash residue: unenrolled managed_stations row + due cleanup entry -> cron deletes remote + local row + queue and frees Pro quota.
  const crashId = "crash00001";
  const crashName = `monoid-${crashId}`;
  const crashNow = h.now();
  await dir.sqlRun(
    "INSERT INTO managed_stations (id, workspace, provider, name, size, pool, created_by, created_at) VALUES (?, ?, 'l4es', 'Crashed', 'standard', 'platform', ?, ?)",
    crashId,
    ws,
    bobTokens.subject,
    crashNow - 120,
  );
  await dir.sqlRun("INSERT INTO platform_l4es_cleanup (id, at) VALUES (?, ?)", crashId, crashNow - 1);
  plat.sandboxes.set(crashName, { id: 1001, name: crashName, workspace: ws, payload: {} });
  plat.volumes.add(crashName);
  // Before cron, Pro quota (1) is occupied by the crashed residue.
  assert.equal((await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" })).status, 429);
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);
  assert.equal(await managedCount(), 0);
  // After cron, Pro quota is restored and a fresh platform station can be created.
  const recreated = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  assert.equal(recreated.status, 200);
  const recreatedId = ((await recreated.json()) as any).managed.id as string;
  assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${recreatedId}`)).status, 200);

  // 4. Reverse order: POST times out (502, failed=1 & failed_code=NULL) -> DELETE succeeds (double 404, queues cleanup) -> upstream lands late -> past 90s grace cron clears everything.
  let reverseName: string | null = null;
  plat.state.sandboxCreateReply = { status: 502, body: { error: "upstream_timeout" } };
  plat.state.beforeCreate = async (sbxName: string) => {
    reverseName = sbxName;
  };
  const revTimeoutRes = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  plat.state.beforeCreate = null;
  plat.state.sandboxCreateReply = null;
  assert.equal(revTimeoutRes.status, 502);
  assert.ok(reverseName !== null);
  const revId = (reverseName as string).replace(/^monoid-/, "");
  const failedRow = (await dir.sqlRows("SELECT failed, failed_code, external_id, station FROM managed_stations WHERE id = ?", revId))[0] as any;
  assert.equal(failedRow.failed, 1);
  assert.equal(failedRow.failed_code, null);
  assert.equal(failedRow.external_id, null);
  assert.equal(failedRow.station, null);
  // 11s: DELETE sees double 404, removes local row, and MUST enqueue platform_l4es_cleanup.
  await advanceClock(1);
  assert.equal((await bob("DELETE", `/v1/workspaces/${ws}/serverless-stations/${revId}`)).status, 200);
  assert.equal(await managedCount(), 0);
  assert.equal(await cleanupCount(), 1, "deleting uncertain 502 failed platform station must enqueue cleanup");
  // 12s: upstream finally lands sandbox and volume.
  await advanceClock(1);
  plat.sandboxes.set(reverseName as string, { id: 1002, name: reverseName as string, workspace: ws, payload: {} });
  plat.volumes.add(reverseName as string);
  // Advance past the 90s grace period and run cron -> sandbox, volume, and cleanup queue all cleared.
  await advanceClock(90);
  await cronMinute(h);
  assert.equal(plat.sandboxes.size, 0);
  assert.equal(plat.volumes.size, 0);
  assert.equal(await cleanupCount(), 0);
  assert.equal(await managedCount(), 0);
});

test("When L4ES_PLATFORM_JSON is unset, platform pool fails 503 and cloud_station is omitted", async (t) => {
  const h = await harness({});
  t.after(() => h.close());
  await putImageManifest(h);

  const bobTokens = await h.login("bob");
  const bob = h.as(bobTokens);
  await seedPaidSub(h, bobTokens.subject, "pro");
  const ws = ((await (await bob("POST", "/v1/workspaces", { name: "DarkWs" })).json()) as { id: string }).id;
  const view = (await (await bob("GET", `/v1/workspaces/${ws}`)).json()) as any;
  assert.equal("cloud_station" in view, false);
  const res = await bob("POST", `/v1/workspaces/${ws}/serverless-stations`, { pool: "platform" });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as any).error, "l4es_platform_not_configured");
});
