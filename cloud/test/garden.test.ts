// A workspace's Monoid Garden binding against a stand-in Garden service: device auth start/finish,
// pending/denied/expired/initiator checks, disconnect with best-effort token revocation,
// member visibility without leaking secrets, full-station vs rig/oneway state frames, and workspace deletion.
import test from "node:test";
import assert from "node:assert/strict";
import { gardenOrigin } from "../src/garden.ts";
import { harness, type OutboundRequest } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { connect, enroll, json, orgSetUp, orgWorkspace, stationKey } from "./org-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const GARDEN = "https://monoid.garden";
const TOKEN_1 = "mg_tok_example_secret_1";
const TOKEN_2 = "mg_tok_example_secret_2";

type Call = { method: string; path: string; auth?: string; body: string };

function fakeGarden() {
  const calls: Call[] = [];
  const state = {
    startStatus: 200,
    startBody: {
      device_code: "dev_code_1",
      user_code: "ABCD-1234",
      verification_uri_complete: `${GARDEN}/device?user_code=ABCD-1234`,
      expires_in: 600,
    } as Record<string, unknown>,
    tokenStatus: 200,
    tokenBody: {
      access_token: TOKEN_1,
      tenant_id: "ten_1",
      tenant_slug: "acme",
      principal_id: "prn_1",
      handle: "monoid-bot",
      token_id: "tok_id_1",
    } as Record<string, unknown>,
    revokeStatus: 204,
  };
  const respond = (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({
      status,
      body: JSON.stringify(value),
      headers: { "content-type": "application/json" },
    });
    if (request.method === "POST" && url.pathname === "/api/v1/auth/device/start") {
      if (state.startStatus >= 300 && state.startStatus < 400) {
        return { status: state.startStatus, headers: { location: "https://evil.example/redirect" } };
      }
      return json(state.startStatus, state.startBody);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/auth/device/token") {
      return json(state.tokenStatus, state.tokenBody);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/v1/tokens/")) {
      return { status: state.revokeStatus };
    }
    return json(404, { error: "not_found" });
  };
  return { calls, state, respond };
}

async function enrollAndConnectStation(h: Harness, owner: ReturnType<Harness["as"]>, ws: string, rig = false) {
  const enrollPath = rig ? `/v1/workspaces/${ws}/rigs/enrollments` : `/v1/workspaces/${ws}/enrollments`;
  const enrolled = await owner("POST", enrollPath, { name: rig ? "Rig 1" : "Station 1" });
  assert.equal(enrolled.status, 200);
  const { token } = (await enrolled.json()) as { token: string };
  const key = await stationKey();
  const r = await enroll(h, key, token, { rig });
  assert.equal(r.status, 200);
  const readState = await connect(h, key);
  return { id: key.id, readState };
}

test("gardenOrigin strictly normalizes https and loopback http origins", () => {
  assert.equal(gardenOrigin({}), "https://monoid.garden");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test/" }), "https://garden.example.test");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "http://127.0.0.1:8787" }), "http://127.0.0.1:8787");
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "http://localhost:9000/" }), "http://localhost:9000");
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "http://garden.example.test" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test/subpath" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://user:pass@garden.example.test" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test?a=1" }));
  assert.throws(() => gardenOrigin({ GARDEN_ORIGIN: "https://garden.example.test#frag" }));
});

