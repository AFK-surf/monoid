import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { harness } from "./harness.ts";
import { type Harness, notice, notifyWhole, pushServices, register, type Station, workspace } from "./_push-helpers.ts";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

interface SavedPhoneSnapshot {
  phase: string;
  since: number;
  agents?: Record<string, string>;
}

interface SavedRow {
  id: string;
  number: number;
  phase: string;
  since: number;
  tag: string;
  at: number;
  phone?: SavedPhoneSnapshot;
  agents?: Record<string, { phase: string; at: number }>;
}

interface SavedSnapshot {
  token: string;
  revision: number;
  rows: SavedRow[];
}

async function sendNotify(h: Harness, station: Station, value: Record<string, unknown>) {
  const response = await notifyWhole(h, station, value);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: 0 });
}

async function savedSnapshot(h: Harness): Promise<SavedSnapshot> {
  const dir = await h.object("DIRECTORY", "primary");
  const rows = await dir.sqlRows("SELECT snapshot FROM activity_push");
  assert.equal(rows.length, 1);
  return JSON.parse(rows[0].snapshot as string) as SavedSnapshot;
}

test("Live Activity: repeated token rotations keep a Station-pushed phase so later events and desktop resume still update the Lock Screen", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00001", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const session = "chat-rot-1";
    const row = { id: crypto.randomUUID(), number: 1, phase: "running", since: now, tag: sha256(`${id}/${station.id}/${session}`) };
    const group = crypto.randomUUID();
    const put = async (token: string, revision: number, rows = [row]) => {
      const response = await register(h, aliceTokens, "POST", {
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
    await sendNotify(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 5 })] });
    assert.equal(services.got.length, 1);

    // Two token rotations arrive while the app still holds its pre-push snapshot.
    await put(t1, now + 10);
    await put(t2, now + 20);
    const afterRotations = await savedSnapshot(h);
    assert.equal(afterRotations.token, t2);
    assert.equal(afterRotations.rows[0]?.phase, "approval");
    assert.equal(afterRotations.rows[0]?.at, now + 5);
    assert.deepEqual(afterRotations.rows[0]?.phone, { phase: "running", since: now });

    // A Station event timestamped between the two rotations must still apply (row.at was not bumped to now + 20).
    await sendNotify(h, station, { notices: [notice(to, { session, kind: "block", requestKind: "reply", at: now + 15 })] });
    assert.equal(services.got.length, 2, "Station event at now + 15 must not be dropped after two rotations");
    assert.ok(services.got[1]!.url.endsWith(t2));
    const replyBody = new TextDecoder().decode(services.got[1]!.body);
    assert.doesNotMatch(replyBody, /"phone"/, "internal phone snapshot must never reach APNs");
    assert.equal(JSON.parse(replyBody).aps["content-state"].rows[0].phase, "reply");

    // Rotate twice more without the app seeing the reply push, then answer on desktop.
    const t3 = "a3".repeat(32), t4 = "a4".repeat(32);
    await put(t3, now + 30);
    await put(t4, now + 40);
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session, at: now + 45, resumed: true }] });
    assert.equal(services.got.length, 3, "desktop resume must clear the pending wait on the Lock Screen");
    assert.ok(services.got[2]!.url.endsWith(t4));
    assert.equal(JSON.parse(new TextDecoder().decode(services.got[2]!.body)).aps["content-state"].rows[0].phase, "running");
    const afterResume = await savedSnapshot(h);
    assert.equal(afterResume.token, t4);
    assert.equal(afterResume.rows[0]?.phase, "running");
    assert.equal(afterResume.rows[0]?.at, now + 45);
  } finally {
    await h.close();
  }
});

