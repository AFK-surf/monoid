// What a device dials its stations for, of the locks, where its workspace is given a Hub (the Hub carrying its stations'
// requests and streams, `/lock*` going over the mesh alone): the Hub and the cloud only hint; a station is read of a lock
// only for work of this device's not sent out, a hint at odds with what is held, or a decision the person is at (a page
// of the lock or the vaults shown, a press, a pairing, a phone grant). A stream opening, going on again or the Hub
// coming back is never one (views/lock.ts `backgroundRead`, `hubCarried`, `personToldRead`, `offSettled`; adb.ts
// `readGrants`; personal-lock.ts `#checkCloudHint`, `lockKnown`; views/vault.ts `preRegBox`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { type Entry, Signer, entryHash, next as nextEntry } from "../src/lock.ts";
import { checkChain } from "../src/personal-lock.ts";
import type { HttpRequest } from "../src/host.ts";
import { device as prefsDevice } from "../src/prefs.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { CoreError } from "../src/error.ts";
import { isClientHubIrohOnly, mayDialP2p } from "../src/station/hub-wire.ts";
import { HostWire, type RequestHead } from "../src/station/wire.ts";
import { hashOf } from "../src/lock-keep.ts";
import { PREREG_RENEW_SECS } from "../src/views/vault.ts";
import { held, offSettled, personToldRead } from "../src/views/lock.ts";
import { hex } from "../src/util.ts";
import { base, stationHost, stationReplies, status } from "./station-fixture.ts";
import { subscribe } from "./helpers.ts";

const SUB = "s1";

/// The station `ws/st` of the lock routes, counting what is asked of it: the person's chains it keeps, the workspace's
/// lock (none: `head: null`), whether it serves pre-registration (`old`: 404 to a PUT, as one from before).
function lockStation() {
  const person = new Map<string, Entry[]>();
  const ws = { head: null as unknown, entries: [] as Entry[] };
  const said = { old: false };
  // (`locks`: every request of a lock route, `/lock*`, whatever it is)
  const n = { person: 0, lock: 0, put: 0, devices: 0, personPost: 0, locks: 0 };
  const reply = (req: HttpRequest): unknown => {
    const api = req.url.replace("https://stillfail.test", "").split("?")[0]!.replace("/admin/api", "");
    const key = `${req.method} ${api}`;
    if (api.startsWith("/lock")) n.locks++;
    switch (key) {
      case "GET /lock":
        n.lock++;
        return { head: ws.head, entries: ws.entries, requests: [], serves: ["told", "forks", "device-keys"] };
      case "GET /lock/person":
        n.person++;
        return { chains: [...person.entries()].map(([genesis, entries]) => ({ genesis, entries })), serves: ["logs", "builds", "carried", "bind", "rootout", "device-keys"], builds: {} };
      case "POST /lock/person": {
        n.personPost++;
        const chain = (JSON.parse(new TextDecoder().decode(req.body!)) as { chain?: Entry[] }).chain ?? [];
        if (chain.length === 0 || checkChain(chain, SUB) === null) return status(409, { error: "invalid person chain" });
        person.set(entryHash(chain[0]!), chain);
        return { genesis: entryHash(chain[0]!), length: chain.length };
      }
      case "PUT /lock/device-keys":
        n.put++;
        return said.old ? status(404, { error: "no route PUT /lock/device-keys" }) : { ok: true };
      case "GET /lock/devices":
        n.devices++;
        return { devices: [] };
      case "GET /vault/plain":
        return { items: [], locked: false };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/boxes":
        return { boxes: [], memberChains: {}, memberRoles: { [SUB]: "owner" } };
      case "GET /vault/vaults":
      case "POST /vault/vaults/latest":
        return { vaults: [] };
      case "GET /vault/items":
        return { items: [] };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /grants":
        return { grants: [] };
    }
    return undefined;
  };
  return { person, ws, said, n, reply };
}

/// How the wire reaches `ws/st`: whether the workspace is given a Hub, and the way its station is reached now (`hub`,
/// `direct`, or not known yet: null).
type Way = { configured: boolean; path: string | null };