test("Garden connect, finish, pending/denied/expired/initiator checks, disconnect, and visibility", async (t) => {
  const garden = fakeGarden();
  const h = await harness({ garden: { respond: garden.respond } });
  t.after(() => h.close());

  const owner = h.as(await h.login("alice"));
  const admin = h.as(await h.login("carol"));
  const member = h.as(await h.login("bob"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["carol@example.test"], role: "admin" })).status, 200);
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);
  const root = `/v1/workspaces/${ws}`;

  // Regular member cannot connect, finish, or disconnect.
  assert.equal((await member("POST", `${root}/garden/connect`)).status, 403);
  assert.equal((await member("POST", `${root}/garden/finish`)).status, 403);
  assert.equal((await member("DELETE", `${root}/garden`)).status, 403);

  // Finish before connect fails 409 garden_not_started.
  const notStarted = await owner("POST", `${root}/garden/finish`);
  assert.equal(notStarted.status, 409);
  assert.equal(((await notStarted.json()) as { error: string }).error, "garden_not_started");

  // Redirect or mismatched verification_uri_complete origin is rejected with 502.
  garden.state.startStatus = 302;
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 502);
  garden.state.startStatus = 200;
  garden.state.startBody.verification_uri_complete = "https://phish.example/device?user_code=ABCD-1234";
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 502);
  garden.state.startBody.verification_uri_complete = `${GARDEN}/device?user_code=ABCD-1234`;

  // Start device auth.
  const started = await owner("POST", `${root}/garden/connect`);
  assert.equal(started.status, 200);
  const startedJson = (await started.json()) as { origin: string; user_code: string; verification_uri_complete: string; expires_at: number };
  assert.equal(startedJson.origin, GARDEN);
  assert.equal(startedJson.user_code, "ABCD-1234");
  assert.equal(startedJson.verification_uri_complete, `${GARDEN}/device?user_code=ABCD-1234`);
  assert.equal(startedJson.expires_at, h.now() + 600);
  const startCall = garden.calls.at(-1)!;
  assert.deepEqual(JSON.parse(startCall.body), { client_name: "Monoid · Example", runtime: "monoid" });

  // Another manager cannot finish someone else's grant.
  assert.equal((await admin("POST", `${root}/garden/finish`)).status, 403);

  // authorization_pending & slow_down return 202 and preserve grant.
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "authorization_pending" };
  const pend1 = await owner("POST", `${root}/garden/finish`);
  assert.equal(pend1.status, 202);
  assert.deepEqual(await pend1.json(), { status: "pending" });

  garden.state.tokenBody = { error: "slow_down" };
  const pend2 = await owner("POST", `${root}/garden/finish`);
  assert.equal(pend2.status, 202);
  assert.deepEqual(await pend2.json(), { status: "pending" });

  // Upstream 5xx returns 502 garden_unavailable without dropping the grant.
  garden.state.tokenStatus = 500;
  garden.state.tokenBody = { error: "boom" };
  const unavail = await owner("POST", `${root}/garden/finish`);
  assert.equal(unavail.status, 502);
  assert.equal(((await unavail.json()) as { error: string }).error, "garden_unavailable");

  // access_denied clears the grant and returns 409 garden_denied.
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "access_denied" };
  const denied = await owner("POST", `${root}/garden/finish`);
  assert.equal(denied.status, 409);
  assert.equal(((await denied.json()) as { error: string }).error, "garden_denied");
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 409);

  // expired_token clears the grant and returns 409 garden_expired.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenStatus = 400;
  garden.state.tokenBody = { error: "expired_token" };
  const expired = await owner("POST", `${root}/garden/finish`);
  assert.equal(expired.status, 409);
  assert.equal(((await expired.json()) as { error: string }).error, "garden_expired");

  // Full station & rig connect before approval so we verify live push.
  const full = await enrollAndConnectStation(h, owner, ws, false);
  const rig = await enrollAndConnectStation(h, owner, ws, true);
  const initialFull = await full.readState();
  const initialRig = await rig.readState();
  assert.equal(initialFull.garden, undefined);
  assert.equal(initialRig.garden, undefined);

  // Approve connect!
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenStatus = 200;
  garden.state.tokenBody = {
    access_token: TOKEN_1,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot",
    token_id: "tok_id_1",
  };
  const finished = await owner("POST", `${root}/garden/finish`);
  assert.equal(finished.status, 200);
  const summary = { origin: GARDEN, tenant_slug: "acme", handle: "monoid-bot", updated_at: h.now() };
  assert.deepEqual(await finished.json(), { garden: summary });

  // Full station receives state frame with decrypted garden token; rig never receives garden.
  const updatedFull = await full.readState();
  assert.deepEqual(updatedFull.garden, {
    origin: GARDEN,
    tenant_slug: "acme",
    handle: "monoid-bot",
    token: TOKEN_1,
  });
  assert.equal((await rig.readState()).garden, undefined);

  // Both owner and regular member see summary on /v1/me and GET /v1/workspaces/:id, with zero secrets leaked.
  for (const who of [owner, member]) {
    const meJson = (await (await who("GET", "/v1/me")).json()) as { workspaces: Array<{ id: string; garden?: Record<string, unknown> }> };
    const wsSummary = meJson.workspaces.find((w) => w.id === ws)!;
    assert.deepEqual(wsSummary.garden, summary);
    assert.ok(!JSON.stringify(meJson).includes(TOKEN_1));
    assert.ok(!JSON.stringify(meJson).includes("tok_id_1"));

    const viewJson = (await (await who("GET", root)).json()) as { garden?: Record<string, unknown> };
    assert.deepEqual(viewJson.garden, summary);
    assert.ok(!JSON.stringify(viewJson).includes(TOKEN_1));
  }

  // Re-connect a rig: still never receives garden!
  const rig2 = await enrollAndConnectStation(h, owner, ws, true);
  const rig2State = await rig2.readState();
  assert.equal(rig2State.garden, undefined);

  // Re-connect over an existing binding revokes the previous token (P1-1) while returning only `{ garden }`.
  garden.state.revokeStatus = 204;
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot-2",
    token_id: "tok_id_2",
  };
  const reconnectRes = await owner("POST", `${root}/garden/finish`);
  assert.equal(reconnectRes.status, 200);
  const reconnectJson = (await reconnectRes.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(reconnectJson), ["garden"]);
  const reconnectRevoke = garden.calls.at(-1)!;
  assert.equal(reconnectRevoke.method, "DELETE");
  assert.equal(reconnectRevoke.path, "/api/v1/tokens/tok_id_1");
  assert.equal(reconnectRevoke.auth, `Bearer ${TOKEN_1}`);

  // Disconnect with upstream revoke success (revokes TOKEN_2).
  garden.state.revokeStatus = 204;
  const disc1 = await owner("DELETE", `${root}/garden`);
  assert.equal(disc1.status, 200);
  assert.deepEqual(await disc1.json(), { garden: null, revoked: true });
  const revokeCall = garden.calls.at(-1)!;
  assert.equal(revokeCall.method, "DELETE");
  assert.equal(revokeCall.path, "/api/v1/tokens/tok_id_2");
  assert.equal(revokeCall.auth, `Bearer ${TOKEN_2}`);

  const afterDiscFull = await full.readState();
  assert.equal(afterDiscFull.garden, undefined);
  const viewAfterDisc = (await (await owner("GET", root)).json()) as { garden?: unknown };
  assert.equal(viewAfterDisc.garden, undefined);

  // Re-connect then disconnect with upstream revoke failure: still disconnects cleanly with revoked: false.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  garden.state.tokenBody = {
    access_token: TOKEN_2,
    tenant_id: "ten_1",
    tenant_slug: "acme",
    principal_id: "prn_1",
    handle: "monoid-bot-2",
    token_id: "tok_id_2",
  };
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  garden.state.revokeStatus = 500;
  const disc2 = await owner("DELETE", `${root}/garden`);
  assert.equal(disc2.status, 200);
  assert.deepEqual(await disc2.json(), { garden: null, revoked: false });

  // Workspace deletion cleans up workspace_garden and garden_grants.
  assert.equal((await owner("POST", `${root}/garden/connect`)).status, 200);
  assert.equal((await owner("POST", `${root}/garden/finish`)).status, 200);
  assert.equal((await owner("DELETE", root)).status, 200);
  const gone = await owner("GET", root);
  assert.equal(gone.status, 404);
});

