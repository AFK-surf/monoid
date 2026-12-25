// Which station a release laid out by a test runs: the launcher starts `station/stillfail-station-pion` alone, so the
// Node station is run by putting `fake/node-engine.sh` there (its `main.js` beside it).
import { chmodSync, copyFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/// The Node station as the launcher's program (Unix).
export const nodeEngine = fileURLToPath(new URL("./fake/node-engine.sh", import.meta.url));

/// The station a run of this checkout's build gives its launcher (`STILLFAIL_STATION_PION`): the one named to the run,
/// else the Node station of its `station/dist`.
export const stationProgram = process.env.STILLFAIL_STATION_PION || nodeEngine;

/// `program` put in place in `<app>/station` as an update puts one, renamed over the one running: written into, it is busy.
export function installEngine(app: string, program: string) {
  const at = join(app, "station", "stillfail-station-pion");
  rmSync(`${at}.next`, { force: true });
  copyFileSync(program, `${at}.next`);
  chmodSync(`${at}.next`, 0o755);
  renameSync(`${at}.next`, at);
}
