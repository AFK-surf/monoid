// The programs of a station release as it lies (`STATION_BUNDLE`, its station/ directory): the mac-build job runs this on
// the one scripts/station-bundle.sh just laid out. The regular test suite has no release directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { everyBuilder, session } from "./support/read/every-builder.ts";
import { Lines } from "./support/read/reader.ts";
import { openStore } from "./support/store/fresh.ts";

const bundle = process.env.STATION_BUNDLE;
const skip = !bundle && "STATION_BUNDLE names no release";
const exe = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

// What scripts/station-bundle.sh laid out for real: the Pion station loads and answers from it, and it holds what its
// agents' scripts need and no Node station.
test("the station in a release starts", { skip }, () => {
  const data = mkdtempSync(join(tmpdir(), "station-bundle-main-"));
  try {
    const run = spawnSync(join(bundle!, exe("stillfail-station-pion")), ["status", "--data", data], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(data, { recursive: true, force: true }); }
  for (const name of ["../NODE_VERSION", "colab-sandbox.mjs", "browser-run.mjs", "skills"]) assert.ok(existsSync(join(bundle!, name)), name);
  for (const name of ["main.js", "admin-cli.js", "pion-rules", "mesh.node"]) assert.equal(existsSync(join(bundle!, name)), false, name);
});

/// The release's reader (`stillfail-pion` symlink on Unix, or multi-call `stillfail-station-pion.exe` on Windows).
const program = () => {
  const bundled = join(bundle!, exe("stillfail-pion"));
  return existsSync(bundled) ? bundled : join(bundle!, exe("stillfail-station-pion"));
};

test("the bundled Pion reader runs and reports its modes", { skip }, () => {
  const pionProgram = program();
  const args = pionProgram.endsWith(exe("stillfail-station-pion")) ? ["--pion-reader", "--version"] : ["--version"];
  const run = spawnSync(pionProgram, args, { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /modes:/);
  assert.match(run.stdout, new RegExp(`target=${process.platform}-${process.arch}\\b`));
});

test("a release's live locator finds a transcript", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "station-bundle-live-"));
  const store = openStore(join(data, "stillfail.db"));
  const locator = new Lines(program(), ["--builder", "live-locator", "--db", join(data, "stillfail.db"), "--data", data, "--sep", sep]);
  try {
    session(store, "one", "current");
    const directory = join(data, "transcripts", "claude", "-w");
    const path = join(directory, "current.jsonl");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, "");
    locator.send({ type: "locate", id: 1, key: "one", profiles: [] });
    const paths: unknown[] = [];
    for (;;) {
      const said = await locator.next();
      if (said.type === "hints") locator.send({ type: "hints", id: 1, hints: { elsewhere: [], rollouts: [], said: [] } });
      else if (said.type === "batch") {
        paths.push(...said.paths);
        locator.send({ type: "accepted", id: 1, accepted: true });
      } else {
        assert.deepEqual({ type: said.type, runtime: said.runtime, current: said.current }, { type: "done", runtime: "claude", current: true }, JSON.stringify(said));
        break;
      }
    }
    assert.deepEqual(paths, [{ path, runtime: "claude" }]);
  } finally {
    await locator.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("the builders of a station release's program start and process a batch", { skip }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "station-bundle-builders-"));
  const path = join(directory, "stillfail.db");
  const store = openStore(path);
  // (what the vault adds to a store as it starts, for sign-ins: `openStore` gives what every store has)
  store.exec(`CREATE TABLE signin_asks (id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX signin_asks_by_session ON signin_asks (session, status);
    CREATE TABLE signin_save_lookup (ask TEXT PRIMARY KEY, session TEXT NOT NULL, save TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX signin_save_by_request ON signin_save_lookup (session, save, ask);
    CREATE TABLE signin_save_progress (session TEXT PRIMARY KEY, status TEXT, row INTEGER, done INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE signin_save_pending (session TEXT NOT NULL, save TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (session, save)) WITHOUT ROWID;
    DROP INDEX entries_people_since;`);
  try {
    await everyBuilder(store, (builder) => new Lines(program(), ["--builder", builder, "--db", path]));
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
