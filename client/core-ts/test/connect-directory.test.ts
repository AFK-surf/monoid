// The connects of a station that is down as the stations up know them (src/views/connect-directory.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryStations, offlineConnects, targetsOf } from "../src/views/connect-directory.ts";

const claim = (id: string, holder: string, epoch: number, extra: Record<string, unknown> = {}) => ({
  id, origin: "c", local: `${id}@c`, kind: "slack", name: id, botImage: null, team: null, mode: "multi-session", allowlist: null, holder, epoch, ...extra,
});
const st = (id: string, online: boolean) => ({ address: `ws/${id}`, id, name: `${id}-station`, online });

test("the_highest_term_stands_and_a_tie_is_settled_the_same_whatever_the_order", () => {
  const stations = directoryStations([st("a", true), st("b", true), st("c", false)], []);
  const one = claim("x", "c", 4, { name: "late" });
  const two = claim("x", "d", 4, { name: "other", local: "x@c" });
  const older = claim("x", "c", 2, { name: "old" });
  const shown = (a: unknown[], b: unknown[]) =>
    offlineConnects(stations, new Map([["ws/a", { connects: [], directory: a }], ["ws/b", { connects: [], directory: b }]]), new Set(), "ws").map((o) => [o.claim.name, o.station]);
  assert.deepEqual(shown([older, one], [two]), [["late", "ws/c"]]);
  assert.deepEqual(shown([two], [one, older]), [["late", "ws/c"]]);
});

test("a_hub_connect_or_one_a_station_up_runs_is_never_shown_offline", () => {
  const stations = directoryStations([st("a", true), st("c", false)], []);
  const directory = [
    claim("hub1", "hub", 9), claim("hosted", "c", 1, { hubHosted: true }), claim("byhub", "c", 1), claim("moved", "c", 1),
    claim("own", "a", 1, { origin: "a", local: "own" }), claim("held", "c", 1),
  ];
  const parts = new Map([["ws/a", { connects: [{ id: "own" }, { id: "moved@c" }], directory }]]);
  const out = offlineConnects(stations, parts, new Set(["byhub"]), "ws");
  assert.deepEqual(out.map((o) => o.claim.id), ["held"]);
});

test("a_holder_not_listed_is_named_by_its_id_and_its_connects_may_go_to_full_stations_alone", () => {
  const stations = directoryStations([st("a", true), st("r", true), st("t", true), st("c", false)], [{ id: "r", mode: "rig" }, { id: "t", mode: "tasks" }]);
  const out = offlineConnects(stations, new Map([["ws/a", { connects: [], directory: [claim("x", "gone", 1)] }]]), new Set(), "ws");
  assert.deepEqual(out.map((o) => [o.station, o.stationName]), [["ws/gone", "gone"]]);
  assert.deepEqual(targetsOf(stations), [{ station: "ws/a", stationName: "a-station" }]);
  assert.deepEqual(targetsOf(stations, "ws/a"), []);
});
