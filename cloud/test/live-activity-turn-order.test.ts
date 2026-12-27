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

test("Live Activity turnOrder: single->multi transition preserves A turnOrder against delayed legacy done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345606", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chatA = "chat:c-" + "1".repeat(32);
    const chatB = "chat:c-" + "2".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok1 = "a1".repeat(32);
    const to = ["alice@example.test"];

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: { group, app: topic, token: tok1, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA }] },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 3, resumed: true, turnOrder: 20 }] })).status, 200);

    // Single -> multi transition ({ A: running, B: done }) at revision=now+5: must preserve A.turnOrder=20.
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA, agents: { [tagA]: "running", [tagB]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "single->multi must preserve A turnOrder=20 against legacy done");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: token rotation adding agent C preserves A turnOrder, B done, and keeps C active", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345611", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chatA = "chat:c-" + "1".repeat(32);
    const chatB = "chat:c-" + "2".repeat(32);
    const chatC = "chat:c-" + "3".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    const tagC = createHash("sha256").update(id + "/" + chatC).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok1 = "a4".repeat(32);
    const tok2 = "a5".repeat(32);
    const to = ["alice@example.test"];

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA, agents: { [tagA]: "running", [tagB]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 3, resumed: true, turnOrder: 20 }] })).status, 200);

    // Token rotation while adding new agent C (A+B -> A+B+C): must preserve A.turnOrder=20, B=done, AND keep C=running.
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 12,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok2,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA, agents: { [tagA]: "running", [tagB]: "running", [tagC]: "running" } }],
        },
      })).status,
      204,
    );
    // Delayed unnumbered done for A is still ignored after rotation.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 15 })] })).status, 200);
    // A finishes turn 20 -> newly added C is still running, so row must NOT end yet.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatA, kind: "done", at: now + 13, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "newly added agent C must keep row running after A finishes");
    // C finishes -> because B stayed done across rotation, row now ends on tok2.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatC, kind: "done", at: now + 14, turnOrder: 1 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "C finishing must end row because B stayed done across rotation");
    assert.ok(livePushes(services.got)[0]!.url.endsWith(tok2));
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: multi->single transition preserves A turnOrder against delayed legacy done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345612", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chatA = "chat:c-" + "1".repeat(32);
    const chatB = "chat:c-" + "2".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok = "a6".repeat(32);
    const to = ["alice@example.test"];

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 20,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now + 20, tag: tagA, agents: { [tagA]: "running", [tagB]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 21, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 22,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now + 20, tag: tagA }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 30 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "multi->single must preserve A turnOrder=20 against legacy done");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: token rotation collapsing multi-agent (A+B running) to single-agent A preserves A turnOrder without resurrecting B", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345616", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const chatA = "chat:c-" + "1".repeat(32);
    const chatB = "chat:c-" + "2".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok1 = "a7".repeat(32);
    const tok2 = "a8".repeat(32);
    const to = ["alice@example.test"];

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA, agents: { [tagA]: "running", [tagB]: "running" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 2, resumed: true, turnOrder: 20 }] })).status, 200);

    // Token rotates while collapsing from A+B (both running) to single-agent A only.
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok2,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA }],
        },
      })).status,
      204,
    );
    // Delayed unnumbered legacy done for A must still be rejected.
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "multi->single rotation must preserve A turnOrder=20 against legacy done");

    // Real A done/20 must end the activity immediately without waiting on removed agent B.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatA, kind: "done", at: now + 6, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "multi->single rotation must not resurrect removed agent B");
    assert.ok(livePushes(services.got)[0]!.url.endsWith(tok2));
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: first numbered event lagging phone revision establishes turnOrder against later legacy done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345607", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chatA = "chat:c-" + "4".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "b1".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 3, tag: tagA }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 3, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "first numbered resumed/20@now+3 must establish turnOrder even when at < revision");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: same-batch numbered resumed lagging phone revision beats lower-numbered and unnumbered done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345613", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    const chatB = "chat:c-" + "5".repeat(32);
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 15,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "b2".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 13, tag: tagB }],
        },
      })).status,
      204,
    );
    assert.equal(
      (await notifyWhole(h, station, {
        notices: [notice(to, { session: chatB, kind: "done", at: now + 20, turnOrder: 19 })],
        dismiss: [{ to, session: chatB, at: now + 13, resumed: true, turnOrder: 20 }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 0, "same-batch resumed/20@now+13 must beat done/19@now+20 even when at < revision");

    const chatC = "chat:c-" + "6".repeat(32);
    const tagC = createHash("sha256").update(id + "/" + chatC).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 25,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "b3".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 23, tag: tagC }],
        },
      })).status,
      204,
    );
    assert.equal(
      (await notifyWhole(h, station, {
        notices: [notice(to, { session: chatC, kind: "done", at: now + 30 })],
        dismiss: [{ to, session: chatC, at: now + 23, resumed: true, turnOrder: 20 }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 0, "same-batch numbered resumed/20@now+23 must beat unnumbered done@now+30");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: same-batch multi-agent A done + sibling B resumed (later or equal at) keeps row running", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345608", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    for (const [idx, bDelta] of [
      [1, 5],
      [2, 4],
    ] as const) {
      const agentA = `chat:c-${String(idx).repeat(32)}`;
      const agentB = `chat:c-${String(idx + 6).repeat(32)}`;
      const tagA = createHash("sha256").update(id + "/" + agentA).digest("hex");
      const tagB = createHash("sha256").update(id + "/" + agentB).digest("hex");
      const base = now + idx * 20;
      const beforeCount = livePushes(services.got).length;

      assert.equal(
        (await register(h, aliceTokens, {
          kind: "liveactivity",
          revision: base + 1,
          workspace: id,
          registration: {
            group: crypto.randomUUID(),
            app: topic,
            token: `c${idx}`.repeat(32),
            expires: now + 600_000,
            rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: base, tag: tagA, agents: { [tagA]: "running", [tagB]: "done" } }],
          },
        })).status,
        204,
      );

      assert.equal(
        (await notifyWhole(h, station, {
          notices: [notice(to, { session: agentA, kind: "done", at: base + 4, turnOrder: 20 })],
          dismiss: [{ to, session: agentB, at: base + bDelta, resumed: true, turnOrder: 11 }],
        })).status,
        200,
      );
      assert.equal(livePushes(services.got).length, beforeCount, `sibling B resumed (delta=${bDelta}) must prevent premature APNs end`);

      assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentB, kind: "done", at: base + 6, turnOrder: 11 })] })).status, 200);
      assert.equal(livePushes(services.got).length, beforeCount + 1);
      assert.equal(apsOf(livePushes(services.got)[beforeCount]!).event, "end");
    }
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: unavailable->running keeps turnOrder so done/20 ends normally", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345609", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chatA = "chat:c-" + "9".repeat(32);
    const tagA = createHash("sha256").update(id + "/" + chatA).digest("hex");
    const rowIdA = crypto.randomUUID();
    const groupA = crypto.randomUUID();
    const tokA = "d1".repeat(32);
    const putA = (revision: number, phase: string, since: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group: groupA, app: topic, token: tokA, expires: now + 600_000, rows: [{ id: rowIdA, number: 1, phase, since, tag: tagA }] },
      });

    assert.equal((await putA(now + 1, "running", now)).status, 204);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatA, at: now + 2, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal((await putA(now + 3, "unavailable", now + 3)).status, 204);
    assert.equal((await putA(now + 4, "running", now + 4)).status, 204);

    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatA, kind: "done", at: now + 10 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "turnOrder=20 preserved across unavailable->running");

    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatA, kind: "done", at: now + 5, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "unavailable->running must not fabricate turnOrder=21 and swallow done/20");
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: MAX_SAFE_INTEGER clamps safely on outcome->running foreground refresh", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345614", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chatB = "chat:c-" + "f".repeat(32);
    const tagB = createHash("sha256").update(id + "/" + chatB).digest("hex");
    const rowIdB = crypto.randomUUID();
    const groupB = crypto.randomUUID();
    const tokB = "d2".repeat(32);
    const putB = (revision: number, phase: string, since: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group: groupB, app: topic, token: tokB, expires: now + 600_000, rows: [{ id: rowIdB, number: 1, phase, since, tag: tagB }] },
      });

    assert.equal((await putB(now + 11, "running", now + 10)).status, 204);
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatB, kind: "approve", at: now + 12, turnOrder: Number.MAX_SAFE_INTEGER })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);
    assert.equal((await putB(now + 13, "running", now + 13)).status, 204);
    assert.equal((await notifyWhole(h, legacyStation, { notices: [notice(to, { session: chatB, kind: "done", at: now + 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "MAX_SAFE_INTEGER clamp must keep row numbered against legacy done");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: pure legacy unnumbered batches preserve main semantics", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345610", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    const chatL1 = "chat:c-" + "a1".repeat(16);
    const tagL1 = createHash("sha256").update(id + "/" + chatL1).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "e1".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag: tagL1 }],
        },
      })).status,
      204,
    );
    assert.equal(
      (await notifyWhole(h, legacyStation, {
        notices: [notice(to, { session: chatL1, kind: "done", at: now + 3 })],
        dismiss: [{ to, session: chatL1, at: now + 10, resumed: true }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 1, "pure legacy done@3 + resumed@10 must end as on main");
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");

    const chatL2 = "chat:c-" + "a2".repeat(16);
    const tagL2 = createHash("sha256").update(id + "/" + chatL2).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 11,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "e2".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 10, tag: tagL2 }],
        },
      })).status,
      204,
    );
    assert.equal(
      (await notifyWhole(h, legacyStation, {
        notices: [notice(to, { session: chatL2, kind: "block", requestKind: "reply", at: now + 13 })],
        dismiss: [{ to, session: chatL2, at: now + 18, resumed: true }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 2, "pure legacy block@13 + resumed@18 must send update as on main");
    assert.equal(apsOf(livePushes(services.got)[1]!)["content-state"].rows[0].phase, "running");
    assert.equal(apsOf(livePushes(services.got)[1]!)["content-state"].rows[0].since, now + 18);
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder: single-agent cross-turn clock rollback allows within-turn progression on newer turn", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345615", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chatR = "chat:c-" + "a3".repeat(16);
    const tagR = createHash("sha256").update(id + "/" + chatR).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 21,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "e3".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 20, tag: tagR }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatR, at: now + 100, resumed: true, turnOrder: 19 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chatR, at: now - 100, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatR, kind: "approve", at: now - 99, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].phase, "approval");
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chatR, kind: "done", at: now - 98, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2, "turn 19 higher wall clock must not block turn 20 approval->done progression");
    assert.equal(apsOf(livePushes(services.got)[1]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-1a: ancient numbered done/1@1 must not end newer foreground running(since=3, rev=5) before block/20@6", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345617", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chat = "chat:c-" + "b1".repeat(16);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "f1".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 3, tag }],
        },
      })).status,
      204,
    );
    // Ancient delayed done/1@1 must be ignored so the activity stays alive for real block/20@6.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 1, turnOrder: 1 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "ancient done/1@1 must not end foreground running(since=3, rev=5)");

    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "block", requestKind: "reply", at: now + 6, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "real block/20@6 must still deliver update");
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "update");
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].phase, "reply");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-1b: stale numbered resumed must not downgrade newer foreground approval", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345618", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chat = "chat:c-" + "b2".repeat(16);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "f2".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "approval", since: now + 3, tag }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 1, resumed: true, turnOrder: 1 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 4, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "stale-clock resumed must not override foreground approval");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-1c: stale numbered resumed must not resurrect completed sibling B in multi-agent row", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345619", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const agentA = "chat:c-" + "b3".repeat(16);
    const agentB = "chat:c-" + "b4".repeat(16);
    const tagA = createHash("sha256").update(id + "/" + agentA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + agentB).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "f3".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 3, tag: tagA, agents: { [tagA]: "running", [tagB]: "done" } }],
        },
      })).status,
      204,
    );
    // Stale-clock resumed for completed sibling B must be ignored.
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: agentB, at: now + 1, resumed: true, turnOrder: 1 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: agentB, at: now + 4, resumed: true, turnOrder: 19 }] })).status, 200);
    // When A finishes turn 20, row must end immediately because B stayed done.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "done", at: now + 6, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "completed sibling B must not be resurrected by stale resumed");
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-2: approval/20 -> unavailable -> running advances floor to 21 so delayed done/20@4 cannot end turn 21", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345620", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chat = "chat:c-" + "b5".repeat(16);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok = "f4".repeat(32);
    const put = (revision: number, phase: string, since: number) =>
      register(h, aliceTokens, {
        kind: "liveactivity",
        revision,
        workspace: id,
        registration: { group, app: topic, token: tok, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase, since, tag }] },
      });

    assert.equal((await put(now + 1, "running", now)).status, 204);
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "approve", at: now + 2, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1);

    // Transient unavailable then reconnect to new running turn 21.
    assert.equal((await put(now + 3, "unavailable", now + 3)).status, 204);
    assert.equal((await put(now + 5, "running", now + 5)).status, 204);

    // Delayed done/20@4 from turn 20 must be rejected (floor advanced to 21).
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 4, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "delayed done/20 must not prematurely end turn 21 after approval->unavailable->running");

    // Real done/21@14 ends the activity cleanly.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 14, turnOrder: 21 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 2);
    assert.equal(apsOf(livePushes(services.got)[1]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-3a: old-turn high timestamp on agent A must not pin row.at and block fresh B=running update", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345621", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    const a1 = "chat:c-" + "c1".repeat(16);
    const b1 = "chat:c-" + "c2".repeat(16);
    const tagA1 = createHash("sha256").update(id + "/" + a1).digest("hex");
    const tagB1 = createHash("sha256").update(id + "/" + b1).digest("hex");
    const rowId1 = crypto.randomUUID();
    const group1 = crypto.randomUUID();
    const tok1 = "f5".repeat(32);
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group: group1,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId1, number: 1, phase: "running", since: now, tag: tagA1, agents: { [tagA1]: "running", [tagB1]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a1, at: now + 100, resumed: true, turnOrder: 19 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a1, at: now + 4, resumed: true, turnOrder: 20 }] })).status, 200);
    // Phone sends fresh revision=now+6 showing B became running!
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 6,
        workspace: id,
        registration: {
          group: group1,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId1, number: 1, phase: "running", since: now + 6, tag: tagA1, agents: { [tagA1]: "running", [tagB1]: "running" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: a1, kind: "done", at: now + 7, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0, "fresh B=running at rev=6 must not be blocked by A's obsolete turn-19 at=100");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-3b: old-turn high timestamp on agent A must not pin row.at and block fresh B=done update", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345625", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    const a2 = "chat:c-" + "c3".repeat(16);
    const b2 = "chat:c-" + "c4".repeat(16);
    const tagA2 = createHash("sha256").update(id + "/" + a2).digest("hex");
    const tagB2 = createHash("sha256").update(id + "/" + b2).digest("hex");
    const rowId2 = crypto.randomUUID();
    const group2 = crypto.randomUUID();
    const tok2 = "f6".repeat(32);
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group: group2,
          app: topic,
          token: tok2,
          expires: now + 600_000,
          rows: [{ id: rowId2, number: 1, phase: "running", since: now, tag: tagA2, agents: { [tagA2]: "running", [tagB2]: "running" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a2, at: now + 100, resumed: true, turnOrder: 19 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: a2, at: now + 4, resumed: true, turnOrder: 20 }] })).status, 200);
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 6,
        workspace: id,
        registration: {
          group: group2,
          app: topic,
          token: tok2,
          expires: now + 600_000,
          rows: [{ id: rowId2, number: 1, phase: "running", since: now + 6, tag: tagA2, agents: { [tagA2]: "running", [tagB2]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: a2, kind: "done", at: now + 7, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "fresh B=done at rev=6 must allow A done/20@7 to end row");
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-4a: token rotation shrinking {A:done, B:running} to single-agent A(running) must not wedge row at done", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345622", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const agentA = "chat:c-" + "d1".repeat(16);
    const agentB = "chat:c-" + "d2".repeat(16);
    const tagA = createHash("sha256").update(id + "/" + agentA).digest("hex");
    const tagB = createHash("sha256").update(id + "/" + agentB).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok1 = "f7".repeat(32);
    const tok2 = "f8".repeat(32);

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok1,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA, agents: { [tagA]: "running", [tagB]: "running" } }],
        },
      })).status,
      204,
    );
    // A finishes turn 20 while B stays running.
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "done", at: now + 2, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 0);

    // Token rotates while shrinking to single-agent A (now running again).
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 5,
        workspace: id,
        registration: {
          group,
          app: topic,
          token: tok2,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now, tag: tagA }],
        },
      })).status,
      204,
    );
    // Subsequent turn 21 events for A must NOT be dropped due to wedged row.phase === "done".
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: agentA, at: now + 6, resumed: true, turnOrder: 21 }] })).status, 200);
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: agentA, kind: "done", at: now + 7, turnOrder: 21 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "single-agent A must not be wedged at done after multi->single rotation");
    assert.ok(livePushes(services.got)[0]!.url.endsWith(tok2));
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P1-4b: reconnecting and rotating token from unavailable@10 must not swallow done/20@8", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345623", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];
    const chat = "chat:c-" + "d3".repeat(16);
    const tag = createHash("sha256").update(id + "/" + chat).digest("hex");
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const tok1 = "f9".repeat(32);
    const tok2 = "fa".repeat(32);

    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 1,
        workspace: id,
        registration: { group, app: topic, token: tok1, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase: "running", since: now, tag }] },
      })).status,
      204,
    );
    assert.equal((await notifyWhole(h, station, { notices: [], dismiss: [{ to, session: chat, at: now + 2, resumed: true, turnOrder: 20 }] })).status, 200);
    // Phone marks unavailable at revision=now+10.
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 10,
        workspace: id,
        registration: { group, app: topic, token: tok1, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase: "unavailable", since: now, tag }] },
      })).status,
      204,
    );
    // Phone reconnects (running) AND rotates token on the same turn (same since=now).
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 12,
        workspace: id,
        registration: { group, app: topic, token: tok2, expires: now + 600_000, rows: [{ id: rowId, number: 1, phase: "running", since: now, tag }] },
      })).status,
      204,
    );
    // done/20@8 arrives (at < unavailable's 10) -> must end cleanly on tok2!
    assert.equal((await notifyWhole(h, station, { notices: [notice(to, { session: chat, kind: "done", at: now + 8, turnOrder: 20 })] })).status, 200);
    assert.equal(livePushes(services.got).length, 1, "token rotation reconnecting from unavailable@10 must not swallow done/20@8");
    assert.ok(livePushes(services.got)[0]!.url.endsWith(tok2));
    assert.equal(apsOf(livePushes(services.got)[0]!).event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P2a: multi-agent pure-legacy done@3 + resumed@10 (and @3) sends end as on main", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345624", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    for (const [idx, resumedDelta] of [[1, 10], [2, 3]] as const) {
      const a1 = `chat:c-${("e" + idx).repeat(16)}`;
      const b1 = `chat:c-${("d" + (idx + 5)).repeat(16)}`;
      const tagA1 = createHash("sha256").update(id + "/" + a1).digest("hex");
      const tagB1 = createHash("sha256").update(id + "/" + b1).digest("hex");
      const base = now + idx * 20;
      const before = livePushes(services.got).length;
      assert.equal(
        (await register(h, aliceTokens, {
          kind: "liveactivity",
          revision: base + 1,
          workspace: id,
          registration: {
            group: crypto.randomUUID(),
            app: topic,
            token: `e${idx}`.repeat(32),
            expires: now + 600_000,
            rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: base, tag: tagA1, agents: { [tagA1]: "running", [tagB1]: "done" } }],
          },
        })).status,
        204,
      );
      assert.equal(
        (await notifyWhole(h, legacyStation, {
          notices: [notice(to, { session: a1, kind: "done", at: base + 3 })],
          dismiss: [{ to, session: a1, at: base + resumedDelta, resumed: true }],
        })).status,
        200,
      );
      assert.equal(livePushes(services.got).length, before + 1, `multi-agent pure-legacy done@3 + resumed@${resumedDelta} must send end as on main`);
      assert.equal(apsOf(livePushes(services.got)[before]!).event, "end");
    }
  } finally {
    await h.close();
  }
});

