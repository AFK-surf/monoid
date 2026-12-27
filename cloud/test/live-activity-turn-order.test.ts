import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { harness, type OutboundRequest } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

async function enrollStation(h: Harness, owner: Awaited<ReturnType<Harness["login"]>>, id: string, name: string) {
  const enrollment = (await (await h.as(owner)("POST", `/v1/workspaces/${id}/enrollments`, { name })).json()) as any;
  const station = await key();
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
  return station;
}

async function setupWorkspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);
  const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  const station = await enrollStation(h, aliceTokens, id, "willow");
  const legacyStation = await enrollStation(h, aliceTokens, id, "oak");
  return { id, station, legacyStation, aliceTokens };
}

function pushServices() {
  const got: OutboundRequest[] = [];
  const answer = (request: OutboundRequest) => {
    got.push(request);
    return { status: 201 };
  };
  return { got, answer };
}

const register = (h: Harness, tokens: { access_token: string }, value: unknown) =>
  h.fetch("/v1/push", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
    body: JSON.stringify(value),
  });

async function notifyWhole(h: Harness, station: Station, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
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

const notice = (to: string[], extra: Record<string, unknown> = {}) => ({
  to,
  kind: "done",
  session: "chat:c-" + "a".repeat(32),
  thread: 1,
  title: "Task",
  by: "Claude",
  text: "Done",
  at: 1790000000000,
  ...extra,
});

const livePushes = (got: OutboundRequest[]) => got.filter((r) => r.headers["apns-push-type"] === "liveactivity");
const apsOf = (r: OutboundRequest) => JSON.parse(new TextDecoder().decode(r.body)).aps;

test("Live Activity turnOrder: delayed unnumbered legacy done cannot override numbered running before or after token rotation", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345601", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chat = "chat:c-" + "1".repeat(32);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag };
    const group = crypto.randomUUID();
    const tok1 = "11".repeat(32);
    const tok2 = "22".repeat(32);
    const put = (token: string, revision: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group, app: topic, token, expires: now + 600_000, rows: [row] },
      });

    assert.equal((await put(tok1, now + 1)).status, 204);
    const to = ["alice@example.test"];

    // New station establishes numbered running at turnOrder=20, at=now+3.
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 3, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "already running");

    // Delayed unnumbered done@now+10 from an older station must be ignored.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chat, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "delayed legacy unnumbered done must not override numbered running");

    // Token rotates at revision=now+5 (same since, no turnOrder from client): must preserve turnOrder=20.
    assert.equal((await put(tok2, now + 5)).status, 204);

    // Another delayed unnumbered done@now+10 after token rotation must STILL be ignored.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chat, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "post-rotation legacy unnumbered done must not override numbered running");

    // Matching numbered done(turnOrder=20) from new station even with rolled-back at=now+2 ends the activity on tok2.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 2, turnOrder: 20 })] })).status, 200);
    const sent = livePushes(services.got);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.url.endsWith(tok2), "must deliver to rotated token");
    assert.equal(apsOf(sent[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: per-agent isolation lets numbered agent reject stale/unnumbered while legacy sibling still finishes", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345602", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const agentA = "chat:c-" + "a".repeat(32);
    const agentB = "chat:c-" + "b".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + agentA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + agentB).digest("hex");
    const row = {
      id: crypto.randomUUID(),
      number: 1,
      phase: "running",
      since: now,
      tag: tagA,
      agents: { [tagA]: "running", [tagB]: "running" },
    };
    const group = crypto.randomUUID();
    const tok1 = "33".repeat(32);
    const tok2 = "44".repeat(32);
    const put = (token: string, revision: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group, app: topic, token, expires: now + 600_000, rows: [row] },
      });

    assert.equal((await put(tok1, now + 1)).status, 204);
    const to = ["alice@example.test"];

    // Agent A blocks on turn 10, then resumes on turn 11 with rolled-back wall clock (at=now+2 < now+5).
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "block", requestKind: "reply", at: now + 5, turnOrder: 10 })] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: agentA, at: now + 2, resumed: true, turnOrder: 11 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 2);
    assert.equal(apsOf(livePushes(services.got)[1]!)["content-state"].rows[0].phase, "running");

    // Delayed turn-10 failed (higher wall clock) and unnumbered done for Agent A are both ignored.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "failed", at: now + 20, turnOrder: 10 })] })).status, 200);
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: agentA, kind: "done", at: now + 30 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2, "stale turn 10 and legacy unnumbered done must not affect Agent A");

    // Legacy sibling Agent B finishes unnumbered -> recorded cleanly without ending the row.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: agentB, kind: "done", at: now + 8 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2, "row stays running while Agent A works");

    // Token rotates at revision=now+15: preserves Agent A (running, turnOrder=11) and Agent B (done).
    assert.equal((await put(tok2, now + 15)).status, 204);

    // Late unnumbered done for Agent A after rotation is still ignored.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: agentA, kind: "done", at: now + 40 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2);

    // Agent A finishes turn 11 (even with rolled-back at=now+1): now both agents are done -> emits end on tok2.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "done", at: now + 1, turnOrder: 11 })] })).status, 200);
    const sent = livePushes(services.got);
    assert.equal(sent.length, 3);
    assert.ok(sent[2]!.url.endsWith(tok2));
    assert.equal(apsOf(sent[2]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: same-turn late running cannot undo outcome, and same-batch older done/failed loses to newer running", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345603", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chat = "chat:c-" + "c".repeat(32);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag };
    const tok = "55".repeat(32);
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: { group: crypto.randomUUID(), app: topic, token: tok, expires: now + 600_000, rows: [row] },
      })).status,
      204,
    );
    const to = ["alice@example.test"];

    // Same-batch delayed turn-1 done + turn-2 resumed (running): turn-2 running must win without ending the row.
    assert.equal(
      (await notifyWhole(h, station, {
        notices: [notice(to, { session: chat, kind: "done", at: now + 100, turnOrder: 1 })],
        dismiss: [{ to, session: chat, at: now + 50, resumed: true, turnOrder: 2 }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 0, "turn-2 running must beat same-batch turn-1 done");

    // Turn 2 enters approval, then a late running(turnOrder=2) arrives with higher wall clock -> ignored.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "approve", at: now + 60, turnOrder: 2 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].phase, "approval");

    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 80, resumed: true, turnOrder: 2 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "same-turn running must not undo approval of turn 2");

    // Same-batch delayed turn-2 failed (at=now+200) + turn-3 resumed (at=now+70) -> transitions back to running.
    assert.equal(
      (await notifyWhole(h, station, {
        notices: [notice(to, { session: chat, kind: "failed", at: now + 200, turnOrder: 2 })],
        dismiss: [{ to, session: chat, at: now + 70, resumed: true, turnOrder: 3 }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 2);
    assert.equal(apsOf(livePushes(services.got)[1]!)["content-state"].rows[0].phase, "running");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: non-rotation foreground refresh from approval to running advances floor past stale turn 20 and unnumbered legacy done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345604", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chat = "chat:c-" + "d".repeat(32);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok = "66".repeat(32);
    const put = (revision: number, phase: string, since: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group, app: topic, token: tok, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase, since, tag }] },
      });

    assert.equal((await put(now + 1, "running", now)).status, 204);
    const to = ["alice@example.test"];

    // Turn 20 asks for approval.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "approve", at: now + 3, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);

    // Phone reads fresh foreground state showing chat resumed running (turn >= 21).
    assert.equal((await put(now + 6, "running", now + 5)).status, 204);

    // Late approval(turnOrder=20) and legacy unnumbered done@now+10 must both be ignored.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "approve", at: now + 3, turnOrder: 20 })] })).status, 200);
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chat, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "stale turn 20 approval and legacy unnumbered done ignored after refresh");

    // Turn 21 done ends the activity cleanly.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 7, turnOrder: 21 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2);
    assert.equal(apsOf(livePushes(services.got)[1]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: token rotation after clock-rolled-back transition preserves Station phase and turnOrder", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345605", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chat = "chat:c-" + "e".repeat(32);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag };
    const group = crypto.randomUUID();
    const tok1 = "77".repeat(32);
    const tok2 = "88".repeat(32);
    const put = (token: string, revision: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group, app: topic, token, expires: now + 600_000, rows: [row] },
      });

    assert.equal((await put(tok1, now + 1)).status, 204);
    const to = ["alice@example.test"];

    // Turn 19 establishes numbered state at now+3; then station clock rolls back to now-60_000 for turn 20 approval.
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 3, resumed: true, turnOrder: 19 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "approve", at: now - 60_000, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].phase, "approval");

    // Token rotates at revision=now+5 with phone's old running/since=now snapshot: must preserve approval & turnOrder=20.
    assert.equal((await put(tok2, now + 5)).status, 204);

    // Delayed unnumbered legacy done@now+10 must still be ignored.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chat, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);

    // Turn 21 resumed moves from preserved approval back to running on tok2.
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 4, resumed: true, turnOrder: 21 }] })).status, 200);
    const sent = livePushes(services.got);
    assert.equal(sent.length, 2);
    assert.ok(sent[1]!.url.endsWith(tok2));
    assert.equal(apsOf(sent[1]!)["content-state"].rows[0].phase, "running");

    // A fresh foreground reading that ALSO rotates the token (since > old.revision) must NOT be clobbered by previous.
    const tok3 = "99".repeat(32);
    const freshRow = { ...row, phase: "approval", since: now + 10 };
    assert.equal((await register(h, aliceTokens, {
      kind: "liveactivity",
      revision: now + 10,
      workspace: id,
      registration: { group, app: topic, token: tok3, expires: now + 600_000, rows: [freshRow] },
    })).status, 204);
    // Stale turn 20 running must be ignored, while turn 22 resumed moves fresh approval back to running on tok3.
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 11, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 2);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 12, resumed: true, turnOrder: 22 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 3);
    assert.ok(livePushes(services.got)[2]!.url.endsWith(tok3));
    assert.equal(apsOf(livePushes(services.got)[2]!)["content-state"].rows[0].phase, "running");
  } finally {
    await h.close();
  }
});