/// A core on `ws/st` (`app`: an app that keeps keys) whose host is `from`'s, as a device restarted with what it kept.
/// `stations`: the workspace's stations, all online (`st` alone where none given). Where the station is reached by the
/// Hub, its streams say they came so (`via: "hub"`, asking `noping=1` of it), and the Hub is heard while `alive` says so
/// (`wire.hubAlive`); `p2p` has each request that only the mesh carries (`isClientHubIrohOnly`: a P2P link dialed for it).
/// `notDialed`: with no P2P link up, such a request fails `p2p_not_dialed` as hub-wire.ts says it: `unmarked` one that
/// may not dial (`mayDialP2p`), `all` every one (a caller left unmarked), each counted in `refused`.
async function hubCore(station: ReturnType<typeof lockStation>, way: Way, opts: { app?: boolean; from?: ReturnType<typeof stationHost>["host"]; cloud?: Entry[]; mesh?: boolean; stations?: string[]; alive?: { value: boolean }; p2p?: string[]; notDialed?: "unmarked" | "all"; refused?: string[] } = {}) {
  const s = stationHost(base());
  if (opts.stations !== undefined) s.cloud.also = { stations: opts.stations.map((id) => ({ id, name: id, online: true, last_seen: null })) };
  if (opts.app) s.host.appKeys = true;
  if (opts.from !== undefined) {
    s.host.advance(opts.from.nowMs() - s.host.nowMs());
    for (const [key, bytes] of opts.from.storage) s.host.store(key, bytes.slice());
    for (const [key, row] of opts.from.secure) s.host.secure.set(key, { ...row, value: row.value.slice() });
  }
  const cloudPerson = { entries: [...(opts.cloud ?? [])] as Entry[] };
  const cloudAsked = { get: 0 };
  stationReplies(s.host, (req) => {
    const path = req.url.replace("https://stillfail.test", "").split("?")[0]!;
    if (path === "/v1/me/personal-lock") {
      if (req.method === "GET") {
        cloudAsked.get++;
        return { head: cloudPerson.entries.length === 0 ? null : { seq: cloudPerson.entries.length - 1, hash: entryHash(cloudPerson.entries.at(-1)!), genesis: entryHash(cloudPerson.entries[0]!) }, entries: cloudPerson.entries };
      }
      const sent = (JSON.parse(new TextDecoder().decode(req.body!)) as { entries: Entry[] }).entries;
      cloudPerson.entries = sent[0]?.seq === 0 ? sent : [...cloudPerson.entries, ...sent];
      return { entries: cloudPerson.entries };
    }
    return station.reply(req);
  });
  const core = await Core.create(s.host, {
    clock: s.host.time.clock,
    wire: (inner) => {
      prefsDevice(inner.data, { app: "desktop", machine: "phone" });
      if (opts.mesh) {
        // (this device's mesh key, as an app's: what a pre-registration is signed with and sent over)
        const seed = new Uint8Array(32).fill(77);
        const stub = { deviceId: () => hex(ed25519.getPublicKey(seed)), sign: (bytes: Uint8Array) => ({ publicKey: ed25519.getPublicKey(seed), signature: ed25519.sign(bytes, seed) }), dropLink: () => {} };
        inner.mesh = () => Effect.succeed(stub as never);
      }
      const wire = new HostWire(s.host);
      const request = wire.request.bind(wire);
      return Object.assign(wire, {
        hubConfigured: () => way.configured,
        hubRouted: () => way.path === "hub",
        hubOnline: () => Effect.succeed(way.path === "hub"),
        hubAlive: () => way.path === "hub" && (opts.alive?.value ?? true),
        way: () => (way.path === null ? null : { path: way.path, relay: null }),
        request: (at: StationAddr, head: RequestHead, body: Uint8Array, wrote?: (sent: number) => void, guard?: () => boolean) => {
          if (way.path === "hub" && isClientHubIrohOnly(head) && opts.notDialed !== undefined && (opts.notDialed === "all" || !mayDialP2p(head))) {
            opts.refused?.push(`${at.station} ${head.method} ${head.path.replace("/admin/api", "")}`);
            return Effect.fail(new CoreError("p2p_not_dialed", "no P2P link up"));
          }
          if (way.path !== "hub" || isClientHubIrohOnly(head)) opts.p2p?.push(`${at.station} ${head.method} ${head.path.replace("/admin/api", "")}`);
          return Effect.map(request(at, head, body, wrote, guard), (r) => (way.path === "hub" ? { ...r, via: "hub" } : r));
        },
      });
    },
  });
  await s.host.time.pass(500);
  return { ...s, core, cloudPerson, cloudAsked };
}

