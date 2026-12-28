import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ulid } from "ulid";
import { harness, type OutboundRequest, type PushAnswer } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";
import { FROM_BEFORE_LATE, LATE_NAMES } from "./late-indexes-fixture.ts";
import type { Tokens } from "../src/auth.ts";
import { generateHubSigningSeed } from "../src/grants.ts";

// Where devices' events sockets and stations' presence sockets are held (directory.ts `sockets`): on their own objects
// (account.ts, station.ts), told by the Directory after each change; the Directory's from before handed over to them at
// a deploy; and the way back (DIRECTORY_SOCKETS=primary) and forward again. Deterministic: h.settled is the barrier
// for what the Directory tells after a change answers, the retries' alarm goes off when a test says (test/worker.ts).

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Key = Awaited<ReturnType<typeof key>>;

/** A socket and what came on it: `take` what arrived since the last take (after the barrier, h.heard), `closed` its code. */
function received(h: Harness, ws: NonNullable<Awaited<ReturnType<Harness["fetch"]>>["webSocket"]>) {
  const got: any[] = [];
  let pong: (() => void) | null = null;
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code), { once: true }));
  ws.addEventListener("message", (event) => (event.data === "pong" ? pong?.() : got.push(JSON.parse(event.data as string))));
  ws.accept();
  const close = (code = 1000) => ws.close(code);
  /** What arrived before a pong to a ping sent now (without the barrier: only what was sent before the last answer). */
  const now = async (): Promise<any[]> => {
    await new Promise<void>((resolve) => {
      pong = resolve;
      ws.send("ping");
    });
    return got.splice(0);
  };
  return {
    closed,
    close,
    now,
    async take(): Promise<any[]> {
      await h.heard(ws);
      // (as whom it tells of what: what it says changed taken off, events.test.ts `bare`)
      return got.splice(0).map((e) => {
        if (typeof e !== "object" || e === null) return e;
        const { entry: _e, rev: _r, set: _s, unset: _u, put: _p, gone: _g, ...rest } = e;
        return rest;
      });
    },
  };
}

async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  return received(h, response.webSocket!);
}

async function connect(h: Harness, station: Key, version = "0.2.0", ts = h.now()) {
  const response = await h.fetch("/v1/stations/connect", {
    headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`), "x-stillfail-version": version },
  });
  assert.equal(response.status, 101);
  return received(h, response.webSocket!);
}

async function enroll(h: Harness, owner: ReturnType<Harness["as"]>, workspace: string, name: string) {
  const enrollment = (await (await owner("POST", `/v1/workspaces/${workspace}/enrollments`, { name })).json()) as any;
  const station = await key();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`) }),
  });
  assert.equal(response.status, 200);
  return station;
}

/** Alice's workspace with bob in it and a station, each signed in. */
async function setUp(h: Harness) {
  const tokens = { alice: await h.login("alice"), bob: await h.login("bob") };
  const alice = h.as(tokens.alice);
  const w = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["bob@example.test"] });
  const station = await enroll(h, alice, w, "willow");
  return { tokens, alice, w, station, bob: tokens.bob.subject };
}

const directory = (h: Harness) => h.object("DIRECTORY", "primary");
/** Where the sockets open from now on, as a deploy of DIRECTORY_SOCKETS would say (test/worker.ts). */
async function at(h: Harness, where: "objects" | "primary") {
  const answer = await h.fetch("/__test/sockets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ where }) });
  assert.equal(answer.status, 200);
}
const load = async (h: Harness) => (await directory(h)).adminLoad();

test("sockets are held on their objects, which a change in the Directory reaches; the Directory holds none", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station, bob } = await setUp(h);
    const device = await listen(h, tokens.bob.access_token);
    const presence = await connect(h, station);
    assert.equal((await presence.take())[0].type, "state");
    const held = await load(h);
    assert.deepEqual([held.held, held.live], [{ devices: 0, stations: 0 }, { accounts: 1, stations: 1 }]);

    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.equal((await presence.take()).at(-1).workspace_name, "House");
    // A revocation reaches the station before the change answers: no barrier, a pong right after the answer.
    assert.equal((await alice("PATCH", `/v1/workspaces/${w}/members/${bob}`, { role: "admin" })).status, 200);
    assert.ok((await presence.now()).some((f) => f.type === "revoke" && f.id === bob));
  } finally {
    await h.close();
  }
});

/** The Directory as from before its late indexes (src/directory/indexes.ts), started again by the release that brings them. */
async function fromBeforeLate(h: Harness) {
  await (await directory(h)).sqlBatch(FROM_BEFORE_LATE.map((sql) => [sql]));
  await (await directory(h)).evict().catch(() => {});
  const dir = await directory(h);
  /** Those there, in the order they were made. */
  const made = async () => ((await dir.sqlRows("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY rowid")) as { name: string }[]).map((r) => r.name).filter((name) => LATE_NAMES.includes(name));
  return {
    dir,
    made,
    /** The alarm gone off: what failed, when the next is set for, and those there then (`unset`: test/worker.ts `ring`). */
    async ring(unset?: string) {
      const { failed, next } = await dir.ring(unset);
      return [failed, next, await made()];
    },
    /** A minute on for them, each begun a minute earlier; and when the alarm for the next is due then. */
    minuteOn: () => dir.sqlRun("UPDATE migrations SET at = at - 60 WHERE name LIKE 'index:%'"),
    inAMinute: (h.now() + 60) * 1000,
  };
}

