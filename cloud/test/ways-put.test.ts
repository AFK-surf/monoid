// A workspace's ways are its stations' (station/src/mesh/ways.ts); each station says the record it keeps on its presence
// socket (`ways.put`, station/src/cloud/presence.ts `waysTeller`), and the cloud keeps the newest of them for those that
// reach no station yet: an app from before the stations kept them, a browser or a device new to the workspace, which
// learn its relays from `/v1/me` alone (2026-11-16, Exampleorg: 官方中继 turned off on the stations, `/v1/me` still said
// none were, the web app could reach no station).
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import type { AccountEvent } from "../src/types.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

async function enroll(h: Harness, station: Station, token: string, body: Record<string, unknown> = {}) {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0", ...body }),
  });
  assert.equal(response.status, 200);
}

async function connect(h: Harness, station: Station) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`) },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
  ws.accept();
  return {
    frames,
    /** Says a frame, and waits for all it led to (h.heard). */
    async say(frame: unknown) {
      ws.send(JSON.stringify(frame));
      await h.heard(ws);
    },
  };
}

/** A device's events socket; `take` what arrived since the last take, of what was done before (h.heard). */
async function listen(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: AccountEvent[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || got.push(JSON.parse(event.data as string))));
  return {
    async take(): Promise<string[]> {
      await h.heard(ws);
      return got.splice(0).map((e) => `${e.type} ${(e as { id?: string }).id ?? ""}`.trim()).sort();
    },
  };
}

const mine = async (who: As, ws: string) => ((await (await who("GET", "/v1/me")).json()) as any).workspaces.find((w: any) => w.id === ws);

test("a station's ways said on its presence socket: kept for `/v1/me`, told once, the newest kept, only of a whole station of the workspace, never every relay off", async () => {
  const h = await harness();
  try {
    const tokens = { alice: await h.login("alice"), bob: await h.login("bob") };
    const alice = h.as(tokens.alice), bob = h.as(tokens.bob);
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "Exampleorg" })).json()) as any).id as string;
    const other = ((await (await alice("POST", "/v1/workspaces", { name: "Lab" })).json()) as any).id as string;
    assert.equal((await alice("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    const token = async (ws: string, rig = false) => ((await (await (rig ? bob : alice)("POST", `/v1/workspaces/${ws}/${rig ? "rigs/" : ""}enrollments`, { name: "s" })).json()) as any).token as string;
    const a = await key(), b = await key(), stranger = await key(), rig = await key();
    await enroll(h, a, await token(w));
    await enroll(h, b, await token(w));
    await enroll(h, stranger, await token(other));
    await enroll(h, rig, await token(w, true), { rig: true });
    const sa = await connect(h, a), sb = await connect(h, b), ss = await connect(h, stranger), sr = await connect(h, rig);
    await sa.say("ping");
    const ours = sa.frames[0].relay_urls as string[];
    const on = { alice: await listen(h, tokens.alice.access_token), bob: await listen(h, tokens.bob.access_token) };
    const put = (record: { relays: unknown[]; off: unknown[]; at: number; station: string }) => ({ type: "ways.put", workspace: w, ...record });

    // A's own relay, still.fail's off (#6692: its stations leave them): every member told, `/v1/me` says it.
    await sa.say(put({ relays: ["https://own.example/", "https://own.example", ours[0], "ftp://no.example"], off: ["ours", "lan", "bogus", "https://nowhere.example"], at: 1_000, station: a.id }));
    assert.deepEqual(await on.alice.take(), ["workspace " + w, "workspaces"]);
    assert.deepEqual(await on.bob.take(), ["workspace " + w, "workspaces"]);
    let seen = await mine(bob, w);
    assert.deepEqual([seen.relays, seen.ways_off], [["https://own.example"], ["ours", "lan"]], "cleaned as setRelays and setWay clean");
    assert.deepEqual(sb.frames.filter((f) => f.type === "state").at(-1).ways, { relays: ["https://own.example"], off: ["ours", "lan"] }, "told the other stations as before");

    // The same again (each station says it as its socket opens): nothing told.
    await sa.say(put({ relays: ["https://own.example"], off: ["ours", "lan"], at: 1_000, station: a.id }));
    await sb.say(put({ relays: ["https://own.example"], off: ["ours", "lan"], at: 1_000, station: a.id }));
    assert.deepEqual(await on.alice.take(), [], "the same said again tells nothing");
    assert.deepEqual(await on.bob.take(), []);
    // A newer record of the same ways (another station brought level and changed back): kept, told nothing.
    await sb.say(put({ relays: ["https://own.example"], off: ["ours", "lan"], at: 2_000, station: b.id }));
    assert.deepEqual(await on.bob.take(), []);

    // An older record (a station back from a long sleep), or one of the same time by a smaller station id: not taken.
    const [low, high] = [a.id, b.id].sort();
    await sa.say(put({ relays: [], off: [], at: 1_500, station: a.id }));
    await sa.say(put({ relays: [], off: [], at: 2_000, station: high === b.id ? low! : "0" }));
    assert.deepEqual(await on.bob.take(), [], "an older record changes nothing");
    seen = await mine(bob, w);
    assert.deepEqual([seen.relays, seen.ways_off], [["https://own.example"], ["ours", "lan"]]);

    // Of a station not in the workspace, or of a rig (which keeps no ways of the workspace's): not taken.
    await ss.say(put({ relays: [], off: [], at: 9_000, station: stranger.id }));
    await sr.say(put({ relays: [], off: [], at: 9_000, station: rig.id }));
    await ss.say({ type: "ways.put", relays: [], off: [], at: 9_000, station: stranger.id });
    assert.deepEqual(await on.bob.take(), []);
    seen = await mine(bob, w);
    assert.deepEqual([seen.relays, seen.ways_off], [["https://own.example"], ["ours", "lan"]]);
    assert.equal((await mine(alice, other)).ways_off, undefined, "the stranger's own workspace has nothing of it");

    // Malformed: not taken.
    for (const bad of [{ at: -1 }, { at: 1.5 }, { at: "9" }, { station: 7 }, { relays: "https://x.example" }, { off: "ours" }]) {
      await sa.say({ ...put({ relays: [], off: [], at: 9_000, station: a.id }), ...bad });
    }
    assert.deepEqual(await on.bob.take(), [], "nothing malformed taken");

    // One that would leave no relay on (its own taken away, still.fail's still off): still.fail's back on.
    await sa.say(put({ relays: [], off: ["ours", "tailnet", ...ours], at: 10_000, station: a.id }));
    seen = await mine(bob, w);
    assert.deepEqual([seen.relays, seen.ways_off], [[], ["tailnet"]], "never every relay off");
    assert.deepEqual(await on.bob.take(), ["workspace " + w, "workspaces"]);

    // An app from before the stations kept them changes them here: a station's record older than that does not undo it.
    assert.equal((await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: ["https://by-hand.example"] })).status, 200);
    await sa.say(put({ relays: ["https://own.example"], off: ["ours"], at: 11_000, station: a.id }));
    seen = await mine(bob, w);
    assert.deepEqual(seen.relays, ["https://by-hand.example"], "older than the change by hand");
    await sa.say(put({ relays: ["https://own.example"], off: ["ours"], at: h.now() * 1000 + 60_000, station: a.id }));
    seen = await mine(bob, w);
    assert.deepEqual([seen.relays, seen.ways_off], [["https://own.example"], ["ours"]], "a station's change after it is taken");
  } finally {
    await h.close();
  }
});

test("setWay preserves the ours sentinel across unrelated toggles and covers newly added official relays", async () => {
  const h = await harness();
  try {
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const alice = h.as(await h.login("alice"));
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "Sentinel" })).json()) as any).id as string;
    const r1 = "https://r1.official.example";
    const r2 = "https://r2.official.example";
    const ownOfficial = ((await (await alice("GET", "/v1/me")).json()) as any).relay_urls[0] as string;
    assert.equal((await admin("/v1/admin/relays/put", { url: r1, name: "R1" })).status, 200);
    assert.equal((await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: ["https://own1.example", "https://own2.example"] })).status, 200);

    const setWay = async (way: string, on: boolean) => {
      const res = await alice("PUT", `/v1/workspaces/${w}/ways`, { way, on });
      assert.equal(res.status, 200, `${way}=${on}`);
      return (await res.json()) as any;
    };

    assert.deepEqual((await setWay("ours", false)).ways_off, ["ours"]);
    assert.deepEqual((await setWay("lan", false)).ways_off, ["ours", "lan"], "toggling a non-relay way keeps ours");
    assert.deepEqual((await setWay("https://own2.example", false)).ways_off, ["ours", "lan", "https://own2.example"], "toggling a custom relay keeps ours");
    assert.deepEqual((await setWay(r1, false)).ways_off, ["ours", "lan", "https://own2.example"], "re-disabling an official relay while ours is off keeps ours");

    // A newly enrolled official relay inherits the disabled state because ours stayed intact.
    assert.equal((await admin("/v1/admin/relays/put", { url: r2, name: "R2" })).status, 200);
    const view = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as any;
    assert.deepEqual(view.ways_off, ["ours", "lan", "https://own2.example"]);
    assert.equal(view.ways.find((x: any) => x.id === r2)?.on, false, "new official relay stays off under ours");

    // Re-enabling one official relay expands ours onto the remaining official relays (including quarantined ones) without touching other entries.
    const dir = await h.object("DIRECTORY", "primary");
    await dir.relaySetQuarantined([{ url: r2, quarantined_at: h.now() }]);
    const partial = await setWay(r1, true);
    assert.equal(partial.ways_off.includes("ours"), false);
    assert.equal(partial.ways.find((x: any) => x.id === r1)?.on, true);
    assert.equal(partial.ways.find((x: any) => x.id === ownOfficial)?.on, false);
    assert.equal(partial.ways_off.includes(r2), true, "quarantined official relay stays off when only r1 is re-enabled");
    assert.equal(partial.ways.find((x: any) => x.id === "lan")?.on, false);
    assert.equal(partial.ways.find((x: any) => x.id === "https://own2.example")?.on, false);
    await dir.relaySetQuarantined([{ url: r2, quarantined_at: null }]);
    const afterR2Recover = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as any;
    assert.equal(afterR2Recover.ways.find((x: any) => x.id === r2)?.on, false);
  } finally {
    await h.close();
  }
});

test("setWay, setRelays, and ways.put keep and clear quarantined official relays consistently across recovery", async () => {
  const h = await harness();
  try {
    const admin = (path: string, body: unknown) =>
      h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const alice = h.as(await h.login("alice"));
    const w = ((await (await alice("POST", "/v1/workspaces", { name: "QuarantineWays" })).json()) as any).id as string;
    const enrollToken = ((await (await alice("POST", `/v1/workspaces/${w}/enrollments`, { name: "s" })).json()) as any).token as string;
    const station = await key();
    await enroll(h, station, enrollToken);
    const sock = await connect(h, station);
    await sock.say("ping");

    const ownOfficial = sock.frames[0].relay_urls[0] as string;
    const live = "https://live.official.example";
    const paused = "https://paused.official.example";
    assert.equal((await admin("/v1/admin/relays/put", { url: live, name: "Live" })).status, 200);
    assert.equal((await admin("/v1/admin/relays/put", { url: paused, name: "Paused" })).status, 200);
    assert.equal((await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: ["https://own1.example", "https://own2.example"] })).status, 200);
    assert.equal((await alice("PUT", `/v1/workspaces/${w}/ways`, { way: paused, on: false })).status, 200);

    const dir = await h.object("DIRECTORY", "primary");
    await dir.relaySetQuarantined([{ url: paused, quarantined_at: h.now() }]);

    // Toggling an unrelated way while paused is quarantined must keep paused disabled.
    const afterLan = (await (await alice("PUT", `/v1/workspaces/${w}/ways`, { way: "lan", on: false })).json()) as any;
    assert.deepEqual(afterLan.ways_off, [paused, "lan"]);

    // Updating custom relays while paused is quarantined must neither adopt paused as custom nor drop it from ways_off.
    const afterRelays = (await (await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: ["https://own1.example", paused] })).json()) as any;
    assert.deepEqual(afterRelays.relays, ["https://own1.example"]);
    assert.deepEqual(afterRelays.ways_off, [paused, "lan"]);

    // Station ways.put while paused is quarantined must also filter paused from custom relays and keep it in ways_off.
    const t1 = h.now() * 1000 + 60_000;
    await sock.say({ type: "ways.put", workspace: w, relays: ["https://own1.example", paused], off: [paused, "lan"], at: t1, station: station.id });
    let seen = await mine(alice, w);
    assert.deepEqual([seen.relays, seen.ways_off], [["https://own1.example"], [paused, "lan"]]);

    // When paused recovers from quarantine, it stays disabled.
    await dir.relaySetQuarantined([{ url: paused, quarantined_at: null }]);
    const recovered = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as any;
    assert.equal(recovered.ways.find((x: any) => x.id === paused)?.on, false);

    // Re-quarantine paused, then explicitly turn ours back on: paused must be cleared too.
    await dir.relaySetQuarantined([{ url: paused, quarantined_at: h.now() }]);
    const afterOursOn = (await (await alice("PUT", `/v1/workspaces/${w}/ways`, { way: "ours", on: true })).json()) as any;
    assert.deepEqual(afterOursOn.ways_off, ["lan"]);
    await dir.relaySetQuarantined([{ url: paused, quarantined_at: null }]);
    const afterOursRecovered = (await (await alice("GET", `/v1/workspaces/${w}`)).json()) as any;
    assert.equal(afterOursRecovered.ways.find((x: any) => x.id === paused)?.on, true);

    // Disable all official relays individually, quarantine paused, then remove the last custom relay: fallback clears paused too.
    for (const r of [ownOfficial, live, paused]) assert.equal((await alice("PUT", `/v1/workspaces/${w}/ways`, { way: r, on: false })).status, 200);
    await dir.relaySetQuarantined([{ url: paused, quarantined_at: h.now() }]);
    const afterDropCustom = (await (await alice("PUT", `/v1/workspaces/${w}/relays`, { relays: [] })).json()) as any;
    assert.deepEqual(afterDropCustom.ways_off, ["lan"]);

    // Same fallback in ways.put when all active relays are off while paused is quarantined.
    await sock.say({ type: "ways.put", workspace: w, relays: [], off: [ownOfficial, live, paused, "tailnet"], at: t1 + 60_000, station: station.id });
    seen = await mine(alice, w);
    assert.deepEqual([seen.relays, seen.ways_off], [[], ["tailnet"]]);
  } finally {
    await h.close();
  }
});

test("custom relay later promoted to official (or quarantined official) is not duplicated in ways and cannot bypass 409 last_relay", async (t) => {
  const h = await harness();
  t.after(async () => {
    await h.close();
  });
  const admin = (path: string, body: unknown) =>
    h.fetch(path, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const alice = h.as(await h.login("alice"));
  const w1 = ((await (await alice("POST", "/v1/workspaces", { name: "PromotedOnly" })).json()) as any).id as string;
  const w2 = ((await (await alice("POST", "/v1/workspaces", { name: "PromotedPlusCustom" })).json()) as any).id as string;

  const promoted = "https://sg.relay.example";
  const otherCustom = "https://other.custom.example";

  // 1. Managers add `promoted` as a custom workspace relay before it is an official cloud relay.
  assert.equal((await alice("PUT", `/v1/workspaces/${w1}/relays`, { relays: [promoted] })).status, 200);
  assert.equal((await alice("PUT", `/v1/workspaces/${w2}/relays`, { relays: [promoted, otherCustom] })).status, 200);

  // 2. Operator later promotes `promoted` to an official cloud relay.
  assert.equal((await admin("/v1/admin/relays/put", { url: promoted, name: "Singapore" })).status, 200);

  // 3. GET /v1/workspaces/:id must emit `promoted` once as official (no duplicate own: true row).
  const view1 = (await (await alice("GET", `/v1/workspaces/${w1}`)).json()) as any;
  const promotedWays1 = view1.ways.filter((way: any) => way.id === promoted);
  assert.deepEqual(promotedWays1, [{ id: promoted, kind: "relay", name: "Singapore", on: true }]);

  // 4. Turning off `ours` on w1 (whose only saved custom relay was promoted) must fail 409 last_relay.
  const disableOurs1 = await alice("PUT", `/v1/workspaces/${w1}/ways`, { way: "ours", on: false });
  assert.equal(disableOurs1.status, 409, "promoted custom relay must not bypass 409 last_relay when turning off ours");
  assert.deepEqual(await disableOurs1.json(), { error: "last_relay" });

  // 5. Quarantining the promoted official relay must not re-expose it as an active custom relay or bypass 409 last_relay.
  const dir = await h.object("DIRECTORY", "primary");
  await dir.relaySetQuarantined([{ url: promoted, quarantined_at: h.now() }]);
  const view1Quarantined = (await (await alice("GET", `/v1/workspaces/${w1}`)).json()) as any;
  assert.deepEqual(view1Quarantined.ways.filter((way: any) => way.id === promoted), []);

  const disableOursQuarantined = await alice("PUT", `/v1/workspaces/${w1}/ways`, { way: "ours", on: false });
  assert.equal(disableOursQuarantined.status, 409, "quarantined promoted relay must not bypass 409 last_relay");
  assert.deepEqual(await disableOursQuarantined.json(), { error: "last_relay" });

  // 6. Unquarantine and verify w2 (which still has `otherCustom`) deduplicates `promoted`, allows turning off `ours`,
  //    and refuses turning off `otherCustom` as the last remaining relay.
  await dir.relaySetQuarantined([{ url: promoted, quarantined_at: null }]);
  const view2 = (await (await alice("GET", `/v1/workspaces/${w2}`)).json()) as any;
  assert.deepEqual(
    view2.ways.filter((way: any) => way.id === promoted),
    [{ id: promoted, kind: "relay", name: "Singapore", on: true }],
  );
  const disableOurs2 = await alice("PUT", `/v1/workspaces/${w2}/ways`, { way: "ours", on: false });
  assert.equal(disableOurs2.status, 200);
  const body2 = (await disableOurs2.json()) as any;
  assert.equal(body2.ways.find((way: any) => way.id === promoted)?.on, false);
  assert.equal(body2.ways.find((way: any) => way.id === otherCustom)?.on, true);

  const disableLastCustom = await alice("PUT", `/v1/workspaces/${w2}/ways`, { way: otherCustom, on: false });
  assert.equal(disableLastCustom.status, 409);
  assert.deepEqual(await disableLastCustom.json(), { error: "last_relay" });
});
