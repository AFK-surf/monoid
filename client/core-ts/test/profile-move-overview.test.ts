// An account moved to another station of its workspace (`profile.move`, ops.ts): the station it goes to lists it as
// the move ends, so its overview is read again beside the one it left (sync.ts afterWrite, `overview`'s `also`), never
// left to its stream; one not reached fails nothing of the move.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HttpRequest } from "../src/host.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { StationAddr } from "../src/station/addr.ts";
import type { FakeHost } from "../src/testing.ts";
import { request } from "../src/ops.ts";
import { call } from "./helpers.ts";
import { overview, started, stationReplies, status } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// Which station a request is for, as the wire says it (all answer at the same origin here).
const AT = "x-test-station";

test("profile.move asks the station it is on and reads again the overview of the one it goes to too", () => {
  const r = request("profile.move", { station: "ws/st", id: "p 1", to: "st2" });
  assert.deepEqual(r && { path: r.path, method: r.method, body: r.body, effect: r.effect }, {
    path: "/profiles/p%201/move", method: "POST", body: { station: "st2" }, effect: { kind: "overview", also: "ws/st2" },
  });
  // (none to go to: the station's own overview alone, as any profile write)
  assert.deepEqual(request("profile.move", { station: "ws/st", id: "p1" })?.effect, { kind: "overview" });
});

/// A core reaching `ws/st` (the account's) and `ws/st2` (where it goes), counting each one's GET /overview; st2's
/// answered by `st2Overview` (a status: refused).
async function rig(st2Overview: () => unknown) {
  const reads: string[] = [];
  const wire = (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  };
  const s = await started(undefined, 0, wire, (x) => {
    x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: null }, { id: "st2", name: "mini", online: true, last_seen: null }] };
    stationReplies(x.host, (req: HttpRequest) => {
      const station = req.headers.find(([k]) => k === AT)?.[1] ?? "st";
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (req.method === "GET" && path.startsWith("/overview")) {
        reads.push(station);
        return station === "st2" ? st2Overview() : { ...overview, profiles: [] };
      }
      if (req.method === "POST" && path === "/profiles/p1/move") return { ...overview, profiles: [], movedId: "p1-2" };
      return undefined;
    });
  });
  const ui = s.core.connect();
  await s.host.time.pass(2000);
  s.host.takeEmitted();
  let n = 100;
  const ask = async (name: string, params: Record<string, unknown>) => {
    const id = ++n;
    let answer: J;
    reads.length = 0;
    call(s.core, ui, id, name, params);
    await s.host.time.passUntil(5000, () => {
      for (const [, m] of s.host.takeEmitted()) {
        const msg = m as Record<string, unknown>;
        if (msg.id === id && ("ok" in msg || "error" in msg)) answer = msg;
      }
      return answer !== undefined;
    });
    return answer;
  };
  return { ...s, reads, ask };
}

test("a move answered: the overview of the station it went to is read again before the call answers, its id said", async () => {
  const r = await rig(() => ({ ...overview, profiles: [{ id: "p1-2", name: "p" }] }));
  try {
    const answer = await r.ask("profile.move", { station: "ws/st", id: "p1", to: "st2" });
    assert.ok("ok" in answer, JSON.stringify(answer));
    assert.equal(answer.ok.movedId, "p1-2");
    // (the one it left answered with its overview inline: not read again; the one it went to read)
    assert.deepEqual(r.reads, ["st2"]);
    assert.deepEqual((r.core.inner.data.get({ topic: "overview", station: "ws/st2" }) as J)?.profiles?.map((p: J) => p.id), ["p1-2"]);
  } finally {
    r.core.close();
  }
});

test("a move answered while the station it went to refuses its overview: the move still answers done", async () => {
  const r = await rig(() => status(500, { error: "busy" }));
  try {
    const answer = await r.ask("profile.move", { station: "ws/st", id: "p1", to: "st2" });
    assert.ok("ok" in answer, JSON.stringify(answer));
    assert.equal(answer.ok.movedId, "p1-2");
    assert.ok(r.reads.includes("st2"));
  } finally {
    r.core.close();
  }
});