test("a member removed while a Directory from before is given its late indexes is out before the removal answers, at each of them", async () => {
  const h = await harness();
  try {
    const { alice, w, station, bob } = await setUp(h);
    const presence = await connect(h, station);
    await presence.take();
    const { dir, made, minuteOn, inAMinute } = await fromBeforeLate(h);
    assert.deepEqual([await made(), await dir.alarmAt()], [[], inAMinute], "none as it starts");
    for (const n of LATE_NAMES.keys()) {
      await minuteOn();
      const [told, { failed, next }] = await Promise.all([
        alice("DELETE", `/v1/workspaces/${w}/members/${bob}`).then(async (answer) => {
          assert.equal(answer.status, 200);
          return presence.now();
        }),
        dir.ring(),
      ]);
      assert.ok(told.some((f) => f.type === "revoke" && f.id === bob), `the ${n + 1}th`);
      assert.deepEqual([await made(), failed, next], [LATE_NAMES.slice(0, n + 1), null, n + 1 < LATE_NAMES.length ? inAMinute : null]);
      assert.equal((await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    }
  } finally {
    await h.close();
  }
});

test("a revocation that waits to be sent again goes before the next late index", async () => {
  const h = await harness();
  try {
    const { alice, w, station, bob } = await setUp(h);
    const presence = await connect(h, station);
    await presence.take();
    const { dir, made, minuteOn } = await fromBeforeLate(h);
    await dir.failTo(`station ${station.id}`);
    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${bob}`)).status, 200);
    await dir.failTo();
    await dir.sqlRun("UPDATE outbox SET next_at = 0");
    await minuteOn();
    await dir.holdSend(`station ${station.id}`);
    const ringing = dir.ring();
    await dir.sendHeld();
    assert.deepEqual(await made(), []);
    await dir.letSend();
    await ringing;
    assert.deepEqual(await made(), LATE_NAMES.slice(0, 1));
    assert.ok((await presence.now()).some((f) => f.type === "revoke" && f.id === bob));
  } finally {
    await h.close();
  }
});

const HUB = "https://hub.example.test";
/** A Hub that hears what it is asked at once and answers all of it only as the test says. */
function slowHub(answer: PushAnswer) {
  const asked: string[] = [];
  let hears!: () => void, answers!: () => void;
  const heard = new Promise<void>((resolve) => (hears = resolve));
  const said = new Promise<void>((resolve) => (answers = resolve));
  const push = async ({ url }: OutboundRequest) => {
    asked.push(url);
    hears();
    await said;
    return answer;
  };
  return { asked, heard, answers, push, config: ["INSERT INTO hub_config (id, url, mode, signing_seed, key_id, updated_at) VALUES (1, ?, 'allowlist', ?, 'k', 1)", `${HUB}/v1/hub/ws`, generateHubSigningSeed()] };
}

test("no late index is made while the Hub has yet to answer what it was told: each is told once, and the alarm waits for none", async () => {
  const hub = slowHub({ status: 200 });
  const h = await harness({ push: hub.push });
  try {
    const { dir, ring, minuteOn, inAMinute } = await fromBeforeLate(h);
    // (the last put off already, for five minutes: that one holds nothing up)
    const kicks: [string, number][] = [["ann", 0], ["bob", 0], ["cat", h.now() + 300]];
    await dir.sqlBatch([hub.config, ...kicks.map(([sub, next]) => ["INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, next_at, created_at, updated_at) VALUES (?, ?, 'before', '*', ?, 'pending', ?, 1, 1)", `${HUB}/v1/hub/kick`, sub, h.now(), next])]);
    await minuteOn();
    assert.deepEqual(await ring(), [null, inAMinute, []]);
    await hub.heard;
    assert.equal(hub.asked.length, 1, "told one, and yet to answer");
    hub.answers();
    await h.settled();
    assert.deepEqual([hub.asked, await dir.sqlRows("SELECT sub, tries FROM hub_kick_outbox WHERE state = 'pending'"), await dir.alarmAt()], [[`${HUB}/v1/hub/kick`, `${HUB}/v1/hub/kick`], [{ sub: "cat", tries: 0 }], inAMinute]);
    await minuteOn();
    assert.deepEqual(await ring(), [null, inAMinute, LATE_NAMES.slice(0, 1)]);
  } finally {
    await h.close();
  }
});

test("no late index is made while the Hub has yet to say its keys, which one of its requests waits for", async () => {
  const key = makeHubIdentityKey();
  const hub = slowHub({ status: 200, body: hubIdentityPayload([key]) });
  const h = await harness({ push: hub.push });
  try {
    const { dir, ring, minuteOn, inAMinute } = await fromBeforeLate(h);
    await dir.sqlBatch([hub.config]);
    await minuteOn();
    const body = "{}";
    const woken = dir.hubWakeTarget(signHubServiceJwt(key, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body, now: h.now() }), createHash("sha256").update(body).digest("base64url"), "before", "before");
    await hub.heard;
    assert.deepEqual(await ring(), [null, inAMinute, []]);
    hub.answers();
    assert.deepEqual([(await woken).error, hub.asked], ["station_not_member", [`${HUB}/.well-known/monoid-hub-identity`]], "its keys known, it is heard");
    await minuteOn();
    assert.deepEqual(await ring(), [null, inAMinute, LATE_NAMES.slice(0, 1)]);
  } finally {
    await h.close();
  }
});

test("an alarm that fails at what it does for others says so, makes no late index, and goes off again soon, each time later", async () => {
  const h = await harness();
  try {
    const { dir, ring, minuteOn, inAMinute } = await fromBeforeLate(h);
    await minuteOn();
    await dir.sqlRun("ALTER TABLE activity_push RENAME TO away");
    const failure = "Error: no such table: activity_push: SQLITE_ERROR";
    for (const seconds of [2, 4, 8, 16, 32, 60, 60]) assert.deepEqual(await ring(), [failure, (h.now() + seconds) * 1000, []]);
    // Not even the alarm can be set: what failed first is still what it says (and the platform, told so, tries again).
    assert.deepEqual(await ring("no alarm set (test)"), [failure, null, []]);
    // Put right, it goes on; and failing again, it is soon at first again.
    await dir.sqlRun("ALTER TABLE away RENAME TO activity_push");
    assert.deepEqual(await ring(), [null, inAMinute, LATE_NAMES.slice(0, 1)]);
    await dir.sqlRun("ALTER TABLE activity_push RENAME TO away");
    assert.deepEqual(await ring(), [failure, (h.now() + 2) * 1000, LATE_NAMES.slice(0, 1)]);
  } finally {
    await h.close();
  }
});

test("a delivery that fails is tried again and gets there; the answer of a revocation does not wait on it for ever", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station, bob } = await setUp(h);
    const device = await listen(h, tokens.alice.access_token);
    const presence = await connect(h, station);
    await presence.take();
    const dir = await directory(h);
    const alicesSub = tokens.alice.subject;
    await dir.failTo(`station ${station.id}`, `account ${alicesSub}`);

    // Removing bob: the station's revocation fails once, and the change answers all the same.
    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${bob}`)).status, 200);
    assert.deepEqual(await device.take(), [], "not told yet");
    assert.deepEqual(await presence.take(), []);
    const waiting = (await dir.waiting()) as { kind: string; key: string; tries: number }[];
    assert.deepEqual([...new Set(waiting.map((r) => `${r.kind} ${r.key} ${r.tries}`))].sort(), [`account ${alicesSub} 1`, `station ${station.id} 1`]);

    // Still down when tried again: waits longer, nothing lost.
    await dir.retry();
    assert.ok(((await dir.waiting()) as { tries: number }[]).every((r) => r.tries === 2));
    await dir.failTo();
    await dir.retry();
    assert.deepEqual(await dir.waiting(), []);
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    const frames = await presence.take();
    assert.ok(frames.some((f) => f.type === "revoke" && f.id === bob), "the revocation");
    // Tried again, it reads its whole state too: everything revoked, as it is now.
    assert.ok(frames.some((f) => f.type === "state" && f.revocations.some((r: any) => r.id === bob)));
  } finally {
    await h.close();
  }
});