/// A device's lock begun where none is (`PersonalLock.open`), pinned here and brought to the station.
async function begun(station: ReturnType<typeof lockStation>) {
  const warm = await hubCore(station, { configured: false, path: "direct" }, { app: true });
  const personal = warm.core.inner.adb.personal();
  await warm.core.inner.runner.run(personal.open(SUB, "why"));
  assert.equal(personal.standing(SUB), "member");
  const chain = [...personal.pinnedOf(SUB)];
  const cloud = [...warm.cloudPerson.entries];
  warm.core.close();
  return { host: warm.host, chain, cloud };
}

/// The link's stream ended `times` times (the Hub's socket dropped, the app came back): each opened or went on again.
async function streamsAgain(c: Awaited<ReturnType<typeof hubCore>>, times: number) {
  for (let i = 0; i < times; i++) {
    c.end();
    await c.host.time.pass(5_000);
  }
}

test("a pinned device on a Hub-carried station reads no /lock/person as streams open, go on and the Hub comes back", async () => {
  const station = lockStation();
  const { host, chain, cloud } = await begun(station);
  const before = { ...station.n };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const cloudAtStart = c.cloudAsked.get;
    await streamsAgain(c, 6);
    assert.equal(c.cloudAsked.get, cloudAtStart, "the cloud not asked again for streams again (once a run, HTTPS)");
    assert.equal(c.core.inner.adb.personal().pinnedOf(SUB).length, chain.length, "the pin kept");
    assert.equal(station.n.person - before.person, 0, "0 GET /lock/person for a start and 6 streams again");
    assert.equal(station.n.lock - before.lock, 0, "no workspace lock read either (none held, the cloud saying none)");
    assert.equal(c.core.inner.meshNow(), null, "no mesh endpoint brought up: nothing dialed");
  } finally {
    c.core.close();
  }
});

test("a short Hub blip (its way not known a moment) still counts the station carried: no read of all stations", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const before = { ...station.n };
  const way: Way = { configured: true, path: "hub" };
  const c = await hubCore(station, way, { app: true, from: host, cloud });
  try {
    for (let i = 0; i < 3; i++) {
      way.path = null;
      c.end();
      await c.host.time.pass(2_000);
      way.path = "hub";
      await c.host.time.pass(3_000);
    }
    assert.equal(station.n.person - before.person, 0, "0 GET /lock/person over 3 Hub blips");
    assert.equal(c.core.inner.meshNow(), null);
  } finally {
    c.core.close();
  }
});

test("ten idle minutes with the Hub reconnecting and streams resuming dial nothing of the locks", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const before = { ...station.n };
  const way: Way = { configured: true, path: "hub" };
  const c = await hubCore(station, way, { app: true, from: host, cloud });
  try {
    for (let minute = 0; minute < 10; minute++) {
      if (minute % 3 === 1) {
        way.path = null;
        c.end();
        await c.host.time.pass(1_000);
        way.path = "hub";
      } else if (minute % 3 === 2) {
        c.end();
      }
      await c.host.time.pass(60_000);
    }
    assert.deepEqual(
      { person: station.n.person - before.person, lock: station.n.lock - before.lock, devices: station.n.devices - before.devices, put: station.n.put - before.put, personPost: station.n.personPost - before.personPost },
      { person: 0, lock: 0, devices: 0, put: 0, personPost: 0 },
      "no lock route asked of the station in 10 idle minutes",
    );
    assert.equal(c.core.inner.meshNow(), null, "the mesh never brought up");
  } finally {
    c.core.close();
  }
});

