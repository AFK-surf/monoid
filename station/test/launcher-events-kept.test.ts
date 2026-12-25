// What the launcher and a crash left goes from its file to the cloud however the stations in between end
// (ops/launcher-events.ts, ops/log-unsent.ts): never lost, and not said again once it is there. The Pion station's own:
// pion/station-host/host_main/src/launcher_events_kept_test.pion.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sayWhatWasLeft } from "../src/ops/launcher-events.ts";
import { LogExport } from "../src/ops/log-export.ts";
import { tempDir } from "./temp-dir.ts";

const EVENT = JSON.stringify({ at: 1795091426000, kind: "handoff_failed", level: "warn", reason: "no answer" }) + "\n";
const CRASH = JSON.stringify({ at: 1795091427000, pid: 7, version: "0.1.1", origin: "uncaughtException", error: "Error: boom" }) + "\n";

function root(files: Record<string, string>): string {
  const data = tempDir(join(tmpdir(), "events-kept-"));
  mkdirSync(join(data, "run"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(data, "run", name), text);
  return data;
}
const run = (data: string) => readdirSync(join(data, "run")).filter((n) => n !== "log-unsent");
const unsent = (data: string) => readdirSync(join(data, "run", "log-unsent"));

/// A station that starts and says what was left. Let go of without a stop, it is one killed.
async function start(data: string, o: { enabled?: boolean; station?: string | null } = {}) {
  const out = new LogExport();
  const state = { enabled: o.enabled ?? true, station: o.station === undefined ? "st1" : o.station };
  out.configure({ enabled: () => state.enabled, station: () => state.station, version: () => "0.1.2", data, home: "/home/lin" });
  await sayWhatWasLeft(data, out);
  return { out, state };
}

/// One round of its exporter: each line that reached the cloud, as `message event`.
async function round(out: LogExport, answer: () => void = () => {}): Promise<string[]> {
  const said: string[] = [];
  out.sendWith(async (body) => {
    for (const r of JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords) {
      said.push(`${r.body.stringValue} ${r.attributes.find((a: any) => a.key === "log.event")?.value.stringValue ?? ""}`);
    }
    answer();
  });
  await out.flush();
  return said;
}

test("a station killed before its log goes leaves them to the next, which says each once", async () => {
  const data = root({ "launcher-events.jsonl": EVENT, "node-crash.json": CRASH });
  await start(data);
  const { out } = await start(data);
  const said = await round(out);
  assert.equal(said.length, 2, "both reach the cloud");
  assert.match(said[0]!, /^handoff_failed /);
  assert.match(said[1]!, /^previous process ended with fatal error /);
  assert.deepEqual(await round(out), [], "once");
  assert.deepEqual(await round((await start(data)).out), [], "nor again by the one after");
});

test("a file taken by a process that ended before it said it is said by the next", async () => {
  // (one before it with this process's own number: the new file is not put over it)
  const data = root({ "launcher-events.4242.jsonl": EVENT, [`node-crash.${process.pid}.json`]: CRASH, "node-crash.json": CRASH.replace("0.1.1", "0.1.3") });
  const said = await round((await start(data)).out);
  assert.equal(said.length, 3);
  assert.deepEqual([run(data), unsent(data)], [[], []], "no file is left");
});

test("said again while the cloud does not take it, with the same event", async () => {
  const data = root({ "launcher-events.jsonl": EVENT });
  const first = await round((await start(data)).out, () => { throw new TypeError("fetch failed"); });
  const again = await round((await start(data)).out);
  assert.equal(first.length, 1, "tried by the first");
  assert.match(first[0]!, /^handoff_failed [0-9a-f]{16}$/);
  assert.deepEqual(again, first);
});

test("one the cloud refuses for good goes", async () => {
  const data = root({ "launcher-events.jsonl": EVENT });
  const refused = await round((await start(data)).out, () => { throw Object.assign(new Error("answered 400"), { status: 400 }); });
  assert.equal(refused.length, 1);
  assert.deepEqual(await round((await start(data)).out), []);
});

test("with logs turned off they are neither sent nor kept", async () => {
  const data = root({ "launcher-events.jsonl": EVENT, "launcher-events.4242.jsonl": EVENT });
  const { out, state } = await start(data, { enabled: false });
  state.enabled = true;
  assert.deepEqual(await round(out), [], "nothing goes, turned on after");
  assert.deepEqual(run(data), []);
  // Turned off after it was kept.
  writeFileSync(join(data, "run", "launcher-events.jsonl"), EVENT);
  const next = await start(data);
  next.state.enabled = false;
  assert.deepEqual(await round(next.out), []);
  assert.deepEqual(unsent(data), []);
});

test("before the station is enrolled they wait for it, and go as that station's", async () => {
  const data = root({ "launcher-events.jsonl": EVENT, "node-crash.json": CRASH });
  const { out, state } = await start(data, { station: null });
  assert.deepEqual(await round(out), []);
  state.station = "st1";
  const sent: string[] = [];
  out.sendWith(async (body) => void sent.push(body));
  await out.flush();
  assert.deepEqual(sent.map((body) => JSON.parse(body).resourceLogs[0].resource.attributes.find((a: any) => a.key === "stillfail.station").value.stringValue), ["st1", "st1"]);
  assert.deepEqual(await round((await start(data)).out), [], "once");
});

test("where nothing can be written they go at once, and the file stays for the next", async () => {
  const data = root({ "launcher-events.jsonl": EVENT, "log-unsent": "not a directory" });
  assert.equal((await round((await start(data)).out)).length, 1, "sent");
  assert.ok(run(data).includes("launcher-events.jsonl"), "and not let go of");
});

test("a stop's own flush leaves what is on the disk to the next process", async () => {
  const data = root({ "launcher-events.jsonl": EVENT });
  const { out } = await start(data);
  const owner = {};
  const sent: string[] = [];
  out.sendWith(async (body) => void sent.push(body), owner);
  await out.flushAndDetach(owner);
  assert.deepEqual(sent, []);
  assert.equal((await round((await start(data)).out)).length, 1);
});