test("what failed before goes with what is new, in order: an account let in and then not, with the first not heard, is not let in", async () => {
  const h = await harness();
  try {
    const { tokens, bob } = await setUp(h);
    const admin = h.as(tokens.alice, "admin");
    const dir = await directory(h);
    await dir.failTo(`account ${bob}`);
    await admin("POST", `/v1/admin/users/${bob}/beta`, { on: true });
    await h.settled();
    assert.equal(((await dir.waiting()) as unknown[]).length, 1);
    await dir.failTo();
    await admin("POST", `/v1/admin/users/${bob}/beta`, { on: false });
    await h.settled();
    assert.deepEqual(await dir.waiting(), [], "both went, the earlier first");
    await dir.retry();
    assert.equal((await h.as(tokens.bob, "beta")("GET", "/v1/me")).status, 403);
  } finally {
    await h.close();
  }
});

test("a change told while a socket opens, the Directory's answer still on its way, reaches that socket, which is told from then on", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station, bob } = await setUp(h);
    const carol = await h.login("carol");
    await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["carol@example.test"] });

    const account = await h.object("ACCOUNTS", bob);
    await account.holdOpening();
    const opening = listen(h, tokens.bob.access_token);
    await account.openingHeld();
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    await h.settled();
    await account.letOpen();
    const device = await opening;
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "Hut" });
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }], "still counted as holding a socket");

    // A station's: a member removed as it connects is revoked on the socket that opens, and in its state.
    const object = await h.object("STATIONS", station.id);
    await object.holdOpening();
    const connecting = connect(h, station);
    await object.openingHeld();
    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${carol.subject}`)).status, 200);
    await h.settled();
    await object.letOpen();
    const presence = await connecting;
    const frames = await presence.take();
    assert.ok(frames.some((f) => f.type === "revoke" && f.id === carol.subject), "the revocation");
    assert.ok(frames.at(-1).type === "state" && frames.at(-1).revocations.some((r: any) => r.id === carol.subject), "its state as it is now");
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "Home" });
    assert.equal((await presence.take()).at(-1).workspace_name, "Home", "still counted as holding a socket");
  } finally {
    await h.close();
  }
});

test("a change told while a station signs its opening relay token reaches that socket and keeps it live", async () => {
  const h = await harness();
  try {
    const { alice, w, station } = await setUp(h);
    const carol = await h.login("carol");
    await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["carol@example.test"] });

    const object = await h.object("STATIONS", station.id);
    await object.holdRelayToken();
    const connecting = connect(h, station);
    await object.relayTokenHeld();

    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/members/${carol.subject}`)).status, 200);
    await h.settled();
    await object.letRelayToken();

    const presence = await connecting;
    const frames = await presence.take();
    assert.ok(frames.some((f) => f.type === "revoke" && f.id === carol.subject), "the revocation");
    assert.ok(frames.at(-1).type === "state" && frames.at(-1).revocations.some((r: any) => r.id === carol.subject), "its state as it is now");
    assert.equal((await load(h)).live.stations, 1, "station stays in Directory live table");

    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.equal((await presence.take()).at(-1)?.workspace_name, "House", "subsequent updates still reach the socket");
  } finally {
    await h.close();
  }
});

test("a failed opening relay token clears pending opening state and stops counting the station as live", async () => {
  const h = await harness();
  try {
    const { alice, w, station } = await setUp(h);
    const dir = await directory(h);
    const object = await h.object("STATIONS", station.id);

    await object.holdRelayToken();
    const ts = h.now();
    const connecting = h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": station.id,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
        "x-stillfail-version": "0.2.0",
      },
    });
    await object.relayTokenHeld();

    await dir.modelsMade("etag-failed-open");
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    await h.settled();
    assert.equal((await load(h)).live.stations, 1, "station stays live while opening is in flight");

    await object.letRelayToken(true);
    assert.equal((await connecting).status, 500);
    assert.equal((await load(h)).live.stations, 0, "failed opening immediately clears Directory live entry without waiting for a delivery");

    await alice("PATCH", `/v1/workspaces/${w}`, { name: "Hut" });
    await h.settled();
    assert.equal((await load(h)).live.stations, 0, "failed opening stops reporting station as live");

    const presence = await connect(h, station, "0.2.0", ts + 1);
    const frames = await presence.take();
    assert.deepEqual(frames.map((f) => f.type), ["state", "relay_token", "membership"]);
    assert.equal(frames[0].workspace_name, "Hut");
  } finally {
    await h.close();
  }
});

