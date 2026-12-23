// The station's reader (`--builder replica-export`) saying what each pass spent its time on and counted (`"diag"`,
// builders_replica `pass_diag.pion`), as the runner keeps it beside the pass (runner.ts `passDiagOf`): the transcripts'
// mode, what was read and packed, chunks found made or made anew.

import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { nothingTold } from "../src/replica/export.ts";
import { ProgramRunner, type ReplicaPassDiag, type RunnerOptions, type WorkPassed, exportThread, passDiagOf } from "../src/replica/runner.ts";
import { pinnedPion } from "./pion-pinned.ts";
import { HOME, type Made, ORIGIN, station } from "./replica-fakes.ts";
import { missing } from "./prereq.ts";

const NOW = 1_700_000_000_000;
const PLACES = { home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }] };
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function reader(t: { skip: (msg: string) => void }): string | null {
  const pinned = pinnedPion();
  const found = pionBinary();
  if (pinned) assert.ok(found !== null, `STILLFAIL_PION_READER is required (${pinned})`);
  if (found === null) {
    if (process.env.CI) assert.fail("stillfail-pion is required in CI");
    missing(t, "STILLFAIL_PION_READER / built stillfail-pion binary not present in this environment");
  }
  return found;
}

function wholeMs(d: ReplicaPassDiag) {
  for (const k of ["dbMs", "trDiscoverMs", "trSqlMs", "trPackMs", "writeMs", "foldMs", "gcMs"] as const) {
    assert.ok(Number.isInteger(d[k]) && d[k] >= 0, `${k} whole and not below 0: ${d[k]}`);
  }
}

/// A station whose session `chat:a` has two transcript files in its Antigravity brain (`notes.md` 3360 bytes, four
/// 1 KiB chunks), its directory gone once the tests end.
function seeded(): { made: Made; notes: string; original: string } {
  const made = station();
  cleanups.push(() => {
    try {
      made.store.close();
    } catch {}
    rmSync(made.data, { recursive: true, force: true });
  });
  const trDir = join(made.data, "homes", "p1", "agy", ".gemini", "antigravity-cli", "brain", "cid-diag");
  mkdirSync(trDir, { recursive: true });
  const notes = join(trDir, "notes.md");
  const original = "transcript-diag-payload-".repeat(140);
  writeFileSync(notes, original);
  writeFileSync(join(trDir, "extra.json"), JSON.stringify({ ok: true, data: "x".repeat(2500) }));
  made.store.db.prepare("INSERT INTO runtime_sessions (session_key, id, profile, at, runtime) VALUES (?, ?, ?, ?, ?)").run("chat:a", "cid-diag", "p1", NOW, "agy");
  return { made, notes, original };
}

/// The reader's export of `made` into `replica`, closed (asked to close, as the station does) once the tests end.
function exporter(bin: string, made: Made, replica: string, more: Partial<RunnerOptions> = {}): ProgramRunner {
  const runner = new ProgramRunner({ db: made.db, replica, dataDir: made.data, origin: ORIGIN, chunkBytes: 1024, ...more }, (opts) => exportThread(opts, bin));
  cleanups.push(() => runner.close());
  return runner;
}

async function settled(runner: ProgramRunner, p: WorkPassed): Promise<WorkPassed> {
  while (p.more) p = await runner.pass(nothingTold());
  return p;
}

