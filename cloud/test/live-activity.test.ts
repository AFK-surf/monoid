import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { harness, type OutboundRequest } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function stationKey() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof stationKey>>;

async function setupWorkspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);
  const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
  const enrollment = (await (await alice("POST", `/v1/workspaces/${id}/enrollments`, { name: "willow" })).json()) as { token: string };
  const station = await stationKey();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: station.id,
      signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`),
    }),
  });
  assert.equal(response.status, 200);
  return { id, station, aliceTokens };
}

async function notifyWhole(h: Harness, station: Station, value: Record<string, unknown>) {
  const body = JSON.stringify(value);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const headers = {
    "content-type": "application/json",
    "x-stillfail-station": station.id,
    "x-stillfail-ts": String(ts),
    "x-stillfail-signature": await station.sign(`stillfail-station-notify-v1:${h.origin}:${station.id}:${ts}:${digest}`),
  };
  return h.fetch("/v1/stations/notify", { method: "POST", headers, body });
}

const register = (h: Harness, tokens: { access_token: string }, value: unknown) =>
  h.fetch("/v1/push", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
    body: JSON.stringify(value),
  });

const notice = (to: string[], extra: Record<string, unknown> = {}) => ({
  to,
  kind: "done",
  session: "chat-1",
  title: "Check",
  by: "Claude",
  text: "Done",
  at: 1790000000000,
  ...extra,
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("Live Activity: repeated token rotations keep a Station-pushed phase so later events and desktop resume still update the Lock Screen", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00001", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (request) => (got.push(request), { status: 200 }),
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const session = "chat-rot-1";
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag: sha256(`${id}/${station.id}/${session}`) };
    const group = crypto.randomUUID();
    const put = async (token: string, revision: number, rows = [row]) => {
      const response = await register(h, aliceTokens, {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: { app: "fail.still.iphone", token, group, expires: now + 600_000, rows },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];
    const t0 = "a0".repeat(32), t1 = "a1".repeat(32), t2 = "a2".repeat(32);

    await put(t0, now);
    await notifyWhole(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 5 })] });
    assert.equal(got.length, 1);

    // Two token rotations arrive while the app still holds its pre-push snapshot.
    await put(t1, now + 10);
    await put(t2, now + 20);

    // A Station event timestamped between the two rotations must still apply (row.at was not bumped to now + 20).
    await notifyWhole(h, station, { notices: [notice(to, { session, kind: "block", requestKind: "reply", at: now + 15 })] });
    assert.equal(got.length, 2, "Station event at now + 15 must not be dropped after two rotations");
    assert.ok(got[1]!.url.endsWith(t2));
    const replyBody = new TextDecoder().decode(got[1]!.body);
    assert.doesNotMatch(replyBody, /"pushed"/, "internal pushed flag must never reach APNs");
    assert.equal(JSON.parse(replyBody).aps["content-state"].rows[0].phase, "reply");

    // Rotate twice more without the app seeing the reply push, then answer on desktop.
    const t3 = "a3".repeat(32), t4 = "a4".repeat(32);
    await put(t3, now + 30);
    await put(t4, now + 40);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session, at: now + 45, resumed: true }] });
    assert.equal(got.length, 3, "desktop resume must clear the pending wait on the Lock Screen");
    assert.ok(got[2]!.url.endsWith(t4));
    assert.equal(JSON.parse(new TextDecoder().decode(got[2]!.body)).aps["content-state"].rows[0].phase, "running");
  } finally {
    await h.close();
  }
});

test("Live Activity: repeated token rotations keep multi-agent completion beside a Station-pushed wait so the final agent still ends the group", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00002", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (request) => (got.push(request), { status: 200 }),
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const row = {
      id: crypto.randomUUID(),
      number: 1,
      phase: "running",
      since: now,
      tag: tag("first"),
      agents: { [tag("first")]: "running", [tag("second")]: "running" },
    };
    const group = crypto.randomUUID();
    const put = async (token: string, revision: number) => {
      const response = await register(h, aliceTokens, {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: { app: "fail.still.iphone", token, group, expires: now + 600_000, rows: [row] },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];
    const t0 = "b0".repeat(32), t1 = "b1".repeat(32), t2 = "b2".repeat(32);

    await put(t0, now);
    await notifyWhole(h, station, { notices: [notice(to, { session: "first", kind: "done", at: now + 5 })] });
    await notifyWhole(h, station, { notices: [notice(to, { session: "second", kind: "approve", at: now + 6 })] });
    assert.equal(got.length, 1);

    // Rotate twice while the phone still reports both agents running at `since: now`.
    await put(t1, now + 10);
    await put(t2, now + 20);

    // Completing the second agent must end the Live Activity on the latest token.
    await notifyWhole(h, station, { notices: [notice(to, { session: "second", kind: "done", at: now + 25 })] });
    assert.equal(got.length, 2, "first agent completion must survive repeated rotations");
    assert.ok(got[1]!.url.endsWith(t2));
    const aps = JSON.parse(new TextDecoder().decode(got[1]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
  } finally {
    await h.close();
  }
});

test("Live Activity: a newer phone reading still takes effect after a Station push, and legacy snapshots stay protected across rotations", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const got: OutboundRequest[] = [];
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00003", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: (request) => (got.push(request), { status: 200 }),
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const session = "chat-rot-3";
    const rowId = crypto.randomUUID();
    const rowTag = sha256(`${id}/${station.id}/${session}`);
    const group = crypto.randomUUID();
    const put = async (token: string, revision: number, phase: string, since: number) => {
      const response = await register(h, aliceTokens, {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token,
          group,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase, since, tag: rowTag }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];
    const t0 = "c0".repeat(32), t1 = "c1".repeat(32), t2 = "c2".repeat(32);

    // Simulate a legacy persisted snapshot from before `pushed` existed: previous.at > old.revision without `pushed`.
    await put(t0, now, "running", now);
    await notifyWhole(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 5 })] });
    assert.equal(got.length, 1);
    const dir = await h.object("DIRECTORY", "primary");
    const [stored] = await dir.sqlRows("SELECT sub, sid, snapshot FROM activity_push");
    const legacy = JSON.parse(stored.snapshot as string);
    delete legacy.rows[0].pushed;
    await dir.sqlRun("UPDATE activity_push SET snapshot = ? WHERE sub = ? AND sid = ?", JSON.stringify(legacy), stored.sub, stored.sid);

    // Two rotations on the legacy snapshot must still protect the Station-pushed approval.
    await put(t1, now + 10, "running", now);
    await put(t2, now + 20, "running", now);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session, at: now + 22, resumed: true }] });
    assert.equal(got.length, 2, "legacy snapshot must keep approval across two rotations so resume pushes to t2");
    assert.ok(got[1]!.url.endsWith(t2));

    // Once the phone sends a genuinely newer reading (`since: now + 30`), cloud accepts it.
    await notifyWhole(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 25 })] });
    assert.equal(got.length, 3);
    await put(t2, now + 30, "running", now + 30);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session, at: now + 32, resumed: true }] });
    assert.equal(got.length, 3, "phone already reported running at now + 30, so no redundant push");

    // After another Station push and a phone sync matching the pushed phase, an explicit phone phase change still applies.
    await notifyWhole(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 35 })] });
    assert.equal(got.length, 4);
    await put(t2, now + 40, "approval", now + 35);
    await put(t2, now + 45, "running", now + 1);
    await notifyWhole(h, station, { notices: [], dismiss: [{ to, session, at: now + 50, resumed: true }] });
    assert.equal(got.length, 4, "explicit phone transition after syncing approval was accepted");
  } finally {
    await h.close();
  }
});