test("a failed reconnect that bumped Directory gen keeps the existing socket able to clear live on close", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });
  const { station } = await setUp(h);
  const dir = await directory(h);
  const object = await h.object("STATIONS", station.id);

  const first = await connect(h, station, "0.2.0");
  await first.take();
  assert.equal((await load(h)).live.stations, 1);
  const openingsBefore = await dir.openings();

  // Reconnect with a new version bumps Directory live.gen via stationConnected, then fails in relayToken.
  await object.holdRelayToken();
  const ts = h.now() + 1;
  const failing = h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
      "x-stillfail-version": "0.3.0",
    },
  });
  await object.relayTokenHeld();
  assert.equal(await dir.openings(), openingsBefore + 1, "reconnect bumped Directory gen");

  await object.letRelayToken(true);
  assert.equal((await failing).status, 500);
  assert.equal((await load(h)).live.stations, 1, "original socket is still open so station stays live");

  // When the original socket closes cleanly, it must release the bumped Directory gen rather than stranding live=1.
  first.close();
  assert.equal(await first.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0, "closing the original socket clears the bumped Directory live entry");
});

test("interleaved A/B/C reconnects re-register C after A adopts B's gen and closes cleanly", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });
  const { alice, w, station } = await setUp(h);
  const dir = await directory(h);
  const object = await h.object("STATIONS", station.id);
  const openingsBefore = await dir.openings();

  // 1. A reads state (gen = 1) and pauses in relayToken(station).
  const holdA = await object.holdOneRelayToken();
  const connA = connect(h, station, "0.2.0", h.now());
  await object.relayTokenOneHeld(holdA);
  assert.equal(await dir.openings(), openingsBefore + 1, "A registered gen 1");

  // 2. B reads state (gen = 2), finishes signing, and opens.
  const wsB = await connect(h, station, "0.2.0", h.now() + 1);
  await wsB.take();
  assert.equal(await dir.openings(), openingsBefore + 2, "B registered gen 2");
  assert.equal((await load(h)).live.stations, 1);

  // 3. C reads state while B is open (same version/caps reuses gen = 2) and pauses in relayToken(station).
  const holdC = await object.holdOneRelayToken();
  const connC = connect(h, station, "0.2.0", h.now() + 2);
  await object.relayTokenOneHeld(holdC);
  assert.equal(await dir.openings(), openingsBefore + 2, "C reused B's gen 2");

  // 4. A resumes, adopts gen 2 from B, replaces B, and closes cleanly (deleting Directory live row for gen 2).
  await object.letRelayTokenOne(holdA);
  const wsA = await connA;
  assert.equal(await wsB.closed, 4000, "A replaced B");
  await wsA.take();
  wsA.close();
  assert.equal(await wsA.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0, "A closing cleanly released gen 2");

  // 5. C resumes signing: its reused gen 2 was already released, so it must re-register with Directory before returning 101.
  await object.letRelayTokenOne(holdC);
  const wsC = await connC;
  assert.equal((await wsC.take())[0].type, "state");
  assert.equal(await dir.openings(), openingsBefore + 3, "C re-registered a fresh Directory gen");
  assert.equal((await load(h)).live.stations, 1, "Directory has a live row for C");

  // Subsequent workspace updates must reach C, and closing C cleanly must empty Directory live.
  await alice("PATCH", `/v1/workspaces/${w}`, { name: "C-Live" });
  assert.equal((await wsC.take()).at(-1).workspace_name, "C-Live");
  wsC.close();
  assert.equal(await wsC.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0, "closing C clears its re-registered Directory live row");
});

test("what an object keeps is told whether or not it holds a socket: a station let go stops being one, a test channel let in", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station, bob } = await setUp(h);
    const object = await h.object("STATIONS", station.id);
    assert.equal(await object.isStation(station.id), true);
    // No socket: told all the same, before the removal answers.
    assert.equal((await alice("DELETE", `/v1/workspaces/${w}/stations/${station.id}`)).status, 200);
    assert.equal(await object.isStation(station.id), false);

    const bobBeta = h.as(tokens.bob, "beta");
    assert.equal((await bobBeta("GET", "/v1/me")).status, 403);
    await h.as(tokens.alice, "admin")("POST", `/v1/admin/users/${bob}/beta`, { on: true });
    await h.settled();
    assert.equal((await bobBeta("GET", "/v1/me")).status, 200);
    await h.as(tokens.alice, "admin")("POST", `/v1/admin/users/${bob}/beta`, { on: false });
    await h.settled();
    assert.equal((await bobBeta("GET", "/v1/me")).status, 403);
  } finally {
    await h.close();
  }
});