test("a `person` event: the pinned (genesis, length, head) reads nothing; another head reads that station once; an older station's replay nothing", async () => {
  const station = lockStation();
  const { host, chain, cloud } = await begun(station);
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const inner = c.core.inner;
    const g = entryHash(chain[0]!);
    const same = { genesis: g, length: chain.length, head: hashOf(chain.at(-1)!) };
    assert.equal(personToldRead(inner, SUB, "ws/st", same, false), null, "the head pinned: nothing");
    assert.equal(personToldRead(inner, SUB, "ws/st", same, true), null);
    const other = { genesis: g, length: chain.length, head: "ff".repeat(32) };
    const key = personToldRead(inner, SUB, "ws/st", other, false);
    assert.ok(key !== null && key !== "", "another branch of the same length: read");
    assert.equal(personToldRead(inner, SUB, "ws/st", other, true), null, "told again as the stream came back: read once already");
    assert.equal(personToldRead(inner, SUB, "ws/st", other, false), null, "a station staying behind is not read again for the same");
    assert.equal(personToldRead(inner, SUB, "ws/st", { genesis: g, length: chain.length }, true), null, "an older station's replay: nothing");
    assert.equal(personToldRead(inner, SUB, "ws/st", { genesis: g, length: chain.length }, false), "", "an older station's live event: read");
    // Over the stream: the head pinned told, nothing read; another head told, that station read once.
    const before = station.n.person;
    c.push("person", same);
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 0, "the pinned head told: 0 reads");
    c.push("person", { genesis: g, length: chain.length + 1, head: "ee".repeat(32) });
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 1, "another head told: 1 read, of that station");
    c.push("person", { genesis: g, length: chain.length + 1, head: "ee".repeat(32) });
    await c.host.time.pass(2_000);
    assert.equal(station.n.person - before, 1, "told the same again: nothing more");
  } finally {
    c.core.close();
  }
});

test("a workspace lock held that was turned off reads no GET /lock as streams open; another head or the cloud saying another reads it", async () => {
  const station = lockStation();
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true });
  try {
    const inner = c.core.inner;
    // A lock begun and turned off, held here as read of the station (its genesis and `disable` signed by a device).
    const signer = await inner.runner.run(Signer.make(inner.host));
    const g = signer.sign(nextEntry("ws", null, 1000, "genesis", {
      owner: SUB, origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {},
      members: [{ sub: SUB, email: "a@x.com", role: "owner" }],
      devices: [{ id: "ab".repeat(32), sub: SUB, kind: "app", label: "this", sign_key: signer.id }],
      passkeys: [], stations: [], gateways: [],
    }));
    const off = signer.sign(nextEntry("ws", { seq: 0, hash: entryHash(g), genesis: entryHash(g) }, 1001, "disable", {}));
    const head = { seq: 1, hash: entryHash(off), genesis: entryHash(g) };
    station.ws.entries = [g, off];
    station.ws.head = head;
    inner.data.put("lock", "ws", { head, entries: [g, off], requests: [] });
    c.cloud.also = { lock: head };
    await c.host.time.pass(1_000);
    assert.equal(offSettled(inner, "ws"), true, "a lock turned off, the cloud saying its head: settled");
    const before = station.n.lock;
    await streamsAgain(c, 5);
    await c.host.time.pass(30_000);
    assert.equal(station.n.lock - before, 0, "0 GET /lock for 5 streams again");
    c.push("lock", { workspace: "ws", head: station.ws.head });
    await c.host.time.pass(2_000);
    assert.equal(station.n.lock - before, 0, "the head held told again: nothing");
    c.push("lock", { workspace: "ws", head: { seq: 2, hash: "dd".repeat(32), genesis: entryHash(g) } });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - before >= 1, "another head told: read");
  } finally {
    c.core.close();
  }
});

