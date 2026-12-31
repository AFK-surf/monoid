import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeJwt } from "jose";
import type { Tokens } from "../src/auth.ts";
import type { AccountEvent } from "../src/types.ts";
import { fromB64url, toB64url } from "../src/webpush.ts";

async function vapidKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)), privateKey: jwk.d! };
}
import { harness, type OutboundRequest } from "./harness.ts";
import { enroll, json, stationKey } from "./fixture.ts";

const encoder = new TextEncoder();

async function makeBrowserSub() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    p256dh: toB64url(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer)),
    auth: toB64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function hkdf(salt: Uint8Array, ikm: BufferSource, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

async function decryptWebPush(body: Uint8Array, sub: Awaited<ReturnType<typeof makeBrowserSub>>) {
  const salt = body.slice(0, 16);
  const keyLength = body[20]!;
  const asPublic = body.slice(21, 21 + keyLength);
  const ciphertext = body.slice(21 + keyLength);
  const pubKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: pubKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, sub.privateKey, 256);
  const uaPublic = fromB64url(sub.p256dh);
  const keyInfo = new Uint8Array([...encoder.encode("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(fromB64url(sub.auth), shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] !== 2) end--;
  return JSON.parse(new TextDecoder().decode(padded.slice(0, end))) as Record<string, string>;
}

async function listenEvents(h: Cloud, token: string) {
  const res = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(res.status, 101);
  const ws = res.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const ev = JSON.parse(event.data as string) as AccountEvent;
    if (ev.type === "admin") return;
    got.push(ev);
  });
  return {
    ws,
    async take(): Promise<AccountEvent[]> {
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

type Cloud = Awaited<ReturnType<typeof harness>>;

async function signIn(h: Cloud, sub: string, email: string, name: string): Promise<Tokens> {
  const flow = await h.begin(sub);
  Object.assign(h.codes.get(flow.googleCode)!, { claims: { email, name } });
  const answer = await h.exchange(flow, (await h.complete(flow)).code);
  assert.equal(answer.status, 200);
  return (await answer.json()) as Tokens;
}

const WS_ROUTE_KINDS = [
  "l4es",
  "garden",
  "serverless-stations",
  "invitations",
  "feedback",
  "relays",
  "ways",
  "members",
  "added",
  "enrollments",
  "pairings",
  "provision-keys",
  "operator-provision",
  "platform-hub",
  "rigs",
  "credential",
  "lock",
  "devices",
  "stations",
  "replica",
] as const;

test("static guard: every /v1/workspaces/:ws subroute kind in api.ts is covered by the test enumeration", () => {
  const src = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
  const found = new Set([...src.matchAll(/(?<![.\w])kind === "([a-z0-9-]+)"/g)].map((m) => m[1]!));
  for (const k of found) {
    assert.ok((WS_ROUTE_KINDS as readonly string[]).includes(k), `uncovered /v1/workspaces/:ws kind "${k}" in api.ts`);
  }
});

test("unified /v1/workspaces/:ws/** SSO gate blocks unverified sid with 403 sso_required, spares non-members, and lets verified sid pass", async (t) => {
  const h = await harness({ ssoEnabled: true });
  t.after(() => h.close());
  const linVerified = await signIn(h, "lin", "lin@example.com", "Lin");
  const linUnverified = await signIn(h, "lin", "lin@example.com", "Lin");
  const eve = await signIn(h, "eve", "eve@example.com", "Eve");
  const ws = ((await (await h.as(linVerified)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
  const dir = await h.object("DIRECTORY", "primary");

  await dir.setSsoPolicy({
    workspaces: { [ws]: { org: "org_acme", label: "Acme SSO" } },
    verified: { [`${linVerified.subject}\0${ws}`]: [linVerified.session_id] },
  });

  const dummyUlid = "01J00000000000000000000000";
  const dummySlot = "0".repeat(43);
  const dummyKey = "ab".repeat(32);
  const cases: Array<[string, string, unknown?]> = [
    ["GET", `/v1/workspaces/${ws}`],
    ["PATCH", `/v1/workspaces/${ws}`, { name: "Renamed" }],
    ["DELETE", `/v1/workspaces/${ws}`],
    ["GET", `/v1/workspaces/${ws}/l4es`],
    ["DELETE", `/v1/workspaces/${ws}/l4es`],
    ["POST", `/v1/workspaces/${ws}/l4es/connect`, {}],
    ["POST", `/v1/workspaces/${ws}/l4es/finish`, { code: "c", state: "s" }],
    ["DELETE", `/v1/workspaces/${ws}/garden`],
    ["PUT", `/v1/workspaces/${ws}/garden/files`, { files: true }],
    ["POST", `/v1/workspaces/${ws}/garden/connect`, {}],
    ["POST", `/v1/workspaces/${ws}/garden/finish`, { state: "s" }],
    ["POST", `/v1/workspaces/${ws}/serverless-stations`, { name: "s" }],
    ["DELETE", `/v1/workspaces/${ws}/serverless-stations/${dummyUlid}`],
    ["POST", `/v1/workspaces/${ws}/invitations`, { role: "member", email: "bob@example.com" }],
    ["DELETE", `/v1/workspaces/${ws}/invitations/${dummyUlid}`],
    ["GET", `/v1/workspaces/${ws}/feedback`],
    ["POST", `/v1/workspaces/${ws}/feedback/${dummyUlid}/reply`, { text: "hi" }],
    ["PUT", `/v1/workspaces/${ws}/relays`, { relays: [] }],
    ["PUT", `/v1/workspaces/${ws}/ways`, { way: "lan", on: true }],
    ["POST", `/v1/workspaces/${ws}/members`, { role: "member", emails: ["bob@example.com"] }],
    ["DELETE", `/v1/workspaces/${ws}/added/bob@example.com`],
    ["PATCH", `/v1/workspaces/${ws}/members/${linVerified.subject}`, { role: "admin" }],
    ["DELETE", `/v1/workspaces/${ws}/members/${linVerified.subject}`],
    ["POST", `/v1/workspaces/${ws}/enrollments`, { name: "box" }],
    ["POST", `/v1/workspaces/${ws}/pairings`, {}],
    ["GET", `/v1/workspaces/${ws}/pairings/${dummySlot}/act`],
    ["POST", `/v1/workspaces/${ws}/pairings/${dummySlot}/act`, { conn: "c", data: "d" }],
    ["DELETE", `/v1/workspaces/${ws}/pairings/${dummySlot}/act`],
    ["GET", `/v1/workspaces/${ws}/pairings/${dummySlot}/act/install`],
    ["GET", `/v1/workspaces/${ws}/provision-keys`],
    ["POST", `/v1/workspaces/${ws}/provision-keys`, { name: "ci" }],
    ["DELETE", `/v1/workspaces/${ws}/provision-keys/${dummyUlid}`],
    ["DELETE", `/v1/workspaces/${ws}/operator-provision`],
    ["DELETE", `/v1/workspaces/${ws}/platform-hub`],
    ["POST", `/v1/workspaces/${ws}/rigs/enrollments`, { name: "rig" }],
    ["POST", `/v1/workspaces/${ws}/credential`, { device: dummyKey, kind: "app" }],
    ["GET", `/v1/workspaces/${ws}/lock`],
    ["POST", `/v1/workspaces/${ws}/lock`, { entries: [] }],
    ["DELETE", `/v1/workspaces/${ws}/lock`],
    ["GET", `/v1/workspaces/${ws}/lock/requests`],
    ["POST", `/v1/workspaces/${ws}/lock/requests`, {}],
    ["POST", `/v1/workspaces/${ws}/lock/requests/${dummyKey}/ready`, {}],
    ["DELETE", `/v1/workspaces/${ws}/lock/requests/${dummyKey}`],
    ["GET", `/v1/workspaces/${ws}/devices`],
    ["PATCH", `/v1/workspaces/${ws}/stations/${dummyKey}`, { name: "st" }],
    ["DELETE", `/v1/workspaces/${ws}/stations/${dummyKey}`],
    ["GET", `/v1/workspaces/${ws}/replica`],
    ["POST", `/v1/workspaces/${ws}/replica/token`, {}],
    ["DELETE", `/v1/workspaces/${ws}/replica/token`],
  ];

  for (const [method, path, body] of cases) {
    const res = await h.as(linUnverified)(method, path, body);
    assert.equal(res.status, 403, `expected 403 on ${method} ${path}, got ${res.status}`);
    assert.deepEqual(await res.json(), { error: "sso_required", org: "org_acme", label: "Acme SSO" }, `${method} ${path}`);
  }

  // Non-member never learns org id or SSO label from checkWorkspaceSso, hot route, or gated subroute.
  assert.equal(await dir.checkWorkspaceSso(eve.subject, eve.session_id, ws), null);
  for (const [m, p] of [["GET", `/v1/workspaces/${ws}`], ["GET", `/v1/workspaces/${ws}/provision-keys`]] as const) {
    const res = await h.as(eve)(m, p);
    assert.ok(res.status === 403 || res.status === 404, `expected 403/404 for non-member on ${m} ${p}, got ${res.status}`);
    const bodyText = await res.text();
    assert.doesNotMatch(bodyText, /sso_required|org_acme|Acme SSO/);
  }

  // Verified sid passes hot paths and subroutes.
  assert.equal((await h.as(linVerified)("GET", `/v1/workspaces/${ws}`)).status, 200);
  assert.equal((await h.as(linVerified)("POST", `/v1/workspaces/${ws}/credential`, { device: dummyKey, kind: "app" })).status, 200);
  assert.equal((await h.as(linVerified)("GET", `/v1/workspaces/${ws}/devices`)).status, 200);
  assert.equal((await h.as(linVerified)("GET", `/v1/workspaces/${ws}/provision-keys`)).status, 200);
});

test("when ssoEnabled is false, non-hot /v1/workspaces/:ws/** routes make zero extra checkWorkspaceSso RPCs", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin = await signIn(h, "lin", "lin@example.com", "Lin");
  const ws = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Personal" })).json()) as { id: string }).id;
  const dir = await h.object("DIRECTORY", "primary");
  await dir.takeSsoChecks();
  assert.equal((await h.as(lin)("GET", `/v1/workspaces/${ws}/devices`)).status, 200);
  assert.equal((await h.as(lin)("GET", `/v1/workspaces/${ws}/provision-keys`)).status, 200);
  assert.equal(await dir.takeSsoChecks(), 0);
});

test("/v1/me omits blocked workspaces by default and returns full-field placeholder with ?sso=1", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin1 = await signIn(h, "lin", "lin@example.com", "Lin");
  const lin2 = await signIn(h, "lin", "lin@example.com", "Lin");
  const personal = ((await (await h.as(lin1)("POST", "/v1/workspaces", { name: "Personal" })).json()) as { id: string }).id;
  const corp = ((await (await h.as(lin1)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
  // Add a station & custom relay to corp so we prove nothing leaks in the placeholder.
  const st = await stationKey();
  const enr = await json(h.as(lin1)("POST", `/v1/workspaces/${corp}/enrollments`, { name: "acme-st" }));
  assert.equal((await enroll(h, st, enr.token)).status, 200);
  await json(h.as(lin1)("PUT", `/v1/workspaces/${corp}/relays`, { relays: ["https://secret-relay.acme.example"] }));

  const dir = await h.object("DIRECTORY", "primary");
  await dir.setSsoPolicy({
    workspaces: { [corp]: { org: "org_acme", label: "Acme SSO" } },
    verified: { [`${lin1.subject}\0${corp}`]: [lin1.session_id] },
  });

  // Old client (no ?sso=1): corp is omitted.
  const meOld = await json(h.as(lin2)("GET", "/v1/me"));
  assert.deepEqual(meOld.workspaces.map((w: { id: string }) => w.id), [personal]);
  assert.equal(corp in meOld.feedback_latest, false);

  // New client (?sso=1): corp is returned as a full-field placeholder with zero leaked counts/relays.
  const meNew = await json(h.as(lin2)("GET", "/v1/me?sso=1"));
  assert.equal(meNew.workspaces.length, 2);
  const ph = meNew.workspaces.find((w: { id: string }) => w.id === corp);
  assert.ok(ph);
  assert.equal(ph.name, "Acme Corp");
  assert.equal(ph.role, "owner");
  assert.equal(typeof ph.created_at, "number");
  assert.equal(ph.stations, 0);
  assert.equal(ph.rigs, 0);
  assert.equal(ph.members, 0);
  assert.deepEqual(ph.relays, []);
  assert.deepEqual(ph.ways_off, []);
  assert.equal(ph.locked, false);
  assert.equal(ph.hub_enabled, false);
  assert.deepEqual(ph.sso_required, { org: "org_acme", label: "Acme SSO" });
  assert.equal(corp in meNew.feedback_latest, false);

  // Verified sid receives full real counts and no sso_required.
  const meOk = await json(h.as(lin1)("GET", "/v1/me?sso=1"));
  const full = meOk.workspaces.find((w: { id: string }) => w.id === corp);
  assert.equal(full.stations, 1);
  assert.equal(full.members, 1);
  assert.deepEqual(full.relays, ["https://secret-relay.acme.example"]);
  assert.equal("sso_required" in full, false);
});

for (const mode of ["objects", "primary"] as const) {
  test(`/v1/events isolates workspace deltas by sid in ${mode} mode while still delivering { type: "workspaces" }`, async (t) => {
    const h = await harness();
    t.after(() => h.close());
    if (mode === "primary") {
      const sw = await h.fetch("/__test/sockets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ where: "primary" }),
      });
      assert.equal(sw.status, 200);
      t.after(() =>
        h.fetch("/__test/sockets", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ where: "objects" }),
        }),
      );
    }
    const lin1 = await signIn(h, "lin", "lin@example.com", "Lin");
    const lin2 = await signIn(h, "lin", "lin@example.com", "Lin");
    const corp = ((await (await h.as(lin1)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
    const dir = await h.object("DIRECTORY", "primary");
    await dir.setSsoPolicy({
      workspaces: { [corp]: { org: "org_acme", label: "Acme SSO" } },
      verified: { [`${lin1.subject}\0${corp}`]: [lin1.session_id] },
    });

    const ev1 = await listenEvents(h, lin1.access_token);
    const ev2 = await listenEvents(h, lin2.access_token);
    t.after(() => {
      ev1.ws.close();
      ev2.ws.close();
    });
    await ev1.take();
    await ev2.take();

    await dir.tellWorkspaceEvent([lin1.subject], corp, true);
    await dir.tellWorkspaceSummaryEvent([lin1.subject], corp, false);
    await h.settled();

    const all1 = await ev1.take();
    const all2 = await ev2.take();

    assert.ok(all1.some((e) => e.type === "workspaces" && !("entry" in e)));
    assert.ok(all1.some((e) => e.type === "workspace" && e.id === corp));
    assert.ok(all1.some((e) => e.type === "workspaces" && "entry" in e));

    assert.ok(all2.some((e) => e.type === "workspaces" && !("entry" in e)));
    assert.equal(all2.some((e) => e.type === "workspace"), false, `unverified sid leaked workspace event in ${mode} mode`);
    assert.equal(all2.some((e) => e.type === "workspaces" && "entry" in e), false, `unverified sid leaked summary entry in ${mode} mode`);
  });
}

test("/v1/hub/token blocks named workspace with 403, filters batch requests, and caps expiresAt", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const lin1 = await signIn(h, "lin", "lin@example.com", "Lin");
  const lin2 = await signIn(h, "lin", "lin@example.com", "Lin");
  const alice = await h.login("alice");
  const admin = h.as(alice, "admin");
  const personal = ((await (await h.as(lin1)("POST", "/v1/workspaces", { name: "Personal" })).json()) as { id: string }).id;
  const corp = ((await (await h.as(lin1)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
  await json(admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "all" }));
  const dir = await h.object("DIRECTORY", "primary");
  await dir.adminSetWorkspaceHub(personal, true);
  await dir.adminSetWorkspaceHub(corp, true);

  const soonCap = h.now() + 120;
  await dir.setSsoPolicy({
    workspaces: { [corp]: { org: "org_acme", label: "Acme SSO" } },
    verified: { [`${lin1.subject}\0${corp}`]: [lin1.session_id] },
    hubExpiresAt: soonCap,
  });

  const pk = "cd".repeat(32);
  // Named request with unverified sid -> 403 sso_required
  const deniedNamed = await h.as(lin2)("POST", "/v1/hub/token", { pk_sha256: pk, workspace: corp });
  assert.equal(deniedNamed.status, 403);
  assert.deepEqual(await deniedNamed.json(), { error: "sso_required", org: "org_acme", label: "Acme SSO" });

  // Batch request with unverified sid -> filters out corp and reports sso_blocked
  await dir.takeHubFilterSids();
  const batch = await h.as(lin2)("POST", "/v1/hub/token", { pk_sha256: pk });
  assert.equal(batch.status, 200);
  const batchBody = (await batch.json()) as { workspaces: string[]; sso_blocked?: string[]; expires_at: number; token: string };
  assert.deepEqual(batchBody.workspaces, [personal]);
  assert.deepEqual(batchBody.sso_blocked, [corp]);
  const calls = await dir.takeHubFilterSids();
  assert.equal(calls.at(-1)?.sid, lin2.session_id);
  const payload = decodeJwt(batchBody.token);
  assert.equal(payload.exp, soonCap);

  // Batch request where ONLY corp exists -> 403 sso_required
  const linOnly = await signIn(h, "linOnly", "lin-only@example.com", "LinOnly");
  const corpOnly = ((await (await h.as(linOnly)("POST", "/v1/workspaces", { name: "Only Corp" })).json()) as { id: string }).id;
  await dir.adminSetWorkspaceHub(corpOnly, true);
  await dir.setSsoPolicy({
    workspaces: { [corpOnly]: { org: "org_acme", label: "Acme SSO" } },
    verified: {},
  });
  const onlyRes = await h.as(linOnly)("POST", "/v1/hub/token", { pk_sha256: pk });
  assert.equal(onlyRes.status, 403);
  assert.deepEqual(await onlyRes.json(), { error: "sso_required", org: "org_acme", label: "Acme SSO" });
});

test("push degrades unverified sid notifications without chat title/body while keeping collapsing tag", async (t) => {
  const pushes: OutboundRequest[] = [];
  const h = await harness({
    vapid: await vapidKeys(),
    push: (req) => {
      pushes.push(req);
      return { status: 201 };
    },
  });
  t.after(() => h.close());
  const linVerified = await signIn(h, "lin", "lin@example.com", "Lin");
  const linUnverified = await signIn(h, "lin", "lin@example.com", "Lin");
  const corp = ((await (await h.as(linVerified)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
  const st = await stationKey();
  const enr = await json(h.as(linVerified)("POST", `/v1/workspaces/${corp}/enrollments`, { name: "acme-st" }));
  assert.equal((await enroll(h, st, enr.token)).status, 200);

  // Register two Web Push endpoints: verified (zh) and unverified (en).
  const subVerified = await makeBrowserSub();
  const subUnverified = await makeBrowserSub();
  assert.equal((await h.as(linVerified)("POST", "/v1/push", { kind: "web", endpoint: "https://push.example/verified", keys: { p256dh: subVerified.p256dh, auth: subVerified.auth }, lang: "zh" })).status, 204);
  assert.equal((await h.as(linUnverified)("POST", "/v1/push", { kind: "web", endpoint: "https://push.example/unverified", keys: { p256dh: subUnverified.p256dh, auth: subUnverified.auth }, lang: "en" })).status, 204);

  const dir = await h.object("DIRECTORY", "primary");
  await dir.setSsoPolicy({
    workspaces: { [corp]: { org: "org_acme", label: "Acme SSO" } },
    verified: { [`${linVerified.subject}\0${corp}`]: [linVerified.session_id] },
  });

  const payloadBody = JSON.stringify({
    workspace: corp,
    notices: [{ kind: "message", session: "s1", title: "Acme Q4 Secret Plan", text: "Top secret payload", by: "Ada Lovelace", to: ["lin@example.com"], at: h.now() * 1000 }],
  });
  const ts = h.now();
  const bodyHash = createHash("sha256").update(payloadBody).digest("hex");
  const sig = await st.sign(`stillfail-station-notify-v1:${h.origin}:${st.id}:${ts}:${bodyHash}`);
  const sent = await h.fetch("/v1/stations/notify", {
    method: "POST",
    headers: { "content-type": "application/json", "x-stillfail-station": st.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": sig },
    body: payloadBody,
  });
  assert.equal(sent.status, 200);

  const targets = await dir.pushTargets(st.id, ["lin@example.com"], corp);
  const rows = targets?.devices["lin@example.com"] ?? [];
  const rowVerified = rows.find((r: { endpoint?: string }) => r.endpoint === "https://push.example/verified");
  const rowUnverified = rows.find((r: { endpoint?: string }) => r.endpoint === "https://push.example/unverified");
  assert.equal(rowVerified?.sso_required, undefined);
  assert.equal(rowUnverified?.sso_required, true);

  assert.equal(pushes.length, 2);
  const verifiedReq = pushes.find((p) => p.url === "https://push.example/verified")!;
  const unverifiedReq = pushes.find((p) => p.url === "https://push.example/unverified")!;
  assert.ok(verifiedReq && unverifiedReq);

  const msgVerified = await decryptWebPush(verifiedReq.body, subVerified);
  const msgUnverified = await decryptWebPush(unverifiedReq.body, subUnverified);
  assert.equal(msgVerified.title, "Acme Q4 Secret Plan");
  assert.match(msgVerified.body ?? "", /Top secret payload/);
  assert.equal(msgUnverified.title, "Company verification required");
  assert.doesNotMatch(JSON.stringify(msgUnverified), /Secret Plan|Top secret|Ada Lovelace/i);
  assert.equal(msgUnverified.tag, msgVerified.tag, "degraded push must keep the exact same collapsing tag");

  // Missed-schedule push also degrades for unverified sid without leaking the station name.
  pushes.length = 0;
  const missed = await json(
    h.fetch("/__test/push-missed-schedule", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ station: st.id, dueGen: 1 }),
    }),
  );
  assert.equal(missed.outcome, "sent");
  const missedVerified = pushes.find((p) => p.url === "https://push.example/verified")!;
  const missedUnverified = pushes.find((p) => p.url === "https://push.example/unverified")!;
  assert.ok(missedVerified && missedUnverified);
  const mVer = await decryptWebPush(missedVerified.body, subVerified);
  const mUnver = await decryptWebPush(missedUnverified.body, subUnverified);
  assert.match(mVer.title ?? "", /acme-st/);
  assert.equal(mUnver.title, "Company verification required");
  assert.doesNotMatch(JSON.stringify(mUnver), /acme-st/);
  assert.equal(mUnver.tag, mVer.tag);
});

test("invitation acceptance returns minimal fields when SSO-blocked; shared 16-session eviction triggers onSessionsRevokedTx", async (t) => {
  const h = await harness({
    reviewAccounts: JSON.stringify([{ email: "shared@example.com", password: "correct-horse-battery-staple", name: "Shared" }]),
  });
  t.after(() => h.close());
  const lin = await h.login("alice");
  const bob = await signIn(h, "bob", "bob@example.com", "Bob");
  const corp = ((await (await h.as(lin)("POST", "/v1/workspaces", { name: "Acme Corp" })).json()) as { id: string }).id;
  const st = await stationKey();
  const enr = await json(h.as(lin)("POST", `/v1/workspaces/${corp}/enrollments`, { name: "acme-st" }));
  assert.equal((await enroll(h, st, enr.token)).status, 200);
  const openInv = await json(h.as(lin)("POST", `/v1/workspaces/${corp}/invitations`, { role: "member" }));
  const emailInv = await json(h.as(lin)("POST", `/v1/workspaces/${corp}/invitations`, { role: "member", email: "bob@example.com" }));

  const dir = await h.object("DIRECTORY", "primary");
  await dir.setSsoPolicy({
    workspaces: { [corp]: { org: "org_acme", label: "Acme SSO" } },
    verified: { [`${lin.subject}\0${corp}`]: [lin.session_id] },
  });

  // Accept email invitation by id: returns minimal fields only (no members/stations/invitations).
  const byIdRes = await json(h.as(bob)("POST", `/v1/invitations/${emailInv.id}/accept`));
  assert.deepEqual(byIdRes, { id: corp, name: "Acme Corp", role: "member", sso_required: { org: "org_acme", label: "Acme SSO" } });

  // Re-open open invitation as already-member bob: minimal fields only.
  const reopenRes = await json(h.as(bob)("POST", "/v1/invitations/accept", { token: openInv.token }));
  assert.deepEqual(reopenRes, { id: corp, name: "Acme Corp", role: "member", sso_required: { org: "org_acme", label: "Acme SSO" } });

  // Explicit logout triggers onSessionsRevokedTx.
  await dir.takeRevokedSessions();
  await h.fetch("/v1/auth/logout", {
    method: "POST",
    headers: { authorization: `Bearer ${bob.refresh_token}`, "content-type": "application/json" },
    body: JSON.stringify({ all: false }),
  });
  const logoutRevoked = await dir.takeRevokedSessions();
  assert.ok(logoutRevoked.some((r: { sub: string; sids: string[] | null }) => r.sub === bob.subject && r.sids?.includes(bob.session_id)));

  // Shared account 16-session cap eviction triggers onSessionsRevokedTx for the evicted oldest sid.
  const sids: string[] = [];
  let sharedSub = "";
  for (let i = 0; i < 16; i++) {
    const res = await json(
      h.fetch("/v1/auth/password", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": `10.0.1.${i + 1}` },
        body: JSON.stringify({ email: "shared@example.com", password: "correct-horse-battery-staple", name: `Device ${i}` }),
      }),
    );
    sharedSub = res.subject;
    sids.push(res.session_id);
  }
  await dir.takeRevokedSessions();
  const res17 = await json(
    h.fetch("/v1/auth/password", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.0.1.99" },
      body: JSON.stringify({ email: "shared@example.com", password: "correct-horse-battery-staple", name: "Device 16" }),
    }),
  );
  assert.ok(res17.session_id);
  const evicted = await dir.takeRevokedSessions();
  assert.ok(evicted.some((r: { sub: string; sids: string[] | null }) => r.sub === sharedSub && r.sids?.includes(sids[0]!)));
});