test("sockets held on the Directory at a deploy are handed over to their objects, and work after reconnecting; an old Worker's is turned away", async () => {
  const h = await harness();
  try {
    await at(h, "primary");
    const { tokens, alice, w, station } = await setUp(h);
    const device = await listen(h, tokens.bob.access_token);
    const presence = await connect(h, station);
    await presence.take();
    assert.deepEqual((await load(h)).held, { devices: 1, stations: 1 }, "as before their objects");

    // The deploy: the new Worker routes them to their objects, and the Directory, started again, lets its own go.
    await at(h, "objects");
    await (await directory(h)).handOffNow();
    assert.equal(await device.closed, 1012);
    assert.equal(await presence.closed, 1012);
    // A socket an old Worker still opens on the Directory as it is replaced: tried again, it lands on its object.
    assert.equal((await (await directory(h)).fetch("https://directory/events", { headers: { upgrade: "websocket", "x-stillfail-sub": "x" } })).status, 503);

    const again = { device: await listen(h, tokens.bob.access_token), presence: await connect(h, station) };
    assert.equal((await again.presence.take())[0].workspace_name, "Home");
    assert.deepEqual((await load(h)).held, { devices: 0, stations: 0 });
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.deepEqual(await again.device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.equal((await again.presence.take()).at(-1).workspace_name, "House");
  } finally {
    await h.close();
  }
});

test("rolled back (DIRECTORY_SOCKETS=primary) the sockets go back to the Directory and work there; forward again, back to their objects", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station } = await setUp(h);
    let device = await listen(h, tokens.bob.access_token);
    let presence = await connect(h, station);
    await presence.take();

    // Back: the objects, started again by the deploy, let their sockets go; they reconnect onto the Directory.
    await at(h, "primary");
    await (await h.object("ACCOUNTS", tokens.bob.subject)).handBackNow();
    await (await h.object("STATIONS", station.id)).handBackNow();
    assert.equal(await device.closed, 1012);
    assert.equal(await presence.closed, 1012);
    device = await listen(h, tokens.bob.access_token);
    presence = await connect(h, station);
    await presence.take();
    assert.deepEqual((await load(h)).held, { devices: 1, stations: 1 });
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.equal((await presence.take()).at(-1).workspace_name, "House");

    // Forward again.
    await at(h, "objects");
    await (await directory(h)).handOffNow();
    assert.equal(await device.closed, 1012);
    assert.equal(await presence.closed, 1012);
    device = await listen(h, tokens.bob.access_token);
    presence = await connect(h, station);
    await presence.take();
    assert.deepEqual((await load(h)).held, { devices: 0, stations: 0 });
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "Hut" });
    assert.deepEqual(await device.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.equal((await presence.take()).at(-1).workspace_name, "Hut");
  } finally {
    await h.close();
  }
});

test("the Directory counts its calls by what they serve, without writing on a read, and the console reads them", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w } = await setUp(h);
    for (let i = 0; i < 3; i++) await alice("GET", `/v1/workspaces/${w}`);
    const relays = (await (await h.as(tokens.alice, "admin")("GET", "/v1/admin/relays")).json()) as any;
    const { calls, held, bytes, waiting } = relays.directory;
    const sum = (family: string) => (calls.families[family] ?? []).reduce((a: number, b: number) => a + b, 0);
    assert.equal(calls.step, 3600);
    assert.equal(calls.families.workspaces.length, 7 * 24);
    // Three reads, the members added and the enrollment made in setUp, each once (what they answer with is not counted again).
    assert.equal(sum("workspaces"), 6);
    assert.ok(sum("signin") >= 4, "two sign-ins");
    assert.ok(sum("admin") >= 1);
    assert.deepEqual(held, { devices: 0, stations: 0 });
    assert.equal(waiting, 0);
    assert.ok(bytes > 0);
  } finally {
    await h.close();
  }
});