test("an app with no lock pre-registers once in 14 days, reads no /lock/person first; none where the cloud says a lock is kept; an older station's 404 kept over a restart", async () => {
  const station = lockStation();
  station.said.old = true;
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, mesh: true });
  try {
    await c.host.time.pass(5_000);
    assert.equal(station.n.person, 0, "no /lock/person read first");
    assert.equal(station.n.put, 1, "pre-registration sent once, on the cloud's word that none is kept");
    const kept = JSON.parse(new TextDecoder().decode(c.host.storage.get(`vault-prereg-sent-${hex(new TextEncoder().encode(SUB))}`)!)) as Record<string, { old?: boolean }>;
    assert.equal(kept["ws/st"]?.old, true, "the station's 404 kept");
  } finally {
    c.core.close();
  }
  // Restarted: the older station is not asked again within 14 days.
  const again = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: c.host, mesh: true });
  try {
    await again.host.time.pass(5_000);
    await streamsAgain(again, 3);
    assert.equal(station.n.put, 1, "0 PUT /lock/device-keys after a restart");
    assert.equal(station.n.person, 0);
  } finally {
    again.core.close();
  }
  // Kept 14 days ago, restarted: asked once more.
  const sentKey = `vault-prereg-sent-${hex(new TextEncoder().encode(SUB))}`;
  const was = JSON.parse(new TextDecoder().decode(c.host.storage.get(sentKey)!)) as Record<string, { fp: string; at: number; old?: true }>;
  c.host.store(sentKey, { "ws/st": { ...was["ws/st"]!, at: was["ws/st"]!.at - PREREG_RENEW_SECS } });
  const later = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: c.host, mesh: true });
  try {
    await later.host.time.pass(5_000);
    assert.equal(station.n.put, 2, "past 14 days the older station asked once more");
  } finally {
    later.core.close();
  }
});

test("an app with no lock where the cloud says one is kept: nothing dialed, the third state shown, never 开启", async () => {
  const station = lockStation();
  const { cloud } = await begun(station);
  const before = { ...station.n };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, cloud });
  try {
    await streamsAgain(c, 3);
    const personal = c.core.inner.adb.personal();
    assert.equal(personal.standing(SUB), "none");
    assert.equal(personal.lockKnown(SUB), "unverified");
    assert.equal(station.n.person - before.person, 0, "0 /lock/person for the cloud's word");
    assert.equal(station.n.put - before.put, 0, "never pre-registered where the cloud says a lock is kept");
    // A decision reads them all: the stations say the lock is kept elsewhere.
    await c.core.inner.runner.run(personal.verifyHint(SUB));
    assert.equal(station.n.person - before.person, 1, "one read of all the stations");
    assert.equal(personal.lockKnown(SUB), "known");
    assert.equal(personal.standing(SUB), "outside");
  } finally {
    c.core.close();
  }
});

// ── what every frame of the app holds, behind a Hub ──

const STATIONS = ["st", "s2", "s3"];

/// A workspace lock begun and turned off (its genesis and `disable` signed here), held as read of the station and said
/// by the cloud's view: `offSettled`.
async function heldOff(c: Awaited<ReturnType<typeof hubCore>>, station: ReturnType<typeof lockStation>) {
  const inner = c.core.inner;
  const signer = await inner.runner.run(Signer.make(inner.host));
  const g = signer.sign(nextEntry("ws", null, 1000, "genesis", {
    owner: SUB, origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {},
    members: [{ sub: SUB, email: "alice@example.com", role: "owner" }],
    devices: [{ id: "ab".repeat(32), sub: SUB, kind: "app", label: "this", sign_key: signer.id }],
    passkeys: [], stations: [], gateways: [],
  }));
  const off = signer.sign(nextEntry("ws", { seq: 0, hash: entryHash(g), genesis: entryHash(g) }, 1001, "disable", {}));
  const head = { seq: 1, hash: entryHash(off), genesis: entryHash(g) };
  station.ws.entries = [g, off];
  station.ws.head = head;
  inner.data.put("lock", "ws", { head, entries: [g, off], requests: [] });
  c.cloud.also = { ...c.cloud.also, lock: head };
}

/// How each station's stream went on as it was opened again (`stations.snapshot`: read afresh; an `also` part's
/// `resumed`: gone on from where it was after being away), from now on.
function streamsSeen(c: Awaited<ReturnType<typeof hubCore>>) {
  const sync = c.core.inner.stations;
  const seen = { afresh: [] as string[], away: [] as string[] };
  const snapshot = sync.snapshot.bind(sync);
  sync.snapshot = (address, parent) => {
    seen.afresh.push(address);
    snapshot(address, parent);
  };
  sync.also.push({ read: () => Effect.void, event: () => {}, resume: true, resumed: (address) => Effect.sync(() => void seen.away.push(address)) });
  return seen;
}

