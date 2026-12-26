// The moved workspace of support/lock/moved-world.ts on the station's own code (lock-bodies.test.ts, lock-moved.test.ts):
// a station that keeps it, and what a device brings one.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cloud, writeState } from "../src/cloud/state.ts";
import { lockPartRoute } from "../src/mesh/serve.ts";
import { Log, WS, type World, viewerOf } from "./support/lock/moved-world.ts";

export * from "./support/lock/moved-world.ts";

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