test("Live Activity: repeated token rotations keep multi-agent completion beside a Station-pushed wait so the final agent still ends the group", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00002", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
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
      const response = await register(h, aliceTokens, "POST", {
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
    await sendNotify(h, station, { notices: [notice(to, { session: "first", kind: "done", at: now + 5 })] });
    await sendNotify(h, station, { notices: [notice(to, { session: "second", kind: "approve", at: now + 6 })] });
    assert.equal(services.got.length, 1);

    // Rotate twice while the phone still reports both agents running at `since: now`.
    await put(t1, now + 10);
    await put(t2, now + 20);
    const afterRotations = await savedSnapshot(h);
    assert.equal(afterRotations.rows[0]?.phase, "approval");
    assert.deepEqual(afterRotations.rows[0]?.phone, {
      phase: "running",
      since: now,
      agents: { [tag("first")]: "running", [tag("second")]: "running" },
    });
    assert.equal(afterRotations.rows[0]?.agents?.[tag("first")]?.phase, "done");
    assert.equal(afterRotations.rows[0]?.agents?.[tag("second")]?.phase, "approval");

    // Completing the second agent must end the Live Activity on the latest token.
    await sendNotify(h, station, { notices: [notice(to, { session: "second", kind: "done", at: now + 25 })] });
    assert.equal(services.got.length, 2, "first agent completion must survive repeated rotations");
    assert.ok(services.got[1]!.url.endsWith(t2));
    const aps = JSON.parse(new TextDecoder().decode(services.got[1]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: a newer phone reading still takes effect after a Station push, and legacy snapshots stay protected across rotations", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00003", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const session = "chat-rot-3";
    const rowId = crypto.randomUUID();
    const rowTag = sha256(`${id}/${station.id}/${session}`);
    const group = crypto.randomUUID();
    const put = async (token: string, revision: number, phase: string, since: number) => {
      const response = await register(h, aliceTokens, "POST", {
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

    // Simulate a legacy persisted snapshot from before `phone` existed: previous.at > old.revision without `phone`.
    await put(t0, now, "running", now);
    await sendNotify(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 5 })] });
    assert.equal(services.got.length, 1);
    const dir = await h.object("DIRECTORY", "primary");
    const [stored] = await dir.sqlRows("SELECT sub, sid, snapshot FROM activity_push");
    const legacy = JSON.parse(stored.snapshot as string);
    delete legacy.rows[0].phone;
    await dir.sqlRun("UPDATE activity_push SET snapshot = ? WHERE sub = ? AND sid = ?", JSON.stringify(legacy), stored.sub, stored.sid);

    // Two rotations on the legacy snapshot must still protect the Station-pushed approval.
    await put(t1, now + 10, "running", now);
    await put(t2, now + 20, "running", now);
    const afterLegacyRotations = await savedSnapshot(h);
    assert.equal(afterLegacyRotations.rows[0]?.phase, "approval");
    assert.deepEqual(afterLegacyRotations.rows[0]?.phone, { phase: "running", since: now });
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session, at: now + 22, resumed: true }] });
    assert.equal(services.got.length, 2, "legacy snapshot must keep approval across two rotations so resume pushes to t2");
    assert.ok(services.got[1]!.url.endsWith(t2));

    // Once the phone sends a genuinely newer reading (`since: now + 30`), cloud accepts it.
    await sendNotify(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 25 })] });
    assert.equal(services.got.length, 3);
    await put(t2, now + 30, "running", now + 30);
    const afterNewerPhone = await savedSnapshot(h);
    assert.equal(afterNewerPhone.rows[0]?.phase, "running");
    assert.equal(afterNewerPhone.rows[0]?.since, now + 30);
    assert.deepEqual(afterNewerPhone.rows[0]?.phone, { phase: "running", since: now + 30 });
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session, at: now + 32, resumed: true }] });
    assert.equal(services.got.length, 3, "phone already reported running at now + 30, so no redundant push");
    assert.equal((await savedSnapshot(h)).rows[0]?.at, now + 32);

    // After another Station push and a phone sync matching the pushed phase, an explicit phone phase change still applies.
    await sendNotify(h, station, { notices: [notice(to, { session, kind: "approve", at: now + 35 })] });
    assert.equal(services.got.length, 4);
    await put(t2, now + 40, "approval", now + 35);
    assert.deepEqual((await savedSnapshot(h)).rows[0]?.phone, { phase: "approval", since: now + 35 });
    await put(t2, now + 45, "running", now + 1);
    const afterPhoneTransition = await savedSnapshot(h);
    assert.equal(afterPhoneTransition.rows[0]?.phase, "running");
    assert.equal(afterPhoneTransition.rows[0]?.since, now + 1);
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session, at: now + 50, resumed: true }] });
    assert.equal(services.got.length, 4, "explicit phone transition after syncing approval was accepted");
    assert.equal((await savedSnapshot(h)).rows[0]?.at, now + 50);
  } finally {
    await h.close();
  }
});

