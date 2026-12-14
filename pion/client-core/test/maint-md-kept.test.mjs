// The register's `md_kept` move on real SQLite (`node:sqlite`), the Pion core's (`l5real.maint`, its budgeted asks
// answered here): an old `md_kept` (rowid-less, its counts' triggers as the TypeScript core made them,
// `fixtures/ts-core-made.json` `fullAgain`) copied 64 small trees a step at most, and writes made after the end marker
// mirrored into the copy, so a later run ends with what was written.
//
//   PIONC=<pionc> node --test pion/client-core/test/maint-md-kept.test.mjs
//   PION_PARITY_BIN=<parity_cli> node --test ...  (a parity_cli already built, as CI's contract job gives it)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { TS_MADE } from "./ts-core-made.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

/// Which budgeted asks run out (`out`), and from which one on none is answered (`kill`: the process gone), by the ask's
/// number; `next` may be replaced to decide by the database.
class Budgets {
  constructor(outs = [], killAt = null) {
    this.n = 0;
    this.outs = new Set(outs);
    this.killAt = killAt;
  }
  next() {
    const i = this.n++;
    if (this.killAt !== null && i >= this.killAt) return "kill";
    return this.outs.has(i) ? "out" : "go";
  }
}

const OUT = { by: "steps", steps: 1, ms: 0 };

/// `parity_cli`, its `sql.*` asks answered on `file` under `budgets`.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.buf = "";
    this.waiting = [];
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    const raw = this.raw;
    const all = (q, params = []) => {
      const s = raw.prepare(q);
      s.setReturnArrays(true);
      return s.all(...params);
    };
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: raw.isTransaction });
      if (op === "sql.begin") {
        const d = this.budgets.next(raw);
        if (d === "kill") return reply({ err: "refused: killed" });
        if (raw.isTransaction) return reply({ err: "refused: in_transaction" });
        raw.exec("BEGIN IMMEDIATE");
        this.stepOut = d === "out";
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (raw.isTransaction) raw.exec(this.stepOut || !args.commit ? "ROLLBACK" : "COMMIT");
        const out = this.stepOut;
        this.stepOut = false;
        return reply({ ok: out ? { preempted: OUT } : null });
      }
      if (op === "sql.exec") return reply({ ok: (raw.exec(args.sql), null) });
      if (op === "sql.run") {
        if (args.budget !== undefined) {
          const d = this.budgets.next(raw);
          if (d === "kill") return reply({ err: "refused: killed" });
          if (raw.isTransaction) return reply({ err: "refused: in_transaction" });
          if (d === "out") return reply({ err: `preempted: ${JSON.stringify(OUT)}` });
        }
        return reply({ ok: Number(raw.prepare(args.sql).run(...(args.params ?? [])).changes ?? 0) });
      }
      if (op === "sql.all") return reply({ ok: all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      if (op === "sql.end" && raw.isTransaction) raw.exec("ROLLBACK");
      reply({ err: String(e?.message ?? e) });
    }
  }

  async call(op, args) {
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(resp.err);
    return resp.ok;
  }

  /// `op` on `file` under `budgets`.
  async on(file, op, args, budgets = new Budgets()) {
    this.raw = new DatabaseSync(file);
    this.budgets = budgets;
    this.stepOut = false;
    try {
      return await this.call(op, args);
    } finally {
      this.raw.close();
      this.raw = null;
    }
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let pion;
let dir;
let fresh;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "maint-md-kept-"));
  const bin = process.env.PION_PARITY_BIN || path.join(dir, "parity_cli");
  if (!process.env.PION_PARITY_BIN) execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
  fresh = path.join(dir, "new.db");
  await pion.on(fresh, "l5real.initPionDb", {});
});

