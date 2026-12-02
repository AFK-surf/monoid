// The full Pion station (`stillfail-station-pion`, pion/station-host) as the tests run it: the program
// STILLFAIL_MB_STATION_BIN names (pion-station-main.yml, scripts/pion-station-e2e-gate.mjs), run as it is, its readers
// what STILLFAIL_MB_READER names where that is set. Without it these tests skip.
import { existsSync } from "node:fs";

/// The program, or null where STILLFAIL_MB_STATION_BIN names none (a test skips, saying so).
export function mbStationBinary(): string | null {
  const given = process.env.STILLFAIL_MB_STATION_BIN;
  if (given === undefined || given === "") return null;
  if (!existsSync(given)) throw new Error(`STILLFAIL_MB_STATION_BIN does not exist: ${given}`);
  return given;
}

/// Why a test of the full Pion station is skipped here.
export const NO_STATION = "the full Pion station is not given here (STILLFAIL_MB_STATION_BIN)";
