// A vault's secret used on another station of the workspace ( 在另一台 station 上用; src/vault/secrets.ts
// `heard`): a grant asked for that station runs its commands there, in the chat's directory on it, and nowhere else; a
// secret to keep read there. Two stations' Secrets ask each other directly, as the station transport would carry it.
// Nothing waits on time: a request's answer is awaited once it is decided, a command's once it has ended.
import { type Why, isWhy, textOf } from "../src/vault/why.ts";
const plainItem = (v: PlainItem | Why): PlainItem => {
  assert.ok(!isWhy(v));
  return v;
};
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PLAIN, type PlainItem, PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import type { Json } from "../src/store/store.ts";

const WS = "ws1";
const TOKEN = "tok-elsewhere-0123456789abcdef";
const tick = () => new Promise((r) => setImmediate(r));

/// Two stations: `here` (cedar, where the chat is) and `there` (orchard), each with its Secrets, asking each other.
function stations() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vault-elsewhere-")));
  const cards: { text: string; card: any }[] = [];
  const told: string[] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", ws: null, workspace: join(dir, "here"), archivedAt: null } : null),
      starter: () => "bob@x.com",
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      withdrawCard: () => true,
      restateCard: () => true,
      insertMessage: (m: { text: string; card: unknown }) => (cards.push({ text: m.text, card: m.card }), [1]),
      subscribe: () => () => {},
    },
    chat: () => ({ post: async () => "1.0" }),
    shared: () => {},
    notify: (_k: string, text: string) => void told.push(text),
  };
  const rooms: string[] = [];
  const clock = { now: 1_000_000 };
  // What cedar's asks of orchard fail with, when set: its link gone, or orchard from before a method.
  const link = { fails: null as string | null };
  const made = (name: string, peer: (given: string) => { id: string; name: string } | null, ask: (station: string, request: Json) => Promise<Json>) => {
    const db = new DatabaseSync(":memory:");
    return new Secrets({
      db, vaults: new VaultStore(db), plain: new PlainStore(db), home: () => WS, hub: hub as never, data: join(dir, name), lock: () => null, now: () => clock.now,
      peer, ask, workOf: (ws, from, session) => (rooms.push(`${ws}/${from}/${session}`), join(dir, name, "room")),
    });
  };
  // cedar names orchard; orchard is asked by cedar. A station that is not there is refused, as the transport would.
  const orchard = { id: "st-orchard", name: "orchard" };
  let here: Secrets;
  const there: Secrets = made("there", () => null, (station, request) => here.heard("st-orchard", WS, request));
  here = made(
    "here",
    (given) => {
      if (given === "cedar") return null;
      if (given.toLowerCase() === "orchard" || given === orchard.id) return orchard;
      throw new Error(`no station ${given} in this station's workspaces`);
    },
    async (station, request) => {
      if (station !== orchard.id) throw new Error("peer is not another station in this workspace");
      if (link.fails) throw new Error(link.fails);
      return there.heard("st-cedar", WS, request);
    },
  );
  return { dir, cards, told, rooms, here, there, clock, link };
}

