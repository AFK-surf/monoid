// A workspace whose chain moved to its people's own logs (station/test/lock-roster4-model.ts D1, D2, D5), made with
// real keys for the station's own code (lock-bodies.test.ts, lock-moved.test.ts): its old chain (owner alice, bob an
// admin, carol a member; two stations), each person's own log, the statements alice's log (the root) and bob's say as
// `ws {t, h}` entries with their bodies apart, and the chain's `moved {root}`.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endpointBytes, entryHash } from "../../shared/lock.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { lockPartRoute } from "../src/mesh/serve.ts";
import { type Key, Log, WS, ed, signed } from "./support/lock/moved-log.ts";

export * from "./support/lock/moved-log.ts";

export const WS2 = "01HOTHEROTHEROTHEROTHEROTH";

/// The world: the old chain's people and stations, their logs, and the old chain up to its `moved` (not yet given).
export function world(ws = WS) {
  const alice = new Log("alice"), bob = new Log("bob"), carol = new Log("carol");
  const stations = [ed(), ed(), ed()];
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [["alice", "owner"], ["bob", "admin"], ["carol", "member"]].map(([sub, role]) => ({ sub, email: `${sub}@x`, role })),
    devices: [alice, bob, carol].map((l) => ({ id: l.app.base.hex, sub: l.sub, kind: "app", label: l.sub, sign_key: l.app.signer.id })),
    passkeys: [], stations: stations.slice(0, 2).map((s, i) => ({ key: s.hex, name: `s${i}` })), gateways: [],
  };
  const first = signed({ v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis", body }, alice.app.signer);
  const moved = signed({ v: 1, ws, seq: 1, prev: entryHash(first), at: 1000, kind: "moved", body: { root: alice.genesis } }, alice.app.signer);
  const settings = { origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] } };
  return { ws, alice, bob, carol, stations, first, moved, settings };
}
export type World = ReturnType<typeof world>;

/// The statements of a handover: alice opens the workspace (D3), lets bob in as an admin and carol as a member by
/// their logs, and names stations s0 and s1; bob names no one yet.
export function handover(w: World) {
  const open = w.alice.say("open", { ...w.settings, email: "alice@x" }, w.ws);
  const bob = w.alice.say("member", { sub: "bob", email: "bob@x", lock: w.bob.genesis, role: "admin" }, w.ws);
  const carol = w.alice.say("member", { sub: "carol", email: "carol@x", lock: w.carol.genesis, role: "member" }, w.ws);
  const s0 = w.alice.say("station", { key: w.stations[0]!.hex }, w.ws);
  const s1 = w.alice.say("station", { key: w.stations[1]!.hex }, w.ws);
  return { open, bob, carol, s0, s1 };
}

/// Station `i` of the workspace, its old chain pinned (and, when `moved`, the chain's `moved` taken).
export function station(w: World, i = 0, moved = true): Cloud {
  const data = mkdtempSync(join(tmpdir(), "lock-moved-"));
  writeState(data, {
    origin: "https://app.still.fail", station: w.stations[i]!.hex, workspace: w.ws, workspace_name: "Team", name: `s${i}`, relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: w.stations.map((s, j) => ({ id: s.hex, name: `s${j}` })), revocations: [],
  });
  const c = new Cloud(data, false);
  c.takeLock([w.first]);
  if (moved) c.takeLock([w.first, w.moved], null, true);
  return c;
}

/// What a device brings a station: its person's log and the bodies of its statements, as its app device brings them
/// (POST /lock/person on a connection of that device's in `ws`, mesh/serve.ts `lockPartRoute`: the log taken as its
/// person's, the bodies as the rules take them). Its answer's status and body; a station that does not take the log
/// at all (not 200) fails the test here, where it was brought.
export function bring(c: Cloud, log: Log, bodies = true, ws = WS): [number, unknown] {
  const said = { chain: log.entries, ...(bodies ? { bodies: [...log.bodies.values()].filter((b) => b.ws === ws) } : {}) };
  const out = lockPartRoute(c, "person", "POST", Buffer.from(JSON.stringify(said)), viewerOf(log.sub, log.app, "member", ws) as never);
  if (out[0] !== 200) throw new Error(`the station did not take ${log.sub}'s log: ${out[0]} ${JSON.stringify(out[1])}`);
  return out;
}

/// A member's device as a connection of it shows itself: its credential's viewer, its base key's proof of the endpoint.
export const viewerOf = (sub: string, d: { base: Key }, role = "member", workspace = WS) => {
  const endpoint = ed().hex;
  return { sub, email: `${sub}@x`, name: sub, role, workspace, device: endpoint, lockDevice: { base: d.base.hex, proof: d.base.sign(endpointBytes(workspace, endpoint)) } };
};