test("state frames carry workspace_emoji and workspace_icon for home and joined workspaces, omitting unset keys and pushing updates", async () => {
  const h = await harness();
  try {
    const { alice, w, station } = await setUp(h);
    const second = ((await (await alice("POST", "/v1/workspaces", { name: "Lab" })).json()) as any).id as string;
    const joinEnrollment = (await (await alice("POST", `/v1/workspaces/${second}/enrollments`, { name: "willow-lab" })).json()) as any;
    const joinedRes = await h.fetch("/v1/stations/join", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: joinEnrollment.token,
        station: station.id,
        signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${joinEnrollment.token}:${station.id}`),
      }),
    });
    assert.equal(joinedRes.status, 200);

    const presence = await connect(h, station);
    const initial = (await presence.take()).find((f) => f.type === "state");
    assert.equal("workspace_emoji" in initial, false);
    assert.equal("workspace_icon" in initial, false);
    assert.equal(initial.workspaces.length, 1);
    assert.equal("workspace_emoji" in initial.workspaces[0], false);
    assert.equal("workspace_icon" in initial.workspaces[0], false);

    assert.equal((await alice("PATCH", `/v1/workspaces/${w}`, { emoji: "🚀", icon: "glyph:rocket" })).status, 200);
    const homeUpdated = (await presence.take()).filter((f) => f.type === "state").at(-1);
    assert.equal(homeUpdated.workspace_emoji, "🚀");
    assert.equal(homeUpdated.workspace_icon, "glyph:rocket");

    assert.equal((await alice("PATCH", `/v1/workspaces/${second}`, { emoji: "🧪", icon: "glyph:beaker:blue" })).status, 200);
    const joinedUpdated = (await presence.take()).filter((f) => f.type === "state").at(-1);
    assert.equal(joinedUpdated.workspaces[0].workspace_emoji, "🧪");
    assert.equal(joinedUpdated.workspaces[0].workspace_icon, "glyph:beaker:blue");

    assert.equal((await alice("PATCH", `/v1/workspaces/${w}`, { emoji: "", icon: null })).status, 200);
    const homeCleared = (await presence.take()).filter((f) => f.type === "state").at(-1);
    assert.equal("workspace_emoji" in homeCleared, false);
    assert.equal("workspace_icon" in homeCleared, false);
    assert.equal(homeCleared.workspaces[0].workspace_emoji, "🧪");
    assert.equal(homeCleared.workspaces[0].workspace_icon, "glyph:beaker:blue");

    assert.equal((await alice("PATCH", `/v1/workspaces/${second}`, { emoji: null, icon: "" })).status, 200);
    const joinedCleared = (await presence.take()).filter((f) => f.type === "state").at(-1);
    assert.equal("workspace_emoji" in joinedCleared.workspaces[0], false);
    assert.equal("workspace_icon" in joinedCleared.workspaces[0], false);
  } finally {
    await h.close();
  }
});

/** The cloud's clock (its Worker's and objects'), put forward; what it says now. */
async function later(h: Harness, seconds: number): Promise<number> {
  const answer = await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });
  assert.equal(answer.status, 200);
  return ((await answer.json()) as { now: number }).now;
}

/** A session's tokens refreshed (its access token's five minutes gone by the clock put forward, a sign-in's too). */
async function refreshed(h: Harness, tokens: Tokens): Promise<Tokens> {
  const answer = await h.fetch("/v1/auth/refresh", { method: "POST", headers: { authorization: `Bearer ${tokens.refresh_token}`, "content-type": "application/json" }, body: JSON.stringify({ request_id: ulid() }) });
  assert.equal(answer.status, 200);
  return (await answer.json()) as Tokens;
}

test("the cron's minute keeps the Directory's counts at most every ten minutes, the console reading them at once; its hint is kept in no outbox", async () => {
  const h = await harness();
  try {
    const { tokens } = await setUp(h);
    const device = await listen(h, tokens.alice.access_token);
    const dir = await directory(h);
    const stations = async () => ((await dir.keptCalls()) as Record<string, number>).stations ?? 0;
    await dir.isStation("nobody");
    await dir.failTo(`account ${tokens.alice.subject}`);
    await dir.tellAdmins({ type: "relays" });
    await h.settled();
    const first = await stations();
    assert.ok(first >= 1, "kept the first time");
    assert.deepEqual(await dir.waiting(), [], "the hint that failed waits nowhere");
    assert.deepEqual(await device.take(), []);

    // A minute later and five: not kept again, but the console's read keeps them.
    await dir.failTo();
    await dir.isStation("nobody");
    await later(h, 60);
    await dir.tellAdmins({ type: "relays" });
    assert.deepEqual(await device.take(), [{ type: "relays" }]);
    await later(h, 240);
    await dir.tellAdmins({ type: "relays" });
    assert.equal(await stations(), first, "the minute wrote nothing");
    await load(h);
    assert.equal(await stations(), first + 1, "the console reads what was counted");

    // Ten minutes after it was last kept, the minute keeps them again.
    await dir.isStation("nobody");
    await later(h, 599);
    await dir.tellAdmins({ type: "relays" });
    assert.equal(await stations(), first + 1);
    await later(h, 1);
    await dir.tellAdmins({ type: "relays" });
    assert.equal(await stations(), first + 2);
    assert.deepEqual(await dir.waiting(), []);
  } finally {
    await h.close();
  }
});

test("a release reaches every device and station once, kept in no outbox; a new models catalog and a workspace's change still are, and are tried again", async () => {
  const h = await harness();
  try {
    const { tokens, station } = await setUp(h);
    const device = await listen(h, tokens.bob.access_token);
    const presence = await connect(h, station);
    await presence.take();
    const dir = await directory(h);

    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    await dir.modelsMade("etag-1");
    assert.deepEqual(await device.take(), [{ type: "release" }]);
    assert.deepEqual(await presence.take(), [{ type: "release" }, { type: "models", etag: "etag-1" }]);
    assert.deepEqual(await dir.waiting(), []);

    // Their objects out of reach: the release is not kept to be tried again.
    await dir.failTo(`account ${tokens.bob.subject}`, `station ${station.id}`);
    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    await h.settled();
    assert.deepEqual(await dir.waiting(), []);
    assert.deepEqual(await device.take(), []);
    assert.deepEqual(await presence.take(), []);
    assert.deepEqual((await load(h)).live, { accounts: 1, stations: 1 }, "still told what comes next");

    // The models' catalog (a station reads it only when told, and the same etag is not told again) and the relays'
    // list changed (every workspace read again) wait to be tried again, and get there.
    await dir.modelsMade("etag-2");
    await dir.tellAll({ type: "workspaces" }, null);
    await h.settled();
    assert.deepEqual([...new Set(((await dir.waiting()) as { kind: string; key: string }[]).map((r) => `${r.kind} ${r.key}`))].sort(), [`account ${tokens.bob.subject}`, `station ${station.id}`]);
    await dir.failTo();
    await dir.retry();
    assert.deepEqual(await dir.waiting(), []);
    assert.deepEqual(await device.take(), [{ type: "workspaces" }]);
    assert.deepEqual((await presence.take()).filter((f) => f.type !== "state"), [{ type: "models", etag: "etag-2" }]);
    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    assert.deepEqual(await device.take(), [{ type: "release" }]);
    assert.deepEqual(await presence.take(), [{ type: "release" }]);
  } finally {
    await h.close();
  }
});

test("a device opening another events socket while one is open is noted once an hour; sockets opening together are noted once", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, bob } = await setUp(h);
    const dir = await directory(h);
    const account = await h.object("ACCOUNTS", bob);
    const before = await dir.openings();
    const first = await listen(h, tokens.bob.access_token);
    assert.equal(await dir.openings(), before + 1);
    const seen = (await dir.seenOf("account", bob)).last_seen;

    // A second tab, a minute later (its access token still good): the Directory tells this object already.
    await later(h, 60);
    const second = await listen(h, tokens.bob.access_token);
    assert.equal(await dir.openings(), before + 1, "not noted again");
    assert.equal((await dir.seenOf("account", bob)).last_seen, seen);
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.deepEqual(await first.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.deepEqual(await second.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);

    // All closed (one after the other, each its close handled as it is told): the next is noted again.
    first.close();
    assert.equal(await first.closed, 1000);
    second.close();
    assert.equal(await second.closed, 1000);
    const fresh = await h.login("bob");
    // Two opening together, the Directory's answer late: noted once, both told from then on.
    await account.holdOpening();
    const one = listen(h, fresh.access_token);
    await account.openingHeld();
    const two = listen(h, fresh.access_token);
    await account.asked(4); // (the two before, and these two: the second waits on the first's noting)
    await account.letOpen();
    const [a, b] = await Promise.all([one, two]);
    assert.equal(await dir.openings(), before + 2, "noted once for both");
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "Hut" });
    assert.deepEqual(await a.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);
    assert.deepEqual(await b.take(), [{ type: "workspaces" }, { type: "workspace", id: w }]);

    // An hour on, with them still open: noted again (the console's last seen).
    await later(h, 3600);
    await listen(h, (await refreshed(h, fresh)).access_token);
    assert.equal(await dir.openings(), before + 3);
  } finally {
    await h.close();
  }
});

test("a station's socket replacing one still open, of the same version within five minutes, only reads its state; else it is noted", async () => {
  const h = await harness();
  try {
    const { tokens, alice, w, station } = await setUp(h);
    const dir = await directory(h);
    const object = await h.object("STATIONS", station.id);
    const before = await dir.openings();
    const first = await connect(h, station);
    assert.equal((await first.take())[0].type, "state");
    assert.equal(await dir.openings(), before + 1);
    const seen = await dir.seenOf("station", station.id);
    const seenNow = async () => {
      const row = await dir.seenOf("station", station.id);
      return [row.last_seen, row.version];
    };

    // The network blipped: it reconnects as the old socket is still open.
    const minute = await later(h, 60);
    const second = await connect(h, station, "0.2.0", minute);
    assert.equal(await first.closed, 4000, "the one it gave up on is replaced");
    assert.equal((await second.take())[0].type, "state");
    assert.equal(await dir.openings(), before + 1, "not noted again");
    assert.deepEqual(await seenNow(), [seen.last_seen, "0.2.0"], "nothing written of it");
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.equal((await second.take()).at(-1).workspace_name, "House", "still told, on the socket's gen");

    // A new version: noted, its version with it.
    const third = await connect(h, station, "0.3.0", minute);
    assert.equal(await second.closed, 4000);
    await third.take();
    assert.equal(await dir.openings(), before + 2);
    assert.equal((await dir.seenOf("station", station.id))!.version, "0.3.0");

    // Five minutes on: noted again.
    const now = await later(h, 300);
    const fourth = await connect(h, station, "0.3.0", now);
    assert.equal(await third.closed, 4000);
    await fourth.take();
    assert.equal(await dir.openings(), before + 3);

    // Its socket gone first: the next is noted, and told from then on.
    fourth.close();
    assert.equal(await fourth.closed, 1000);
    await object.left();
    assert.deepEqual((await load(h)).live.stations, 0);
    const fifth = await connect(h, station, "0.3.0", now);
    await fifth.take();
    assert.equal(await dir.openings(), before + 4);
    // (refreshed: its first access token is past its five minutes)
    await h.as(await refreshed(h, tokens.alice))("PATCH", `/v1/workspaces/${w}`, { name: "Hut" });
    assert.equal((await fifth.take()).at(-1).workspace_name, "Hut");
  } finally {
    await h.close();
  }
});

test("a station's socket replacing one that closes while its state is read is noted after all, and told from then on", async () => {
  const h = await harness();
  try {
    const { alice, w, station } = await setUp(h);
    const dir = await directory(h);
    const object = await h.object("STATIONS", station.id);
    const before = await dir.openings();
    const first = await connect(h, station);
    await first.take();
    assert.equal(await dir.openings(), before + 1);

    // A reconnect of the same version reads the state, held; the old socket closes meanwhile (out of `live`).
    const minute = await later(h, 60);
    await object.holdState();
    const connecting = connect(h, station, "0.2.0", minute);
    await object.stateHeld();
    first.close();
    assert.equal(await first.closed, 1000);
    await object.left();
    assert.equal((await load(h)).live.stations, 0);
    await object.letState();
    const second = await connecting;
    assert.equal((await second.take())[0].type, "state");
    assert.equal(await dir.openings(), before + 2, "noted, its gen a new one");
    assert.equal((await load(h)).live.stations, 1);
    await alice("PATCH", `/v1/workspaces/${w}`, { name: "House" });
    assert.equal((await second.take()).at(-1).workspace_name, "House");
  } finally {
    await h.close();
  }
});

test("a frame-only delivery while a station socket opens sends the frame without a duplicate state frame", async () => {
  const h = await harness();
  try {
    const { station } = await setUp(h);
    const dir = await directory(h);
    const object = await h.object("STATIONS", station.id);
    await object.holdOpening();
    const connecting = connect(h, station);
    await object.openingHeld();
    await dir.modelsMade("etag-meanwhile");
    await h.settled();
    await object.letOpen();
    const presence = await connecting;
    const frames = await presence.take();
    assert.deepEqual(frames.map((f) => f.type), ["state", "relay_token", "membership", "models"]);
    assert.equal(frames[3].etag, "etag-meanwhile");

    // A follow-up reconnect must not replay the drained frame.
    const next = await connect(h, station, "0.2.0", h.now() + 1);
    assert.equal(await presence.closed, 4000);
    assert.deepEqual((await next.take()).map((f) => f.type), ["state", "relay_token", "membership"]);
  } finally {
    await h.close();
  }
});

test("outbox retry and drain handle more than 100 queued rows without exceeding SQLite bind limits", async () => {
  const h = await harness();
  try {
    const { tokens, bob } = await setUp(h);
    const admin = h.as(tokens.alice, "admin");
    const dir = await directory(h);
    await dir.failTo(`account ${bob}`);
    for (let i = 0; i < 105; i++) {
      assert.equal((await admin("POST", `/v1/admin/users/${bob}/beta`, { on: i % 2 === 0 })).status, 200);
    }
    await h.settled();
    const queued = (await dir.waiting()) as { tries: number }[];
    assert.equal(queued.length, 105);
    const beforeMaxTries = queued.reduce((max, r) => Math.max(max, r.tries), 0);

    // Retrying while still failing updates all 105 rows without exceeding SQLite variable limits.
    await dir.retry();
    const afterRetry = (await dir.waiting()) as { tries: number }[];
    assert.equal(afterRetry.length, 105);
    assert.ok(afterRetry.every((r) => r.tries === beforeMaxTries + 1));

    // Recovering drains all 105 rows and delivers the final beta state.
    await dir.failTo();
    await dir.retry();
    assert.deepEqual(await dir.waiting(), []);
    assert.equal((await h.as(tokens.bob, "beta")("GET", "/v1/me")).status, 200);
  } finally {
    await h.close();
  }
});

test("ephemeral tellAll batches stale live cleanup across waves and keeps accounts that reconnect before flush", async () => {
  const h = await harness();
  try {
    const { tokens, station, bob } = await setUp(h);
    const presence = await connect(h, station);
    await presence.take();
    const dir = await directory(h);

    // Seed 70 stale account rows (> STALE_LIVE_BATCH=64) so both mid-wave and tail flushes run.
    for (let i = 0; i < 70; i++) await dir.seen(`stale-account-${i}`);
    assert.deepEqual((await load(h)).live, { accounts: 70, stations: 1 });

    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    await h.settled();
    assert.deepEqual((await load(h)).live, { accounts: 0, stations: 1 });
    assert.deepEqual(await presence.take(), [{ type: "release" }]);

    // Hold one ephemeral send while bob's stale send finishes and buffers in #staleLive;
    // bob reconnects with a newer gen before the batch flushes, so bob stays live while the held stale row is pruned.
    await dir.seen(tokens.alice.subject);
    await dir.seen(bob);
    assert.deepEqual((await load(h)).live, { accounts: 2, stations: 1 });

    await dir.watchSend(`account ${bob}`);
    await dir.holdSend(`account ${tokens.alice.subject}`);
    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    const [, bobSaid] = await Promise.all([dir.sendHeld(), dir.sent(`account ${bob}`)]);
    assert.equal(bobSaid.live, false);
    assert.deepEqual((await load(h)).live, { accounts: 2, stations: 1 }, "stale delete is buffered until wave settles");
    const bobSocket = await listen(h, tokens.bob.access_token);
    await dir.letSend();
    await h.settled();

    assert.deepEqual((await load(h)).live, { accounts: 1, stations: 1 });
    await dir.tellAll({ type: "release" }, { type: "release" }, { ephemeral: true });
    assert.deepEqual(await bobSocket.take(), [{ type: "release" }]);
    assert.deepEqual(await presence.take(), [{ type: "release" }, { type: "release" }]);
  } finally {
    await h.close();
  }
});

test("post-accept #sendState failure drops the unreturned socket and clears Directory live", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { alice, w, station } = await setUp(h);
  const dir = await directory(h);
  const object = await h.object("STATIONS", station.id);

  // Hold opening in relayToken while a workspace rename marks toldMeanwhile=true.
  await object.holdRelayToken();
  const ts = h.now();
  const failing = h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`),
      "x-stillfail-version": "0.2.0",
    },
  });
  await object.relayTokenHeld();
  await alice("PATCH", `/v1/workspaces/${w}`, { name: "Renamed" });
  await h.settled();

  // Fail Directory.stationState called by post-accept #sendState(station).
  await dir.failStationState(1);
  await object.letRelayToken(false);
  assert.equal((await failing).status, 500);
  assert.equal(await object.isOnline(), false, "unreturned socket must be dropped on post-accept #sendState error");
  assert.equal((await load(h)).live.stations, 0, "Directory live row must be cleared after post-accept #sendState error");

  // A subsequent reconnect works cleanly and receives workspace updates.
  const recovered = await connect(h, station, "0.2.0", h.now() + 1);
  assert.equal((await recovered.take())[0].type, "state");
  assert.equal((await load(h)).live.stations, 1);
  await alice("PATCH", `/v1/workspaces/${w}`, { name: "Recovered" });
  assert.equal((await recovered.take()).at(-1).workspace_name, "Recovered");
  recovered.close();
  assert.equal(await recovered.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0);
});