test("a grant asked for another station: its commands run there, in the chat's directory, the value hidden; nowhere else", async () => {
  const s = stations();
  try {
    // bob's token, kept without security mode on cedar.
    const kept = s.here.save("s1", { name: "Router", kind: "token", reason: "keep", value: TOKEN, env: "ROUTER_TOKEN", cwd: s.dir });
    await tick();
    const [toKeep] = s.here.pending(WS, null, { sub: "bob", email: "bob@x.com" });
    assert.ok(!isWhy(s.here.savedPlainWhy(WS, null, "bob@x.com", { request: toKeep!.id })));
    await kept;

    await assert.rejects(s.here.ask("s1", { item: "Router", reason: "x", station: "mini" }), /no station mini/);
    const asked = s.here.ask("s1", { item: "Router", reason: "read the router's counters", command: "curl …", station: "orchard" });
    await tick();
    const [r] = s.here.pending(WS, null, { sub: "bob", email: "bob@x.com" });
    assert.deepEqual(r!.runOn, { id: "st-orchard", name: "orchard" });
    assert.match(s.cards.at(-1)!.text, /运行在：orchard/);
    assert.equal(s.cards.at(-1)!.card.vault.station, "orchard");
    assert.equal(textOf(s.here.grantPlainWhy(WS, null, "bob@x.com", { request: r!.id, scope: "hour", timeout: { kind: "idle", seconds: 3600 } })), null);
    await asked;
    assert.match(s.told.at(-1)!, /Its commands run on orchard/);

    // Run there: in the chat's directory on orchard, the value in its variable, hidden in what comes back.
    s.clock.now += 3000_000;
    const out = await s.here.run("s1", { grant: r!.id, command: 'pwd; echo "token=$ROUTER_TOKEN"', cwd: join(s.dir, "here"), timeoutMs: 60_000 });
    assert.match(out, /^exit code 0/);
    assert.ok(out.includes(join(s.dir, "there", "room")), out);
    assert.ok(out.includes("token=[已隐藏]") && !out.includes(TOKEN), out);
    assert.deepEqual(s.rooms, [`${WS}/st-cedar/s1`]);
    assert.equal((s.here.keeper.usable("s1", r!.id) as { until: number }).until, 7600, "the remote use renewed the source grant");
    // A directory under it; never above it.
    const sub = await s.here.run("s1", { grant: r!.id, command: "pwd", cwd: join(s.dir, "here", "logs"), under: "logs", timeoutMs: 60_000 });
    assert.ok(sub.includes(join(s.dir, "there", "room", "logs")), sub);
    await assert.rejects(s.here.run("s1", { grant: r!.id, command: "pwd", cwd: s.dir, under: "../x", timeoutMs: 60_000 }), /inside the session's directory/);
    // Named the same station, or not at all; not this one.
    assert.match(await s.here.run("s1", { grant: r!.id, command: "true", cwd: s.dir, station: "ORCHARD", timeoutMs: 60_000 }), /^exit code 0/);
    await assert.rejects(s.here.run("s1", { grant: r!.id, command: "true", cwd: s.dir, station: "cedar" }), /for commands on orchard/);

    // A grant for this station is not taken elsewhere.
    const local = s.here.ask("s1", { item: "Router", reason: "here" });
    await tick();
    const [mine] = s.here.pending(WS, null, { sub: "bob", email: "bob@x.com" });
    assert.equal(textOf(s.here.grantPlainWhy(WS, null, "bob@x.com", { request: mine!.id, scope: "hour", timeout: { kind: "idle", seconds: 3600 } })), null);
    await local;
    await assert.rejects(s.here.run("s1", { grant: mine!.id, command: "true", cwd: s.dir, station: "orchard" }), /ask again with secret_use \{station: "orchard"\}/);

    // Only the station a command was sent to says how it ended.
    await assert.rejects(s.here.heard("st-other", WS, { method: "vault.done", id: "x_01HZZZZZZZZZZZZZZZZZZZZZZZ", result: {} }), /no such command/);
    await assert.rejects(s.there.heard("st-cedar", WS, { method: "vault.run", id: "x_01HZZZZZZZZZZZZZZZZZZZZZZZ", session: "s1", command: "true", mode: "env", grant: "r_1", secret: { kind: "token", fields: {} } }), /holds no value/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a timed grant on a station not reached says so; only one that answers it does not know the question is too old", async () => {
  const s = stations();
  try {
    const kept = s.here.save("s1", { name: "Router", kind: "token", reason: "keep", value: TOKEN, env: "ROUTER_TOKEN", cwd: s.dir });
    await tick();
    const [toKeep] = s.here.pending(WS, null, { sub: "bob", email: "bob@x.com" });
    assert.ok(!isWhy(s.here.savedPlainWhy(WS, null, "bob@x.com", { request: toKeep!.id })));
    await kept;
    const asked = s.here.ask("s1", { item: "Router", reason: "x", command: "true", station: "orchard" });
    await tick();
    const [r] = s.here.pending(WS, null, { sub: "bob", email: "bob@x.com" });
    assert.equal(textOf(s.here.grantPlainWhy(WS, null, "bob@x.com", { request: r!.id, scope: "hour", timeout: { kind: "idle", seconds: 3600 } })), null);
    await asked;
    const run = () => s.here.run("s1", { grant: r!.id, command: "true", cwd: join(s.dir, "here"), timeoutMs: 60_000 });

    // Its link gone (2026-11-16: a station on the newest stable release was said to need an update).
    s.link.fails = "the other station's connection was gone: the request got no answer from it";
    await assert.rejects(run(), (e: Error) => /orchard could not be reached \(the other station's connection was gone/.test(e.message) && !/update/.test(e.message));
    // A station from before timed grants answers the question as a method it does not know.
    s.link.fails = "unknown method vault.capabilities";
    await assert.rejects(run(), /orchard needs an update before a timed grant can run there/);
    s.link.fails = null;
    assert.match(await run(), /^exit code 0/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test("a secret to keep read on another station: its command runs there; the value comes back to be kept, never shown", async () => {
  const s = stations();
  try {
    process.env.TOKEN_ON_ORCHARD = TOKEN;
    const made = new Promise<any>((resolve) => s.here.listen((r) => r.status === "pending" && resolve(r)));
    void s.here.save("s1", { name: "1Password item", kind: "token", reason: "keep it", command: 'printf "%s" "$TOKEN_ON_ORCHARD"', station: "orchard", cwd: s.dir });
    const r = await made;
    delete process.env.TOKEN_ON_ORCHARD;
    assert.deepEqual(r.runOn, { id: "st-orchard", name: "orchard" });
    assert.equal(s.cards.at(-1)!.card.vault.station, "orchard");
    assert.ok(!JSON.stringify(r).includes(TOKEN));
    const item = plainItem(s.here.savedPlainWhy(WS, null, "bob@x.com", { request: r.id }));
    assert.ok(item.fields.value === TOKEN && r.vault === PLAIN);
    // One whose command fails there says so, the value hidden.
    await assert.rejects(
      s.here.save("s1", { name: "Bad", kind: "token", reason: "x", command: `printf '${TOKEN}'; echo "oops ${TOKEN}" >&2; exit 2`, station: "orchard", cwd: s.dir }),
      (e: Error) => /exit code 2/.test(e.message) && e.message.includes("oops [已隐藏]") && !e.message.includes(TOKEN),
    );
    await assert.rejects(s.here.save("s1", { name: "V", kind: "token", reason: "x", value: "v", station: "orchard", cwd: s.dir }), /give command/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