test("replica-export says each pass's diag beside it: a sweep's files read and chunks made, then a session's looked at alone", async (t) => {
  const bin = reader(t);
  if (bin === null) return;
  const { made, notes, original } = seeded();
  const runner = exporter(bin, made, join(made.data, "replica-diag"));
  await runner.places(PLACES);
  // The run's first pass sweeps the transcripts whole: every file read, each chunk made.
  let p: WorkPassed = await runner.pass(nothingTold());
  const keys = Object.keys(p);
  assert.ok(!keys.includes("diag"), "the diag is not in the pass");
  const sweep = passDiagOf(p);
  assert.ok(sweep !== undefined, "a pass of the reader says its diag");
  assert.equal(sweep.trMode, "sweep");
  wholeMs(sweep);
  assert.ok(sweep.trFilesPacked >= 2, `both files packed: ${sweep.trFilesPacked}`);
  assert.ok(sweep.trBytesRead >= original.length, `at least the notes read: ${sweep.trBytesRead}`);
  assert.ok(sweep.trChunksWritten >= 4, `chunks made anew: ${sweep.trChunksWritten}`);
  assert.equal(sweep.trPackFailed, 0);
  p = await settled(runner, p);

  // A session told alone after its notes grew: only that file read again, whole; its first three 1 KiB chunks were
  // made before, its last anew.
  const grown = original + "tail-1";
  writeFileSync(notes, grown);
  utimesSync(notes, new Date(NOW + 10_000), new Date(NOW + 10_000));
  p = await runner.pass({ ...nothingTold(), transcriptSessions: ["chat:a"] });
  const look = passDiagOf(p)!;
  assert.equal(look.trMode, "sessions");
  wholeMs(look);
  assert.equal(look.trFilesPacked, 1);
  assert.equal(look.trBytesRead, grown.length);
  assert.equal(look.trChunksCached, Math.floor(original.length / 1024));
  assert.equal(look.trChunksWritten, Math.ceil(grown.length / 1024) - Math.floor(original.length / 1024));
  assert.ok(look.trRowsAsked >= 1, `its rows asked: ${look.trRowsAsked}`);
  assert.equal(look.trTrunc, false);
  assert.equal(look.trResume, false);
  assert.deepEqual(Object.keys(p).filter((k) => k === "diag"), []);

  // Nothing told: no transcripts looked at, nothing packed.
  p = await runner.pass(nothingTold());
  const idle = passDiagOf(p)!;
  assert.equal(idle.trMode, "none");
  assert.equal(idle.trFilesPacked, 0);
  assert.equal(idle.trBytesRead, 0);
  assert.equal(idle.trChunksWritten + idle.trChunksCached, 0);
});

test("replica-export says a sweep cut short by its budget, and the pass going on with it resumed", async (t) => {
  const bin = reader(t);
  if (bin === null) return;
  const { made } = seeded();
  const runner = exporter(bin, made, join(made.data, "replica-cut"), { transcriptPassFiles: 1 });
  await runner.places(PLACES);
  const cut = await runner.pass(nothingTold());
  const first = passDiagOf(cut)!;
  assert.equal(first.trMode, "sweep");
  assert.equal(first.trTrunc, true, "one file a pass: cut short");
  assert.equal(first.trResume, false);
  assert.equal(first.trFilesPacked, 1);
  assert.equal(cut.more, true);
  const next = await runner.pass(nothingTold());
  const second = passDiagOf(next)!;
  assert.equal(second.trMode, "sweep");
  assert.equal(second.trResume, true, "the sweep goes on where it was cut short");
  assert.ok(second.trFilesPacked >= 1);
  const last = passDiagOf(await settled(runner, next))!;
  assert.equal(last.trPackFailed, 0);
});

test("replica-export counts no chunk written whose file is already in chunks/, though no row named it", async (t) => {
  const bin = reader(t);
  if (bin === null) return;
  const { made } = seeded();
  const first = join(made.data, "replica-first");
  const a = exporter(bin, made, first);
  await a.places(PLACES);
  const made1 = passDiagOf(await a.pass(nothingTold()))!;
  assert.ok(made1.trChunksWritten >= 4);
  await a.close();
  // A replica of its own holding those chunk files and no rows: each chunk made again, none written.
  const second = join(made.data, "replica-second");
  mkdirSync(second, { recursive: true });
  cpSync(join(first, "chunks"), join(second, "chunks"), { recursive: true });
  const b = exporter(bin, made, second);
  await b.places(PLACES);
  const again = passDiagOf(await b.pass(nothingTold()))!;
  assert.equal(again.trMode, "sweep");
  assert.equal(again.trChunksCached, 0, "no row named them");
  assert.equal(again.trChunksWritten, 0, "their files were there");
  assert.equal(again.trFilesPacked, made1.trFilesPacked);
  assert.equal(again.trBytesRead, made1.trBytesRead);
});
