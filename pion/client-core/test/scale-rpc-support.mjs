import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
function pionc() {
  const real = process.env.PION_CI_COMPILER ?? process.env.PIONC;
  if (real) return real;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

let built;
/// The shared gate binary: `PION_CORE_GATE_BIN`, else one built `--release` once a process, in a
/// directory of its own removed as the process (or the worker thread) ends.
export function buildCoreGate() {
  if (process.env.PION_CORE_GATE_BIN) return process.env.PION_CORE_GATE_BIN;
  if (built) return built;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-core-gate-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "core_gate");
  execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/core_gate"], { cwd: repoRoot, stdio: "inherit" });
  return (built = bin);
}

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

/// The host answers SQL during replay. The WASM meter records the cost of each statement.
export class Pion {
  /// (`env`: the process's environment, the bench's own when none is given)
  constructor(bin, env = undefined) {
    this.proc = spawn(bin, ["scale-rpc"], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.log = null;
    this.stderr = "";
    this.dead = null;
    this.closing = false;
    this.proc.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000);
    });
    // (a `core_gate` that dies or cannot start fails every call waiting on it, and every later one, with what it said)
    const die = (why) => {
      if (this.dead) return;
      this.dead = new Error(`core_gate ${why}${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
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
      const sql = args.sql;
      // (every statement asked, in order, with what it was given: for a test that runs them again, `log` set)
      if (this.log) this.log.push({ op, sql, params: args.params ?? [] });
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
        return reply({ ok: rows });
      }
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  /// Answer one request, routing nested SQL calls to its database.
  async call(sql, op, args) {
    if (sql && sql.extState && sql.extState.dirty) {
      sql.extState.dirty = false;
      if (op !== "budget.open" && op !== "budget.clearRowCaches") {
        await this.call(sql, "budget.clearRowCaches", {});
      }
    }
    this.sql = sql;
    const resp = await new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    }).finally(() => {
      this.sql = null;
    });
    if ("err" in resp) throw new Error(`${op}: ${resp.err}`);
    return resp;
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
