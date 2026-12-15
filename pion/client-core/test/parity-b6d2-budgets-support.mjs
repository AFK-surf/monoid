import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
function pionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

export function buildPion(dir) {
  if (process.env.PION_PARITY_BIN) return new Pion(process.env.PION_PARITY_BIN);
  const bin = path.join(dir, "parity_cli");
  execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  return new Pion(bin);
}

export const spaced = (s) => s.replace(/\s+/g, " ").trim();

/// Statements a `nodeSql` handle keeps prepared at most, by their text: a fixture's inserts are prepared once, not once
/// a row. SQLite prepares a kept statement again itself where the schema moved since (`sqlite3_prepare_v2`), and every
/// `run` and `all` binds its own parameters and steps to its end, so a kept one answers as one prepared anew.
const PREPARED_MOST = 256;

export function nodeSql(file) {
  const db = new DatabaseSync(file);
  const extState = { dirty: false };
  const runs = new Map();
  const reads = new Map();
  const prepared = (kept, sql, arrays) => {
    let s = kept.get(sql);
    if (s === undefined) {
      if (kept.size >= PREPARED_MOST) kept.clear();
      s = db.prepare(sql);
      if (arrays) s.setReturnArrays(true);
      kept.set(sql, s);
    }
    return s;
  };
  return {
    raw: db,
    extState,
    exec: (sql) => { extState.dirty = true; return db.exec(sql); },
    run: (sql, params = []) => { extState.dirty = true; return Number(prepared(runs, sql, false).run(...params).changes ?? 0); },
    all: (sql, params = []) => prepared(reads, sql, true).all(...params),
    close: () => { runs.clear(); reads.clear(); db.close(); },
  };
}

const textBytes = (v) => (typeof v === "string" ? Buffer.byteLength(v) : v instanceof Uint8Array ? v.byteLength : 0);
const writes = (sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql);

/// `parity_cli`, its `sql.*` asks answered by the database of the call, each counted: statements, rows returned, bytes
/// of text in them, statements that write, transactions begun; every statement seen kept for its plan.
export class Pion {
  /// (`env`: the process's environment, the bench's own when none is given)
  constructor(bin, env = undefined) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.count = null;
    this.seen = new Map();
    this.log = null;
    this.stderr = "";
    this.dead = null;
    this.closing = false;
    this.proc.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000);
    });
    // (a `parity_cli` that dies or cannot start fails every call waiting on it, and every later one, with what it said)
    const die = (why) => {
      if (this.dead) return;
      this.dead = new Error(`parity_cli ${why}${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
      for (const w of this.waiting.splice(0)) w.reject(this.dead);
    };
    this.proc.on("error", (e) => die(`failed: ${e.message}`));
    this.proc.on("exit", (code, signal) => {
      if (!this.closing) die(`exited (code ${code}, signal ${signal})`);
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()?.resolve(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: this.sql.raw.isTransaction });
      if (op === "sql.begin") {
        if (this.sql.raw.isTransaction) return reply({ err: "refused: in_transaction" });
        this.sql.raw.exec("BEGIN IMMEDIATE");
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (this.sql.raw.isTransaction) this.sql.raw.exec(args.commit ? "COMMIT" : "ROLLBACK");
        return reply({ ok: null });
      }
      const c = this.count;
      const sql = args.sql;
      // (every statement asked, in order, with what it was given: for a test that runs them again, `log` set)
      if (this.log) this.log.push({ op, sql, params: args.params ?? [] });
      if (c) {
        c.statements++;
        if (/^\s*BEGIN\b/i.test(sql)) c.transactions++;
        else if (writes(sql)) {
          c.writes++;
          for (const v of args.params ?? []) c.writtenBytes += textBytes(v);
        }
        if (!this.seen.has(sql)) this.seen.set(sql, c.op);
        const k = spaced(sql).slice(0, 90);
        c.by[k] = (c.by[k] ?? 0) + 1;
      }
      if (op === "sql.exec") {
        const prev = this.sql.extState?.dirty;
        this.sql.exec(sql);
        if (this.sql.extState) this.sql.extState.dirty = prev;
        return reply({ ok: null });
      }
      if (op === "sql.run") {
        const prev = this.sql.extState?.dirty;
        const n = this.sql.run(sql, args.params ?? []);
        if (this.sql.extState) this.sql.extState.dirty = prev;
        return reply({ ok: n });
      }
      if (op === "sql.all") {
        const rows = this.sql.all(sql, args.params ?? []);
        if (c) {
          c.rows += rows.length;
          for (const r of rows) for (const v of r) c.bytes += textBytes(v);
        }
        return reply({ ok: rows });
      }
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  /// `op` on `sql`, counted: its answer and what it asked of the database.
  async call(sql, op, args, counted = true) {
    if (sql && sql.extState && sql.extState.dirty) {
      sql.extState.dirty = false;
      if (op !== "budget.open" && op !== "budget.clearRowCaches") {
        await this.call(sql, "budget.clearRowCaches", {}, false);
      }
    }
    this.sql = sql;
    this.count = counted ? { op, statements: 0, rows: 0, bytes: 0, writes: 0, writtenBytes: 0, transactions: 0, by: {} } : null;
    const resp = await new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    }).finally(() => {
      this.sql = null;
    });
    const count = resp.sqlCount ?? this.count;
    this.count = null;
    if ("err" in resp) throw new Error(`${op}: ${resp.err}`);
    return { ok: resp.ok, count };
  }

  close() {
    this.closing = true;
    this.proc.stdin.end();
    this.proc.kill();
  }

  /// Its input ended and its own exit waited for (what it writes as it exits, a profile, written whole): its exit code.
  async finished() {
    this.closing = true;
    if (this.proc.exitCode !== null) return this.proc.exitCode;
    const exited = once(this.proc, "exit");
    this.proc.stdin.end();
    const [code] = await exited;
    return code;
  }
}