test("Org oneway compute node never receives workspace garden token", async () => {
  const garden = fakeGarden();
  const h = await harness({ garden: { origin: GARDEN, respond: garden.respond } });
  try {
    const { org, sub, olga, mia } = await orgSetUp(h);
    const pool = await json(olga("POST", `/v1/orgs/${org}/pools`, { name: "Compute" }));
    const ws = await orgWorkspace(olga, org, "OrgGarden");
    await json(olga("POST", `/v1/orgs/${org}/workspaces/${ws}/access`, { principal_type: "user", principal_id: sub.mia, role: "admin" }));
    const made = await json(olga("POST", `/v1/orgs/${org}/stations/enrollments`, { name: "runner-1", mode: "compute", pool: pool.id }));
    const node = await stationKey();
    assert.equal((await enroll(h, node, made.token, { caps: "org-oneway" })).status, 200);
    await json(olga("PUT", `/v1/orgs/${org}/pools/${pool.id}/workspaces/${ws}`, {}));
    const readNode = await connect(h, node, "org-oneway");

    assert.equal((await mia("POST", `/v1/workspaces/${ws}/garden/connect`)).status, 200);
    garden.state.tokenStatus = 200;
    garden.state.tokenBody = {
      access_token: TOKEN_1,
      tenant_id: "ten_org",
      tenant_slug: "acme-org",
      principal_id: "prn_org",
      handle: "org-bot",
      token_id: "tok_org_1",
    };
    assert.equal((await mia("POST", `/v1/workspaces/${ws}/garden/finish`)).status, 200);

    const frame = await readNode();
    assert.equal(frame.garden, undefined);
    assert.ok(!JSON.stringify(frame).includes(TOKEN_1));
  } finally {
    await h.close();
  }
});