after(() => {
  pion?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// An account's database with `count` trees in the old `md_kept` (a literal old schema: changing the store's must not
/// change it), counted by the TypeScript core's triggers as a device that ran it keeps them.
function oldTrees(name, count) {
  const file = path.join(dir, name);
  fs.copyFileSync(fresh, file);
  const db = new DatabaseSync(file);
  db.exec(`BEGIN;
    DROP TABLE IF EXISTS md_kept;
    CREATE TABLE md_kept (station TEXT NOT NULL, key TEXT NOT NULL, of TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, key)) WITHOUT ROWID;
    CREATE INDEX md_kept_used ON md_kept (used);
    CREATE INDEX md_kept_of ON md_kept (station, of);`);
  // (schema.ts `ensureMdKeptBytes` on a database with no trees: its four triggers, nothing counted yet, every station
  // counted as kept from now on)
  db.exec(TS_MADE.schemas.fullAgain.join("\n"));
  db.exec("DELETE FROM log_bytes WHERE tbl = 'md_kept'; DELETE FROM log_bytes_done WHERE tbl = 'md_kept'; INSERT INTO log_bytes_done (tbl, station) SELECT 'md_kept', '' WHERE NOT EXISTS (SELECT 1 FROM md_kept);");
  const put = db.prepare("INSERT INTO md_kept VALUES (?, ?, 't:7', ?, 1, ?)");
  for (let i = count - 1; i >= 0; i--) {
    const json = JSON.stringify([i, "x".repeat(i < 4 ? 60000 : 5)]);
    put.run(i < 130 ? "ws/a" : "ws/b", String(i).padStart(3, "0"), json.length, json);
  }
  db.exec("COMMIT");
  db.close();
  return file;
}

const moveTrees = (file, budgets = new Budgets()) => pion.on(file, "l5real.maint", { count: true }, budgets);
const treesOf = (db) => db.prepare("SELECT * FROM md_kept ORDER BY station, key").all();
const countsOf = (db) => db.prepare("SELECT station, id, bytes FROM log_bytes WHERE tbl = 'md_kept' ORDER BY station, id").all();
function checkMoved(db) {
  assert.equal(db.prepare("SELECT wr FROM pragma_table_list WHERE name = 'md_kept'").get().wr, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'md_kept_v2' OR name GLOB 'md_copy_*'").get().n, 0);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get(), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'log_bytes_md_kept_*'").get().n, 4);
  assert.deepEqual(countsOf(db), db.prepare("SELECT station, of AS id, sum(size) AS bytes FROM md_kept GROUP BY station, of ORDER BY station, of").all());
  for (const [sql, params, index] of [
    ["SELECT station, key, size FROM md_kept WHERE used >= ? ORDER BY used, station, key LIMIT ?", [-9007199254740991, 128], "md_kept_used"],
    ["SELECT of, key, size FROM md_kept WHERE station = ? AND (of, key) > (?, ?) ORDER BY of, key LIMIT ?", ["ws/a", "t:7", "000", 256], "md_kept_of"],
  ]) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map((r) => r.detail);
    assert.equal(plan.length, 1, plan.join());
    assert.ok(plan[0].includes("USING COVERING INDEX " + index), plan.join());
  }
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
}

test("md_kept copies 64 small trees at most and still mirrors writes after the end marker", async () => {
  const file = oldTrees("end.db", 142);
  const db = new DatabaseSync(file);
  db.exec("DELETE FROM md_kept WHERE key < '004'");
  db.close();
  // (the run stopped as the copy reaches its end marker, where each step's copy stood before it)
  const stop = new Budgets();
  const positions = new Set();
  stop.next = (raw) => {
    const value = raw.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get()?.value;
    if (value === "[null]") return "kill";
    if (value && value !== "[]") positions.add(JSON.parse(value).join("/"));
    return "go";
  };
  await moveTrees(file, stop);
  assert.deepEqual([...positions], ["ws/a/067", "ws/b/131", "ws/b/141"]);
  const writer = new DatabaseSync(file);
  assert.deepEqual(writer.prepare("SELECT * FROM md_kept_v2 ORDER BY station, key").all(), treesOf(writer));
  writer.exec("DELETE FROM md_kept WHERE key = '067'; UPDATE md_kept SET used = 42 WHERE key = '141'");
  const expected = treesOf(writer);
  writer.close();
  await moveTrees(file);
  const after = new DatabaseSync(file);
  checkMoved(after);
  assert.deepEqual(treesOf(after), expected);
  after.close();
});