test("Live Activity turnOrder R3 P2b: multi-agent pure-legacy block@3 + resumed@8 sends update running@8 as on main", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const topic = "fail.still.iphone";
  const h = await harness({
    apns: JSON.stringify({ keyId: "LA22345626", teamId: "TEAM123456", key: await exportPKCS8(privateKey), topic }),
    push: services.answer,
  });
  try {
    const { id, legacyStation, aliceTokens } = await setupWorkspace(h);
    const now = h.now() * 1000;
    const to = ["alice@example.test"];

    const a2 = "chat:c-" + "e3".repeat(16);
    const b2 = "chat:c-" + "e4".repeat(16);
    const tagA2 = createHash("sha256").update(id + "/" + a2).digest("hex");
    const tagB2 = createHash("sha256").update(id + "/" + b2).digest("hex");
    assert.equal(
      (await register(h, aliceTokens, {
        kind: "liveactivity",
        revision: now + 11,
        workspace: id,
        registration: {
          group: crypto.randomUUID(),
          app: topic,
          token: "fc".repeat(32),
          expires: now + 600_000,
          rows: [{ id: crypto.randomUUID(), number: 1, phase: "running", since: now + 10, tag: tagA2, agents: { [tagA2]: "running", [tagB2]: "done" } }],
        },
      })).status,
      204,
    );
    assert.equal(
      (await notifyWhole(h, legacyStation, {
        notices: [notice(to, { session: a2, kind: "block", requestKind: "reply", at: now + 13 })],
        dismiss: [{ to, session: a2, at: now + 18, resumed: true }],
      })).status,
      200,
    );
    assert.equal(livePushes(services.got).length, 1, "multi-agent pure-legacy block@13 + resumed@18 must send update running@18 as on main");
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].phase, "running");
    assert.equal(apsOf(livePushes(services.got)[0]!)["content-state"].rows[0].since, now + 18);
  } finally {
    await h.close();
  }
});