/// The paths of the streams open now, by the station each is of (as the wire is shared, in the order opened).
const openStreams = (c: Awaited<ReturnType<typeof hubCore>>) => c.streams.filter((s) => !s.closed).map((s) => s.path);

for (const settled of [false, true]) {
  test(`behind a Hub (${settled ? "a lock turned off, the person's own pinned" : "no lock"}): the shell's \`lock\`, 65 quiet seconds, the stations' page and the settings' read no lock and dial nothing; each host=1 is handed over`, async () => {
    const station = lockStation();
    const pinned = settled ? await begun(station) : null;
    const before = { ...station.n };
    const p2p: string[] = [];
    const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: pinned?.host, cloud: pinned?.cloud, stations: STATIONS, p2p });
    try {
      if (settled) {
        await heldOff(c, station);
        await c.host.time.pass(1_000);
        assert.equal(offSettled(c.core.inner, "ws"), true, "a lock turned off, nothing saying it moved on");
        assert.equal(c.core.inner.adb.personal().standing(SUB), "member", "the person's own lock pinned");
      }
      const ui = c.core.connect();
      // The app's frame: its chats and the lock its bars, its rails and the settings' list read in every frame.
      subscribe(c.core, ui, 1, { topic: "chats", workspace: "ws" });
      subscribe(c.core, ui, 2, { topic: "lock", workspace: "ws" });
      await c.host.time.pass(2_000);
      assert.equal(openStreams(c).length, STATIONS.length, "a stream for each station, by the Hub");
      assert.ok(openStreams(c).every((path) => !path.includes("host=1")));
      const seen = streamsSeen(c);
      // 65 seconds: nothing told on any of the streams (the Hub's pings keep them, `noping=1`), the Hub heard.
      await c.host.time.pass(65_000, 5_000);
      // 工作站列表: every station's meters (`host=1`), its rigs, its devices, the Hub's row.
      subscribe(c.core, ui, 3, { topic: "stations", scope: "ws" });
      for (const [i, id] of STATIONS.entries()) subscribe(c.core, ui, 10 + i, { topic: "stationNet", station: `ws/${id}` });
      subscribe(c.core, ui, 4, { topic: "rigs", workspace: "ws" });
      subscribe(c.core, ui, 5, { topic: "devices", workspace: "ws" });
      subscribe(c.core, ui, 6, { topic: "hub", scope: "ws" });
      await c.host.time.pass(3_000);
      assert.equal(openStreams(c).filter((path) => path.includes("host=1")).length, STATIONS.length, "each station's stream asks host=1 now");
      // 设置: its list reads the lock and the vaults.
      subscribe(c.core, ui, 7, { topic: "lock", workspace: "ws" });
      subscribe(c.core, ui, 8, { topic: "vaults", workspace: "ws" });
      await c.host.time.pass(3_000);
      assert.deepEqual(seen, { afresh: [], away: [] }, "every host=1 handed over quietly: no station read afresh, none gone on as after being away");
      assert.deepEqual(
        { person: station.n.person - before.person, lock: station.n.lock - before.lock, devices: station.n.devices - before.devices, locks: station.n.locks - before.locks },
        { person: 0, lock: 0, devices: 0, locks: 0 },
        "no GET /lock, /lock/person, /lock/devices nor /lock/heads of any station",
      );
      assert.deepEqual(p2p, [], "nothing asked that only a P2P link carries");
      assert.equal(c.core.inner.meshNow(), null, "no mesh endpoint brought up: nothing dialed");
    } finally {
      c.core.close();
    }
  });
}

