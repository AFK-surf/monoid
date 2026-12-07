import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { FreshWatch, type AppFreshSpan, type FreshCatching, type FreshVia, type StationFreshSpan } from "../src/station/fresh.ts";

type Step = {
  at: number;
  wall: number;
  op: "shown" | "wake" | "link" | "try" | "backoff" | "heard" | "deadline" | "focus";
  shown?: boolean;
  away_ms?: number;
  network?: boolean;
  retry?: boolean;
  station?: string;
  inScope?: boolean;
  presumedOff?: boolean;
  state?: string;
  cause?: string;
  catching?: FreshCatching;
  behind?: number;
  resumed?: boolean;
  via?: FreshVia;
  ms?: number;
  seldom?: boolean;
};

type Fixture = {
  name: string;
  steps: Step[];
  expectApp: AppFreshSpan[];
  expectStation: StationFreshSpan[];
};

const fixturePath = path.resolve(import.meta.dirname, "../../../shared/fixtures/fresh-cases.json");
const cases = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Fixture[];

for (const c of cases) {
  test(`fresh fixture: ${c.name}`, () => {
    const apps: AppFreshSpan[] = [];
    const stations: StationFreshSpan[] = [];
    let armed = 0;
    let cancelled = 0;
    const watch = new FreshWatch({
      onApp: (s) => apps.push(s),
      onStation: (s) => stations.push(s),
      armDeadline: () => { armed++; },
      cancelDeadline: () => { cancelled++; },
    });
    for (const step of c.steps) {
      switch (step.op) {
        case "shown":
          watch.onShown(Boolean(step.shown), step.at, step.wall);
          break;
        case "wake":
          watch.onWake(step.away_ms ?? 0, Boolean(step.network), Boolean(step.retry), step.at, step.wall);
          break;
        case "focus":
          watch.onWorkspaceFocus(step.at, step.wall);
          break;
        case "link":
          watch.onLink(step.station!, {
            inScope: step.inScope ?? true,
            presumedOff: step.presumedOff ?? false,
            state: step.state ?? "connecting",
            cause: step.cause,
            catching: step.catching ?? "none",
            behind: step.behind ?? 0,
            resumed: step.resumed,
            via: step.via,
          }, step.at, step.wall);
          break;
        case "try":
          watch.onTry(step.station!);
          break;
        case "backoff":
          watch.onBackoff(step.station!, step.ms ?? 0, Boolean(step.seldom));
          break;
        case "heard":
          watch.onHeard(step.station!, step.at, step.wall);
          break;
        case "deadline":
          watch.onDeadline(step.at, step.wall);
          break;
      }
    }
    assert.deepEqual(apps, c.expectApp, `app.fresh mismatch in ${c.name}`);
    assert.deepEqual(stations, c.expectStation, `station.fresh mismatch in ${c.name}`);
    assert.equal(armed, cancelled, `deadline timer leaked in ${c.name}`);
  });
}
