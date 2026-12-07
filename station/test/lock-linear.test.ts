// A workspace's lock that did not move, its members bound to their own logs (`person`): each bound member's devices
// are what their log says now (Cloud `linearOf`, rules/src/lock/linear.mbt), so a device taken off the log, or a web
// page approved or taken off there, counts in every workspace that binds them at once, with nothing written on any
// workspace's chain; a member bound to no log keeps what the chain says of them; one whose log is not kept here is let
// in by none of theirs until it comes, and the station asks for it (`needs`). And the lock's `settings`, an owner's.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { type Entry, LockRefusal, endpointBytes, entryHash } from "../../shared/lock.ts";
import { Cloud, personChainsOf, writeState } from "../src/cloud/state.ts";
import { wall } from "../src/ops/fibers.ts";
import { inLock, stillIn } from "../src/mesh/serve.ts";
import { bases, key, signers } from "./lock-chains.ts";
import { AT, SUB, WS, after, bobLog, bobOld, bobPhone, bobWeb, carolWeb, linearChain } from "./lock-linear.ts";

const NOW = AT + 3600;
mock.method(wall, "now", () => NOW * 1000);
const station = key(60);
type Base = { hex: string; sign: (b: Buffer) => string };

function stationOf(chain: Entry[], logs: Entry[][] = [], ws = WS): Cloud {
  const data = mkdtempSync(join(tmpdir(), "lock-linear-"));
  writeState(data, {
    origin: "https://app.still.fail", station: station.hex, workspace: ws, workspace_name: "Team", name: "s0", relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: [{ id: station.hex, name: "s0" }], revocations: [],
  });
  const c = new Cloud(data, false);
  c.takeLock(chain);
  for (const log of logs) give(c, log);
  return c;
}
const give = (c: Cloud, log: Entry[]) => personChainsOf(c).take(entryHash(log[0]!), SUB.bob, log, null, true);

let endpoints = 900;
const as = (sub: string, base: Base, ws = WS) => {
  const endpoint = key(endpoints++).hex;
  return { viewer: { sub, email: `${sub}@x`, name: sub, role: "member", workspace: ws, device: endpoint, lockDevice: { base: base.hex, proof: base.sign(endpointBytes(ws, endpoint)) } }, exp: NOW + 86400, iat: NOW, sid: "s" };
};
const lets = (c: Cloud, sub: string, base: Base) => {
  const a = as(sub, base) as never;
  try {
    inLock(c, a, "member", (a as { viewer: { device: string } }).viewer.device);
    return true;
  } catch (e) {
    if (e instanceof LockRefusal) return false;
    throw e;
  }
};
const devices = (c: Cloud) => [...c.locked()!.state!.devices.values()].map((d) => `${d.sub}:${d.kind}:${d.id.slice(0, 6)}`).sort();

test("a bound member's devices are their log's: an app device taken off it is out at once, nothing written on the workspace's chain; a device only the chain names never in", () => {
  const chain = linearChain();
  const c = stationOf(chain, [bobLog(["phone"])]);
  assert.equal(lets(c, SUB.bob, bases[1]!), true, "laptop, on his log");
  assert.equal(lets(c, SUB.bob, bobPhone), true, "phone, on his log alone, never on the chain");
  assert.equal(lets(c, SUB.bob, bobOld), false, "the old device the chain names and his log never did");
  assert.equal(c.vaultLock()?.devices.has(bobOld.hex), false, "nor does it sign the vault's things");
  const laptop = as(SUB.bob, bases[1]!) as never;
  const admitted = inLock(c, laptop, "member", (laptop as { viewer: { device: string } }).viewer.device);
  const word = c.forceWord(null);
  give(c, bobLog(["phone", "laptop.remove"]));
  assert.equal(c.chain()!.state!.head, entryHash(chain.at(-1)!), "the workspace's chain as it was");
  assert.notEqual(c.forceWord(null), word, "told: the state in force changed");
  assert.throws(() => stillIn(c, admitted, "member", (laptop as { viewer: { device: string } }).viewer.device), LockRefusal, "the laptop's connection closes");
  assert.equal(lets(c, SUB.bob, bases[1]!), false);
  assert.equal(lets(c, SUB.bob, bobPhone), true);
});