test("Safe-mode locked workspace omits garden for excluded stations and delivers once admitted, and truncates long CJK client_name to <=128 UTF-8 bytes", async () => {
  const garden = fakeGarden();
  const h = await harness({ garden: { origin: GARDEN, respond: garden.respond } });
  try {
    const ownerTok = await h.login("lockowner");
    const owner = h.as(ownerTok);
    const longCjk = "超长中文工作区名称".repeat(6); // 48 chars (<= 64 char workspace limit), 144 UTF-8 bytes (> 128 B cap)
    const wsRes = await owner("POST", "/v1/workspaces", { name: longCjk });
    assert.equal(wsRes.status, 200);
    const ws = ((await wsRes.json()) as { id: string }).id;

    // Enable workspace lock without admitting the station yet.
    const lockSigner = signer(ownerTok.subject);
    const g = await lockSigner.genesis(ws);
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/lock`, { entries: [g], cas: true })).status, 200);

    const full = await enrollAndConnectStation(h, owner, ws, false);
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/garden/connect`)).status, 200);
    const startPayload = JSON.parse(garden.calls.at(-1)!.body) as { client_name: string };
    assert.ok(startPayload.client_name.startsWith("Monoid · "));
    assert.ok(new TextEncoder().encode(startPayload.client_name).byteLength <= 128);
    assert.ok(!startPayload.client_name.includes("\uFFFD"));

    garden.state.tokenStatus = 200;
    garden.state.tokenBody = {
      access_token: TOKEN_1,
      tenant_id: "ten_lock",
      tenant_slug: "locked-ws",
      principal_id: "prn_lock",
      handle: "lock-bot",
      token_id: "tok_lock_1",
    };
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/garden/finish`)).status, 200);

    // Excluded station must NOT receive garden token.
    const excludedFrame = await full.readState();
    assert.equal(excludedFrame.membership_excluded, true);
    assert.equal(excludedFrame.garden, undefined);
    assert.ok(!JSON.stringify(excludedFrame).includes(TOKEN_1));

    // Admit station onto the workspace lock chain -> now receives garden token.
    const admit = await lockSigner.entry(ws, g, "station", { key: full.id, name: "Station 1" });
    assert.equal((await owner("POST", `/v1/workspaces/${ws}/lock`, { entries: [admit], cas: true })).status, 200);
    const admittedFrame = await full.readState();
    assert.equal(admittedFrame.membership_excluded, undefined);
    assert.deepEqual(admittedFrame.garden, {
      origin: GARDEN,
      tenant_slug: "locked-ws",
      handle: "lock-bot",
      token: TOKEN_1,
    });
  } finally {
    await h.close();
  }
});