test("Live Activity: same-token multi-agent update after a Station resume merges a restarted agent instead of ending early", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00004", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const token = "d0".repeat(32);
    const put = async (revision: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token,
          group,
          expires: now + 600_000,
          // Pion reports the earliest running agent's `since` (agent A started at `now - 100`).
          rows: [{ id: rowId, number: 1, phase: "running", since: now - 100, tag: tag("agentA"), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    await put(now, { [tag("agentA")]: "running", [tag("agentB")]: "running" });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "approve", at: now + 2 })] });
    assert.equal(services.got.length, 1);
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session: "agentB", at: now + 5, resumed: true }] });
    assert.equal(services.got.length, 2);
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 6 })] });
    assert.equal(services.got.length, 2);
    const afterBDone = await savedSnapshot(h);
    assert.equal(afterBDone.rows[0]?.phase, "running");
    assert.equal(afterBDone.rows[0]?.since, now + 5);
    assert.deepEqual(afterBDone.rows[0]?.phone, {
      phase: "running",
      since: now - 100,
      agents: { [tag("agentA")]: "running", [tag("agentB")]: "running" },
    });
    assert.equal(afterBDone.rows[0]?.agents?.[tag("agentB")]?.phase, "done");

    // Phone reports agentB done on the same token while agentA still holds the earliest `since`.
    await put(now + 10, { [tag("agentA")]: "running", [tag("agentB")]: "done" });
    const afterPhoneDone = await savedSnapshot(h);
    assert.deepEqual(afterPhoneDone.rows[0]?.phone, {
      phase: "running",
      since: now - 100,
      agents: { [tag("agentA")]: "running", [tag("agentB")]: "done" },
    });
    assert.equal(afterPhoneDone.rows[0]?.since, now - 100);
    assert.equal(afterPhoneDone.rows[0]?.agents?.[tag("agentB")]?.phase, "done");

    // Phone reports agentB running again on the same token (`since` is still agentA's `now - 100`).
    await put(now + 20, { [tag("agentA")]: "running", [tag("agentB")]: "running" });
    const afterPhoneRestart = await savedSnapshot(h);
    assert.equal(afterPhoneRestart.rows[0]?.agents?.[tag("agentA")]?.phase, "running");
    assert.equal(afterPhoneRestart.rows[0]?.agents?.[tag("agentB")]?.phase, "running");
    assert.equal(afterPhoneRestart.rows[0]?.agents?.[tag("agentB")]?.at, now + 20);

    // Agent A finishes at +30 while agent B is still running: Live Activity must stay active.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 30 })] });
    assert.equal(services.got.length, 2, "finishing agentA while restarted agentB is running must not end the Live Activity");
    const afterADone = await savedSnapshot(h);
    assert.equal(afterADone.rows.length, 1);
    assert.equal(afterADone.rows[0]?.phase, "running");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentA")]?.phase, "done");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentB")]?.phase, "running");

    // Agent B finishes at +40: now Cloud ends the Live Activity.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 3);
    const aps = JSON.parse(new TextDecoder().decode(services.got[2]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: same-token replay after removing another chat keeps completed agent done so the last agent ends the group", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00005", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const row1 = {
      id: crypto.randomUUID(),
      number: 1,
      phase: "running",
      since: now - 100,
      tag: tag("agentA"),
      agents: { [tag("agentA")]: "running", [tag("agentB")]: "running" },
    };
    const rowD = {
      id: crypto.randomUUID(),
      number: 2,
      phase: "running",
      since: now - 50,
      tag: tag("chatD"),
    };
    const group = crypto.randomUUID();
    const token = "e0".repeat(32);
    const put = async (revision: number, rows: unknown[]) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: { app: "fail.still.iphone", token, group, expires: now + 600_000, rows },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    await put(now, [row1, rowD]);
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "approve", at: now + 2 })] });
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session: "agentB", at: now + 5, resumed: true }] });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 6 })] });
    assert.equal(services.got.length, 2);

    // Phone has not seen agentB finish yet and unfollows chatD at +20 on the same token.
    await put(now + 20, [row1]);
    const afterUnfollow = await savedSnapshot(h);
    assert.equal(afterUnfollow.rows.length, 1);
    assert.equal(afterUnfollow.rows[0]?.agents?.[tag("agentA")]?.phase, "running");
    assert.equal(afterUnfollow.rows[0]?.agents?.[tag("agentB")]?.phase, "done");
    assert.equal(afterUnfollow.rows[0]?.agents?.[tag("agentB")]?.at, now + 6);

    // Finishing agentA at +30 must end the Live Activity instead of staying stuck running.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 30 })] });
    assert.equal(services.got.length, 3, "same-token replay after removing another chat must not resurrect agentB");
    const aps = JSON.parse(new TextDecoder().decode(services.got[2]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: second token rotation carrying fresh agent state keeps newly running agent active while preserving unupdated agents", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00006", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const t0 = "f0".repeat(32), t1 = "f1".repeat(32), t2 = "f2".repeat(32);
    const put = async (token: string, revision: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token,
          group,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now - 100, tag: tag("agentA"), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    // Initial state: agentA and agentB running, agentC done.
    await put(t0, now, { [tag("agentA")]: "running", [tag("agentB")]: "running", [tag("agentC")]: "done" });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "approve", at: now + 2 })] });
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session: "agentB", at: now + 5, resumed: true }] });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 6 })] });
    assert.equal(services.got.length, 2);

    // 1st token rotation replays the old pre-push snapshot.
    await put(t1, now + 10, { [tag("agentA")]: "running", [tag("agentB")]: "running", [tag("agentC")]: "done" });
    const afterRot1 = await savedSnapshot(h);
    assert.equal(afterRot1.token, t1);
    assert.equal(afterRot1.rows[0]?.agents?.[tag("agentB")]?.phase, "done");
    assert.equal(afterRot1.rows[0]?.agents?.[tag("agentC")]?.phase, "done");

    // Phone observes agentB=done and agentC=running (old-token registration fails), then 2nd rotation delivers it while agentA keeps since=now-100.
    await put(t2, now + 20, { [tag("agentA")]: "running", [tag("agentB")]: "done", [tag("agentC")]: "running" });
    const afterRot2 = await savedSnapshot(h);
    assert.equal(afterRot2.token, t2);
    assert.equal(afterRot2.rows[0]?.agents?.[tag("agentA")]?.phase, "running");
    assert.equal(afterRot2.rows[0]?.agents?.[tag("agentB")]?.phase, "done");
    assert.equal(afterRot2.rows[0]?.agents?.[tag("agentB")]?.at, now + 6);
    assert.equal(afterRot2.rows[0]?.agents?.[tag("agentC")]?.phase, "running");
    assert.equal(afterRot2.rows[0]?.agents?.[tag("agentC")]?.at, now + 20);

    // Agent A finishes at +30 while agent C is still running: Live Activity must stay active.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 30 })] });
    assert.equal(services.got.length, 2, "finishing agentA while agentC is running must not end the Live Activity");
    const afterADone = await savedSnapshot(h);
    assert.equal(afterADone.rows.length, 1);
    assert.equal(afterADone.rows[0]?.phase, "running");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentA")]?.phase, "done");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentC")]?.phase, "running");

    // Agent C finishes at +40: now Cloud ends the Live Activity on t2.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentC", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 3);
    assert.ok(services.got[2]!.url.endsWith(t2));
    const aps = JSON.parse(new TextDecoder().decode(services.got[2]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: out-of-order phone update after a newer Station agent completion still merges another agent without poisoning the saved phone snapshot", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00007", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const token = "11".repeat(32);
    const put = async (revision: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token,
          group,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since: now - 100, tag: tag("agentA"), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    // Start with A/B running, C done.
    await put(now, { [tag("agentA")]: "running", [tag("agentB")]: "running", [tag("agentC")]: "done" });

    // Station completes B at +12 before phone's +10 update (`C` running) arrives.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 12 })] });
    assert.equal(services.got.length, 0);

    // Out-of-order phone update at +10 reports C running while B is still running on the phone.
    await put(now + 10, { [tag("agentA")]: "running", [tag("agentB")]: "running", [tag("agentC")]: "running" });
    const afterOutOfOrder = await savedSnapshot(h);
    assert.equal(afterOutOfOrder.rows[0]?.phase, "running");
    assert.equal(afterOutOfOrder.rows[0]?.agents?.[tag("agentB")]?.phase, "done");
    assert.equal(afterOutOfOrder.rows[0]?.agents?.[tag("agentB")]?.at, now + 12);
    assert.equal(afterOutOfOrder.rows[0]?.agents?.[tag("agentC")]?.phase, "running");

    // At +20 phone reports B done and C running.
    await put(now + 20, { [tag("agentA")]: "running", [tag("agentB")]: "done", [tag("agentC")]: "running" });
    const afterSync = await savedSnapshot(h);
    assert.equal(afterSync.rows[0]?.phase, "running");
    assert.equal(afterSync.rows[0]?.agents?.[tag("agentB")]?.phase, "done");
    assert.equal(afterSync.rows[0]?.agents?.[tag("agentC")]?.phase, "running");

    // A finishes at +30 while C is still running: must NOT end early.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 30 })] });
    assert.equal(services.got.length, 0, "A finishing at +30 while C is running must not emit premature end");
    const afterADone = await savedSnapshot(h);
    assert.equal(afterADone.rows.length, 1);
    assert.equal(afterADone.rows[0]?.phase, "running");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentA")]?.phase, "done");
    assert.equal(afterADone.rows[0]?.agents?.[tag("agentC")]?.phase, "running");

    // C finishes at +40: now Cloud emits end and clears the row.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentC", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 1);
    const aps = JSON.parse(new TextDecoder().decode(services.got[0]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);

    // Even when C itself has a newer Station event (+55) that rejects a stale +50 phone update for C,
    // the rejected C=running is NOT saved into `phone`, so a later +60 C=running is adopted.
    const rowId2 = crypto.randomUUID();
    const group2 = crypto.randomUUID();
    const token2 = "12".repeat(32);
    const put2 = async (revision: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token: token2,
          group: group2,
          expires: now + 600_000,
          rows: [{ id: rowId2, number: 1, phase: "running", since: now - 100, tag: tag("xA"), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    await put2(now + 45, { [tag("xA")]: "running", [tag("xC")]: "done" });
    await sendNotify(h, station, { notices: [notice(to, { session: "xC", kind: "done", at: now + 55 })] });
    await put2(now + 50, { [tag("xA")]: "running", [tag("xC")]: "running" });
    const afterRejectedC = await savedSnapshot(h);
    assert.equal(afterRejectedC.rows[0]?.agents?.[tag("xC")]?.phase, "done");
    assert.equal(afterRejectedC.rows[0]?.phone?.agents?.[tag("xC")], "done", "rejected phone phase must not poison saved phone snapshot");
    await put2(now + 60, { [tag("xA")]: "running", [tag("xC")]: "running" });
    assert.equal((await savedSnapshot(h)).rows[0]?.agents?.[tag("xC")]?.phase, "running");
    await sendNotify(h, station, { notices: [notice(to, { session: "xA", kind: "done", at: now + 70 })] });
    assert.equal(services.got.length, 1);
    await sendNotify(h, station, { notices: [notice(to, { session: "xC", kind: "done", at: now + 80 })] });
    assert.equal(services.got.length, 2);
    assert.equal(JSON.parse(new TextDecoder().decode(services.got[1]!.body)).aps.event, "end");
  } finally {
    await h.close();
  }
});

test("Live Activity: sole running agent with since newer than its Station done timestamp is treated as a restart so later completion ends the group", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00008", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const token = "22".repeat(32);
    const put = async (revision: number, since: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token,
          group,
          expires: now + 600_000,
          rows: [{ id: rowId, number: 1, phase: "running", since, tag: tag("agentA"), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    // Start with A and B running; Station records B done at +6.
    await put(now, now - 100, { [tag("agentA")]: "running", [tag("agentB")]: "running" });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 6 })] });
    assert.equal(services.got.length, 0);

    // B restarts at +15 and A finishes at +19. At +20 phone missed B's intermediate done and reports A done, B running, since=+15.
    await put(now + 20, now + 15, { [tag("agentA")]: "done", [tag("agentB")]: "running" });
    const afterRestart = await savedSnapshot(h);
    assert.equal(afterRestart.rows.length, 1);
    assert.equal(afterRestart.rows[0]?.phase, "running");
    assert.equal(afterRestart.rows[0]?.since, now + 15);
    assert.equal(afterRestart.rows[0]?.agents?.[tag("agentA")]?.phase, "done");
    assert.equal(afterRestart.rows[0]?.agents?.[tag("agentB")]?.phase, "running");

    // Late A finish at +19 arrives while B is still running: must not end early.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 19 })] });
    assert.equal(services.got.length, 0);
    assert.equal((await savedSnapshot(h)).rows[0]?.phase, "running");

    // B finishes at +40: Cloud must emit end and clear the row.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 1, "B finishing at +40 must emit end instead of leaving the row stuck");
    const aps = JSON.parse(new TextDecoder().decode(services.got[0]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: interleaved phone and Station finishes emit end and clear the row instead of leaving a dead done row", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00009", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const token = "33".repeat(32);
    const put = async (groupId: string, pushToken: string, revision: number, rows: unknown[]) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: { app: "fail.still.iphone", token: pushToken, group: groupId, expires: now + 600_000, rows },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    // Start with A/B running.
    await put(group, token, now, [{
      id: rowId,
      number: 1,
      phase: "running",
      since: now - 100,
      tag: tag("agentA"),
      agents: { [tag("agentA")]: "running", [tag("agentB")]: "running" },
    }]);

    // Cloud receives Station B done at +20 before phone's +15 registration arrives.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 20 })] });
    assert.equal(services.got.length, 0);

    // Phone registration at +15 reports A done while still believing B is running (`since = -80`).
    await put(group, token, now + 15, [{
      id: rowId,
      number: 1,
      phase: "running",
      since: now - 80,
      tag: tag("agentA"),
      agents: { [tag("agentA")]: "done", [tag("agentB")]: "running" },
    }]);
    assert.equal(services.got.length, 1, "merging active row to all-done on registration must send end");
    assert.ok(services.got[0]!.url.endsWith(token));
    const endBody = new TextDecoder().decode(services.got[0]!.body);
    assert.doesNotMatch(endBody, /"phone"|"pushed"/);
    const aps = JSON.parse(endBody).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].version, now + 15);
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, [], "ended group must be tombstoned cleanly");

    // Delayed Station A done at +10 arrives after end: must not send a second push or resurrect rows.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentA", kind: "done", at: now + 10 })] });
    assert.equal(services.got.length, 1);
    assert.deepEqual((await savedSnapshot(h)).rows, []);

    // Multi-row group: interleaved finish on row 1 while row 2 is running sends update removing row 1.
    const group2 = crypto.randomUUID();
    const token2 = "34".repeat(32);
    const r1Id = crypto.randomUUID();
    const r2Id = crypto.randomUUID();
    const row2 = { id: r2Id, number: 2, phase: "running", since: now - 50, tag: tag("chatD") };
    await put(group2, token2, now + 25, [
      { id: r1Id, number: 1, phase: "running", since: now - 100, tag: tag("mA"), agents: { [tag("mA")]: "running", [tag("mB")]: "running" } },
      row2,
    ]);
    await sendNotify(h, station, { notices: [notice(to, { session: "mB", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 1);
    await put(group2, token2, now + 35, [
      { id: r1Id, number: 1, phase: "running", since: now - 80, tag: tag("mA"), agents: { [tag("mA")]: "done", [tag("mB")]: "running" } },
      row2,
    ]);
    assert.equal(services.got.length, 2, "finishing row 1 beside active row 2 must send an update removing row 1");
    const updateAps = JSON.parse(new TextDecoder().decode(services.got[1]!.body)).aps;
    assert.equal(updateAps.event, "update");
    assert.deepEqual(updateAps["content-state"].rows.map((r: { id: string }) => r.id), [r2Id]);
    assert.deepEqual((await savedSnapshot(h)).rows.map((r) => r.id), [r2Id]);

    await sendNotify(h, station, { notices: [notice(to, { session: "chatD", kind: "done", at: now + 50 })] });
    assert.equal(services.got.length, 3);
    assert.equal(JSON.parse(new TextDecoder().decode(services.got[2]!.body)).aps.event, "end");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});

test("Live Activity: restart after skipped finish with two running agents keeps both active while APNs-backfilled since does not resurrect done agents", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const services = pushServices();
  const h = await harness({
    apns: JSON.stringify({ keyId: "LAROT00010", teamId: "TEAM123456", key: await exportPKCS8(privateKey) }),
    push: services.answer,
  });
  try {
    const { id, station, aliceTokens } = await workspace(h);
    const now = h.now() * 1000;
    const tag = (agent: string) => sha256(`${id}/${station.id}/${agent}`);
    const rowId = crypto.randomUUID();
    const group = crypto.randomUUID();
    const token = "44".repeat(32);
    const put = async (groupId: string, pushToken: string, revision: number, rId: string, primary: string, since: number, agents: Record<string, string>) => {
      const response = await register(h, aliceTokens, "POST", {
        kind: "liveactivity",
        workspace: id,
        revision,
        registration: {
          app: "fail.still.iphone",
          token: pushToken,
          group: groupId,
          expires: now + 600_000,
          rows: [{ id: rId, number: 1, phase: "running", since, tag: tag(primary), agents }],
        },
      });
      assert.equal(response.status, 204);
    };
    const to = ["alice@example.test"];

    // Start with A/B running, C done. B finishes at +6 and restarts at +15; C starts at +16; A finishes at +19.
    await put(group, token, now, rowId, "agentA", now - 100, { [tag("agentA")]: "running", [tag("agentB")]: "running", [tag("agentC")]: "done" });
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 6 })] });
    assert.equal(services.got.length, 0);

    // Phone registration at +20 reports A done, B/C running, since = +15 (earliest active agent).
    await put(group, token, now + 20, rowId, "agentA", now + 15, { [tag("agentA")]: "done", [tag("agentB")]: "running", [tag("agentC")]: "running" });
    const afterRestart = await savedSnapshot(h);
    assert.equal(afterRestart.rows[0]?.phase, "running");
    assert.equal(afterRestart.rows[0]?.agents?.[tag("agentA")]?.phase, "done");
    assert.equal(afterRestart.rows[0]?.agents?.[tag("agentB")]?.phase, "running");
    assert.equal(afterRestart.rows[0]?.agents?.[tag("agentC")]?.phase, "running");

    // C finishes at +30 while B is still running: must NOT emit early end.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentC", kind: "done", at: now + 30 })] });
    assert.equal(services.got.length, 0, "C finishing at +30 while restarted B is still running must not end early");
    assert.equal((await savedSnapshot(h)).rows[0]?.agents?.[tag("agentB")]?.phase, "running");

    // B finishes at +40: now Cloud ends the Live Activity cleanly.
    await sendNotify(h, station, { notices: [notice(to, { session: "agentB", kind: "done", at: now + 40 })] });
    assert.equal(services.got.length, 1);
    const aps = JSON.parse(new TextDecoder().decode(services.got[0]!.body)).aps;
    assert.equal(aps.event, "end");
    assert.equal(aps["content-state"].rows[0].phase, "done");
    assert.deepEqual((await savedSnapshot(h)).rows, []);

    // Contrast: APNs-backfilled `since` newer than B's done timestamp must NOT resurrect B when agents are stale.
    const group2 = crypto.randomUUID();
    const rowId2 = crypto.randomUUID();
    const t0 = "55".repeat(32), t1 = "56".repeat(32);
    await put(group2, t0, now + 50, rowId2, "pA", now - 100, { [tag("pA")]: "running", [tag("pB")]: "running" });
    await sendNotify(h, station, { notices: [notice(to, { session: "pB", kind: "done", at: now + 56 })] });
    await sendNotify(h, station, { notices: [notice(to, { session: "pA", kind: "approve", at: now + 58 })] });
    await sendNotify(h, station, { notices: [], dismiss: [{ to, session: "pA", at: now + 60, resumed: true }] });
    assert.equal(services.got.length, 3);

    // Phone received APNs backfill (`since = now + 60`) without a fresh watch update, then rotates token with stale agents.
    await put(group2, t1, now + 62, rowId2, "pA", now + 60, { [tag("pA")]: "running", [tag("pB")]: "running" });
    const afterBackfill = await savedSnapshot(h);
    assert.equal(afterBackfill.rows[0]?.agents?.[tag("pB")]?.phase, "done", "APNs-backfilled since must not resurrect completed agent pB");

    // Completing pA at +70 must end the Live Activity on t1.
    await sendNotify(h, station, { notices: [notice(to, { session: "pA", kind: "done", at: now + 70 })] });
    assert.equal(services.got.length, 4);
    assert.ok(services.got[3]!.url.endsWith(t1));
    assert.equal(JSON.parse(new TextDecoder().decode(services.got[3]!.body)).aps.event, "end");
    assert.deepEqual((await savedSnapshot(h)).rows, []);
  } finally {
    await h.close();
  }
});