test("a web page approved on a bound member's log counts in every workspace that binds them, and is out of each as it is taken off or runs out", () => {
  const WS2 = "01HRULESRULESRULESRULESRU2";
  const a = stationOf(linearChain(), [bobLog(["phone"])]);
  const b = stationOf(linearChain(true, [], WS2), [bobLog(["phone"])], WS2);
  const letsIn = (c: Cloud, ws: string) => {
    const v = as(SUB.bob, bobWeb, ws) as never;
    try {
      return inLock(c, v, "member", (v as { viewer: { device: string } }).viewer.device).viewer.lockId === bobWeb.hex;
    } catch (e) {
      if (e instanceof LockRefusal) return false;
      throw e;
    }
  };
  assert.equal(letsIn(a, WS), false);
  assert.equal(letsIn(b, WS2), false);
  for (const c of [a, b]) give(c, bobLog(["phone", "web"]));
  assert.equal(letsIn(a, WS), true, "approved once on his log: in this workspace");
  assert.equal(letsIn(b, WS2), true, "and in the other one, at once");
  for (const c of [a, b]) give(c, bobLog(["phone", "web", "web.remove"]));
  assert.equal(letsIn(a, WS), false, "taken off his log: out of this one");
  assert.equal(letsIn(b, WS2), false, "and out of the other one");
  const later = stationOf(linearChain(), [bobLog(["phone", "web"])]);
  assert.equal(letsIn(later, WS), true);
  mock.method(wall, "now", () => (AT + 31 * 86400) * 1000);
  try {
    assert.equal(letsIn(later, WS), false, "run out by this station's clock");
  } finally {
    mock.method(wall, "now", () => NOW * 1000);
  }
});

test("a member bound to no log keeps what the chain says of them; a chain binding nobody is the chain's state itself", () => {
  const c = stationOf(linearChain(), [bobLog()]);
  assert.equal(lets(c, SUB.carol, bases[2]!), true, "carol's app");
  assert.ok(devices(c).includes(`carol:web:${carolWeb.hex.slice(0, 6)}`), "carol's web page");
  assert.equal(lets(c, SUB.alice, bases[0]!), true, "alice's app");
  const none = stationOf(linearChain(false), []);
  assert.equal(none.locked(), none.chain(), "nobody bound: the kept lock itself");
  assert.equal(none.needs(null).size, 0);
  assert.equal(none.forceWord(null), "");
  assert.equal(lets(none, SUB.bob, bobOld), true, "unbound, the chain's own device");
});

test("a bound member whose log is not kept here: none of theirs let in, the others are, and the station names the log it needs", () => {
  const chain = linearChain();
  const c = stationOf(chain, []);
  const root = entryHash(bobLog()[0]!);
  assert.deepEqual([...c.needs(null)], [root], "bob's log needed");
  assert.equal(lets(c, SUB.bob, bases[1]!), false, "fail closed for bob");
  assert.equal(lets(c, SUB.bob, bobOld), false);
  assert.equal(lets(c, SUB.alice, bases[0]!), true, "alice still in");
  assert.equal(lets(c, SUB.carol, bases[2]!), true, "carol still in");
  give(c, bobLog());
  assert.equal(lets(c, SUB.bob, bases[1]!), true, "in once his log came");
  assert.deepEqual(c.logsOf(null).includes(root), true, "his log given to devices as before a move");
});

test("the lock's settings: an owner's changes its origins, rp_id and the control plane's keys; nobody else's", () => {
  const settings = { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build", cloud_keys: { keys: [{ kid: "m1" }] } };
  const c = stationOf(linearChain(true, [after("settings", settings, signers[0]!)]), [bobLog()]);
  const s = c.locked()!.state!;
  assert.deepEqual(s.origins, settings.origins);
  assert.equal(s.rp_id, settings.rp_id);
  assert.deepEqual(c.grantKeys(), settings.cloud_keys);
  const kept = stationOf(linearChain(true, [after("settings", { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build" }, signers[0]!)]));
  assert.deepEqual(kept.chain()!.state!.cloud_keys, { keys: [] }, "the keys as they were where it says none");
  for (const [what, e] of [["a member's", after("settings", settings, signers[1]!)], ["no origins", after("settings", { origins: [], rp_id: "x" }, signers[0]!)]] as const) {
    const refused = stationOf(linearChain(true, [e]));
    assert.equal(refused.chain()!.state!.seq, 1, `${what}: not taken`);
    assert.deepEqual(refused.chain()!.state!.origins, ["https://app.still.fail"], `${what}: the origins as they were`);
  }
});