test("behind a Hub, `lockLive` shown reads the lock, the person's own and the devices of the stations; let go of, it decides nothing more", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    await c.host.time.pass(2_000);
    const quiet = { ...station.n };
    assert.equal(station.n.locks - quiet.locks, 0);
    // 设置 › 安全 (or the vault, or waiting to be let in) shown.
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - quiet.lock >= 1, "the lock read of the station");
    assert.ok(station.n.person - quiet.person >= 1, "the person's own lock read of it");
    assert.ok(station.n.devices - quiet.devices >= 1, "the devices that came to it read");
    // Shown, a stream opened again reads the person's own lock of it (a decision shown: `backgroundRead`'s `shown`).
    const shown = station.n.person;
    await streamsAgain(c, 1);
    assert.ok(station.n.person - shown >= 1, "a stream opened again while it shows reads it");
    // Let go of: at once no decision shown, the streams opened again reading nothing.
    c.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await c.host.time.pass(1_000);
    const after = { ...station.n };
    await streamsAgain(c, 4);
    assert.equal(station.n.locks - after.locks, 0, "0 lock routes for 4 streams again once let go of");
    assert.equal(c.core.inner.meshNow(), null);
  } finally {
    c.core.close();
  }
});

test("behind a Hub with no P2P link up, the reads a decision waits on say they may dial: `lockLive` reads all it read before", async () => {
  const station = lockStation();
  const { host, cloud } = await begun(station);
  const refused: string[] = [];
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, from: host, cloud, notDialed: "unmarked", refused });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    await c.host.time.pass(2_000);
    const quiet = { ...station.n };
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    await c.host.time.pass(2_000);
    assert.ok(station.n.lock - quiet.lock >= 1, "the lock read of the station");
    assert.ok(station.n.person - quiet.person >= 1, "the person's own lock read of it");
    assert.ok(station.n.devices - quiet.devices >= 1, "the devices that came to it read");
    assert.deepEqual(refused, [], "no read a decision waits on left unmarked");
  } finally {
    c.core.close();
  }
});

test("a lock read answered `p2p_not_dialed` is no answer: the lock held stays, never taken as none", async () => {
  const station = lockStation();
  const refused: string[] = [];
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, notDialed: "all", refused });
  try {
    const inner = c.core.inner;
    await heldOff(c, station);
    await c.host.time.pass(1_000);
    const was = held(inner, "ws");
    assert.ok(was?.head);
    // The station now says it keeps none: were the refusal taken as its word, the lock held would go.
    station.ws.head = null;
    station.ws.entries = [];
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "lock", workspace: "ws" });
    subscribe(c.core, ui, 2, { topic: "lockLive", workspace: "ws" });
    c.push("lock", { workspace: "ws", head: { ...was.head, seq: was.head.seq + 1, hash: "dd".repeat(32) } });
    await c.host.time.pass(5_000);
    assert.ok(refused.some((r) => r.startsWith("st GET /lock")), "the lock asked, and refused undialed");
    assert.equal(station.n.lock, 0, "nothing reached the station");
    assert.deepEqual(held(inner, "ws")?.head, was.head, "the head held stands");
  } finally {
    c.core.close();
  }
});

test("behind a Hub under suspicion (a probe unanswered a whole wake), a stream asked host=1 is not handed over: the station read afresh", async () => {
  const station = lockStation();
  const alive = { value: true };
  const c = await hubCore(station, { configured: true, path: "hub" }, { app: true, alive });
  try {
    const ui = c.core.connect();
    subscribe(c.core, ui, 1, { topic: "chats", workspace: "ws" });
    await c.host.time.pass(2_000);
    const seen = streamsSeen(c);
    await c.host.time.pass(65_000, 5_000);
    alive.value = false;
    subscribe(c.core, ui, 2, { topic: "stationNet", station: "ws/st" });
    await c.host.time.pass(3_000);
    assert.ok(openStreams(c).some((path) => path.includes("host=1")));
    assert.deepEqual(seen.afresh, ["ws/st"], "what the stream may have missed read: the station read afresh");
    // The Hub heard again: the next one handed over.
    alive.value = true;
    c.core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await c.host.time.pass(130_000, 5_000);
    assert.ok(openStreams(c).every((path) => !path.includes("host=1")), "host=1 let go of");
    assert.deepEqual(seen.afresh, ["ws/st"], "handed over, the Hub heard: nothing read afresh");
  } finally {
    c.core.close();
  }
});