test("post-accept setAlarm failure drops the unreturned socket and clears Directory live, while concurrent replacement stays online", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { alice, w, station } = await setUp(h);
  const object = await h.object("STATIONS", station.id);

  // 1. Solo opening failing in setAlarm must drop the accepted socket and clear Directory live.
  await object.holdNextAlarm();
  const ts1 = h.now();
  const failingSolo = h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts1),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts1}`),
      "x-stillfail-version": "0.2.0",
    },
  });
  await object.alarmHeld();
  await object.letAlarm(true);
  assert.equal((await failingSolo).status, 500);
  assert.equal(await object.isOnline(), false, "unreturned socket must be dropped on setAlarm error");
  assert.equal((await load(h)).live.stations, 0, "Directory live row must be cleared on setAlarm error");
  assert.equal(await object.getAlarm(), null);

  // 2. Concurrent replacement B arrives while A is paused in setAlarm; A failing must not disrupt B.
  await object.holdNextAlarm();
  const ts2 = h.now() + 1;
  const failingA = h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts2),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts2}`),
      "x-stillfail-version": "0.2.0",
    },
  });
  await object.alarmHeld();

  const wsB = await connect(h, station, "0.3.0", h.now() + 2);
  assert.equal((await wsB.take())[0].type, "state");
  assert.equal(await object.isOnline(), true);
  assert.equal((await load(h)).live.stations, 1);

  await object.letAlarm(true);
  assert.equal((await failingA).status, 500);
  assert.equal(await object.isOnline(), true, "replacement socket B must stay online when A fails in setAlarm");
  assert.equal((await load(h)).live.stations, 1, "Directory live row must stay active for B");

  await alice("PATCH", `/v1/workspaces/${w}`, { name: "Still-B" });
  assert.equal((await wsB.take()).at(-1).workspace_name, "Still-B");
  wsB.close();
  assert.equal(await wsB.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0);

  // 3. Concurrent replacement C arrives while A2 is paused in setAlarm; A2 succeeding in setAlarm returns 503 instead of 101 for a closed socket.
  await object.deleteAlarm();
  await object.holdNextAlarm();
  const ts3 = h.now() + 3;
  const supersededA2 = h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts3),
      "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts3}`),
      "x-stillfail-version": "0.3.0",
    },
  });
  await object.alarmHeld();

  const wsC = await connect(h, station, "0.4.0", h.now() + 4);
  assert.equal((await wsC.take())[0].type, "state");
  await object.letAlarm(false);
  assert.equal((await supersededA2).status, 503, "superseded opening must return 503 after setAlarm, not 101");
  assert.equal(await object.isOnline(), true);
  assert.equal((await load(h)).live.stations, 1);
  wsC.close();
  assert.equal(await wsC.closed, 1000);
  await object.left();
  assert.equal((await load(h)).live.stations, 0);
});
