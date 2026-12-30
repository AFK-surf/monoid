// Static guards over `pion/station/packages` (the reader program's source), each with counter-examples proving it
// catches what it forbids:
// - raw transaction SQL (`BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT`/`RELEASE`) anywhere in a SQLite-linked package but
//   `sql_db.pion`, the `sqlite_ffi` smoke helper, and keyword comparisons inside `sqlite_ffi/src/meter.pion`'s
//   `normalize_sql`;
// - blocking shell operations and raw `host_shim` wait/call in `front`, `readops_*`, `reader_*` and `sessions_*`.
// - SQL reading `sqlite_master` itself in any Pion station package but `sql_db` (`pion/station/packages`,
//   `pion/station-main/packages`, `pion/station-host`): they ask `sql_db`'s `has_schema`/`sqlite_master_sql`, kept by
//   the connection across reads while the schema cookie stays (`sql_db/src/schema.pion`); those reading it before only
//   fall (`SCHEMA_READS_ALLOWED`).
// - a connection's own `PRAGMA` (`query_only`, `busy_timeout`, `synchronous`, `cache_size`, …) run through `exec`/`run`
//   in any of those packages: it is set through `Db::set_*`, which moves no shared write generation.
// - `.handle_id(` in any non-test `.pion` file under `pion/station/packages`, `pion/station-main/packages`, or
//   `pion/station-host` except `pion/station/packages/sql_db/src/sql_db.pion`: `Db::handle_id()` sets
//   `raw_handle_exposed` / `conn_has_untrusted_temp`, blocking `BRIEF` reuse and inducing `EXT_MISMATCH_WAVE`;
//   production read caches must use `Db::conn_token()`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as sharedScanner from "./pion-sqlite-tx-scanner.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

// ── Zero-exception static SQLite lexical transaction guard (only `sql_db.pion` allowed) ──

type PionStringExpr = { line: number; value: string };

function extractPionStringExprs(source: string): PionStringExpr[] {
  const exprs: PionStringExpr[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;

  const skipWsAndComments = () => {
    while (i < n) {
      const ch = source[i]!;
      if (ch === " " || ch === "\t" || ch === "\r") { i++; continue; }
      if (ch === "\n") { line++; i++; continue; }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < n && source[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/")) {
          if (source[i] === "\n") line++;
          i++;
        }
        i += 2;
        continue;
      }
      break;
    }
  };

  const readStringLiteral = (): string => {
    i++; // opening '"'
    let out = "";
    while (i < n) {
      const ch = source[i]!;
      if (ch === '"') { i++; return out; }
      if (ch === "\\") {
        i++;
        if (i >= n) return out;
        const esc = source[i++]!;
        if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "u" && source[i] === "{") {
          const close = source.indexOf("}", i + 1);
          if (close > i + 1) {
            const cp = parseInt(source.slice(i + 1, close), 16);
            if (!Number.isNaN(cp)) out += String.fromCodePoint(cp);
            i = close + 1;
          }
        } else out += esc;
      } else {
        if (ch === "\n") line++;
        out += ch;
        i++;
      }
    }
    return out;
  };

  while (i < n) {
    skipWsAndComments();
    if (i >= n) break;
    if (source[i] === '"') {
      const startLine = line;
      let combined = readStringLiteral();
      for (;;) {
        const savedI = i;
        const savedLine = line;
        skipWsAndComments();
        if (source[i] === "+") {
          i++;
          skipWsAndComments();
          if (source[i] === '"') {
            combined += readStringLiteral();
            continue;
          }
          // Fold interpolated expressions inside `+` SQL builders (e.g. `"CREATE TRIGGER " + name + " BEGIN " + body + " END;"`)
          // into a neutral identifier placeholder so trigger DDL stays intact while raw tx SQL is still caught.
          if (i < n && /[A-Za-z_(]/.test(source[i]!)) {
            let depth = 0;
            while (i < n) {
              const ch = source[i]!;
              if (ch === "(" || ch === "[" || ch === "{") { depth++; i++; continue; }
              if (ch === ")" || ch === "]" || ch === "}") {
                if (depth === 0) break;
                depth--;
                i++;
                continue;
              }
              if (depth === 0 && (ch === "+" || ch === "," || ch === ";" || ch === "\n")) break;
              if (ch === '"') { readStringLiteral(); continue; }
              if (ch === "\n") line++;
              i++;
            }
            combined += " __expr__ ";
            continue;
          }
        }
        i = savedI;
        line = savedLine;
        break;
      }
      exprs.push({ line: startLine, value: combined });
      continue;
    }
    i++;
  }
  return exprs;
}

type SqlTok = { kind: "word"; upper: string } | { kind: "ident" } | { kind: "str" } | { kind: "semi" } | { kind: "other" };

function tokenizeSql(sql: string): SqlTok[] {
  const out: SqlTok[] = [];
  let i = sql.startsWith("\uFEFF") ? 1 : 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") { i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          i++;
          if (sql[i] === "'") { i++; continue; }
          break;
        }
        i++;
      }
      out.push({ kind: "str" });
      continue;
    }
    if (ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (sql[i] === q) {
          i++;
          if (sql[i] === q) { i++; continue; }
          break;
        }
        i++;
      }
      out.push({ kind: "ident" });
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < n && sql[i] !== "]") i++;
      if (i < n) i++;
      out.push({ kind: "ident" });
      continue;
    }
    if (ch === ";") { out.push({ kind: "semi" }); i++; continue; }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      out.push({ kind: "word", upper: sql.slice(start, i).toUpperCase() });
      continue;
    }
    out.push({ kind: "other" });
    i++;
  }
  return out;
}

function findRawTxControlViolations(filename: string, source: string): string[] {
  const violations: string[] = [];
  const forbiddenHeads = new Set(["BEGIN", "COMMIT", "END", "SAVEPOINT", "RELEASE", "ROLLBACK"]);
  for (const expr of extractPionStringExprs(source)) {
    const tokens = tokenizeSql(expr.value);
    let atStmtStart = true;
    let inTriggerHeader = false;
    let inTriggerBody = false;
    let atTriggerStmtStart = false;
    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t]!;
      if (inTriggerBody) {
        if (tok.kind === "semi") atTriggerStmtStart = true;
        else if (atTriggerStmtStart && tok.kind === "word" && tok.upper === "END") {
          inTriggerBody = false;
          atTriggerStmtStart = false;
          atStmtStart = false;
        } else atTriggerStmtStart = false;
        continue;
      }
      if (inTriggerHeader) {
        if (tok.kind === "word" && tok.upper === "BEGIN") {
          inTriggerHeader = false;
          inTriggerBody = true;
          atTriggerStmtStart = true;
        } else if (tok.kind === "semi") {
          inTriggerHeader = false;
          atStmtStart = true;
        }
        continue;
      }
      if (tok.kind === "semi") { atStmtStart = true; continue; }
      if (!atStmtStart) continue;
      atStmtStart = false;
      if (tok.kind !== "word") continue;
      if (tok.upper === "CREATE") {
        const t1 = tokens[t + 1];
        const t2 = tokens[t + 2];
        if (
          (t1?.kind === "word" && t1.upper === "TRIGGER") ||
          (t1?.kind === "word" && (t1.upper === "TEMP" || t1.upper === "TEMPORARY") && t2?.kind === "word" && t2.upper === "TRIGGER")
        ) {
          inTriggerHeader = true;
        }
        continue;
      }
      if (!forbiddenHeads.has(tok.upper)) continue;
      // SQLite `SAVEPOINT <name>` / `RELEASE [SAVEPOINT] <name>` accept bare, quoted (`"`, `` ` ``, `[...]`),
      // or single-quoted identifiers; ignore standalone non-SQL literals like Cargo's `"release"` directory name.
      if (
        (tok.upper === "RELEASE" || tok.upper === "SAVEPOINT") &&
        tokens[t + 1]?.kind !== "word" &&
        tokens[t + 1]?.kind !== "ident" &&
        tokens[t + 1]?.kind !== "str"
      ) {
        continue;
      }
      violations.push(`${filename}:${expr.line}: forbidden raw transaction SQL "${tok.upper}" in literal ${JSON.stringify(expr.value)}`);
    }
  }
  return violations;
}

function collectPionSources(rootDir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectPionSources(full, rel));
    } else if (entry.name.endsWith(".pion") && !entry.name.endsWith("_test.pion")) {
      out.push(rel);
    }
  }
  return out;
}

/// Strip ONLY the body of `fn run_smoke_sqlite(...)` from `reader_cli/src/reader_cli.pion` so low-level
/// `sqlite_ffi` smoke tests (`BEGIN;` / `COMMIT;`) are exempted while the rest of `main.pion` stays guarded.
function stripRunSmokeSqlite(source: string): string {
  const marker = "fn run_smoke_sqlite(";
  const start = source.indexOf(marker);
  assert.ok(start >= 0, "expected fn run_smoke_sqlite in reader_cli/src/reader_cli.pion");
  const openBrace = source.indexOf("{", start);
  assert.ok(openBrace >= 0, "expected opening brace for run_smoke_sqlite");
  let depth = 0;
  let i = openBrace;
  let inStr = false;
  while (i < source.length) {
    const ch = source[i]!;
    if (inStr) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') { inStr = true; i++; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(0, start) + source.slice(i + 1);
      }
    }
    i++;
  }
  assert.fail("unterminated run_smoke_sqlite function");
}

/// Strip ONLY exact keyword comparison literals (`== "SAVEPOINT"`, `!= "SAVEPOINT"`, `== "RELEASE"`, `== "ROLLBACK"`)
/// inside `pub fn normalize_sql(...)` of `sqlite_ffi/src/meter.pion`, leaving the rest of `normalize_sql` and every
/// other function in the file under `findRawTxControlViolations`.
function stripMeterNormalizeKeywordMatches(source: string): string {
  const match = /^pub fn normalize_sql\(/m.exec(source);
  assert.ok(match, "expected pub fn normalize_sql( in sqlite_ffi/src/meter.pion");
  const openBrace = source.indexOf("{", match.index);
  assert.ok(openBrace >= 0, "expected opening brace for pub fn normalize_sql");
  let depth = 0;
  let i = openBrace;
  let inStr = false;
  let closeBrace = -1;
  while (i < source.length) {
    const ch = source[i]!;
    if (inStr) {
      if (ch === "\\") { i += 2; continue; }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"') { inStr = true; i++; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
    i++;
  }
  assert.ok(closeBrace >= 0, "unterminated pub fn normalize_sql function");
  let replaced = 0;
  const body = source.slice(openBrace, closeBrace + 1).replace(
    /([=!]=[\t ]*)"(SAVEPOINT|RELEASE|ROLLBACK)"(?=[\t ]*(?:\{|&&|\|\||\)|\r?\n|$))/g,
    (_m, op: string) => {
      replaced++;
      return `${op}""`;
    },
  );
  assert.ok(replaced > 0, "expected at least one savepoint keyword comparison inside normalize_sql");
  return source.slice(0, openBrace) + body + source.slice(closeBrace + 1);
}

/// Strip line comments (`// ...`) and string literals (`"..."`) so identifier scans
/// neither false-positive on filenames like `"state.db"` nor match commented-out code.
function stripPionStringsAndComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === '"') {
      out += '""';
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function collectSqlPackages(pkgsDir: string, allFiles: string[]): Set<string> {
  const sqlPackages = new Set<string>(["sql_db", "sqlite_ffi"]);
  // Direct source-based discovery (no blind transitive dependency taint):
  // include any package whose non-comment, non-string code references SQLite FFI symbols,
  // `sql_db::`, `sqlite_ffi::`, `Db` acquisition helpers (`attach_db`, `open_db`, `db_now`,
  // `with_temp_write_tx`, `settle_conversation_in_tx`), or `.db` / `Db` execution methods.
  // Pure protocol packages (`sessions_agents`, `sessions_jobs_live`, `sessions_remote`, `live_wire`)
  // that depend on `sessions_core` or `builders_core` without touching any SQLite handle stay untainted.
  const sqlSymbolRe =
    /\b(?:sqlite3_|stq_)\w+\b|\bsql_db::|\bsqlite_ffi::|\b(?:attach_db|open_db|db_now|with_temp_write_tx|settle_conversation_in_tx)\b|\.(?:db|exec|prepare|tx|tx_err|deferred_tx_err|read_snapshot_err|rollback_if_in_tx|savepoint_err|savepoint_swallow_err)\b|\.(?:run|all|all_ordered|first)\(\s*""/;
  for (const rel of allFiles) {
    const pkg = rel.split("/")[0]!;
    if (sqlPackages.has(pkg)) continue;
    const raw = readFileSync(join(pkgsDir, rel), "utf8");
    const code = stripPionStringsAndComments(raw);
    if (sqlSymbolRe.test(code)) sqlPackages.add(pkg);
  }
  return sqlPackages;
}

test("recursive zero-exception static SQLite transaction guard across ALL SQLite-linked pion/station/packages/**/*.pion", () => {
  const pkgsDir = resolve(fileURLToPath(new URL("../../pion/station/packages", import.meta.url)));
  assert.ok(existsSync(pkgsDir), `expected ${pkgsDir} to exist`);
  const allFiles = collectPionSources(pkgsDir);
  const sqlPackages = collectSqlPackages(pkgsDir, allFiles);
  const checkedFiles = allFiles.filter((rel) => sqlPackages.has(rel.split("/")[0]!));
  assert.ok(checkedFiles.includes("sql_db/src/sql_db.pion"), "must discover sql_db.pion");
  assert.ok(checkedFiles.includes("sqlite_ffi/src/sqlite_ffi.pion"), "must discover sqlite_ffi.pion");
  assert.ok(checkedFiles.includes("builders_core/src/builder_loop.pion"), "must discover builder_loop.pion");
  assert.ok(checkedFiles.includes("builders_stateful/src/page_letters.pion"), "must discover page_letters.pion");
  assert.ok(checkedFiles.includes("station_conv/src/station_conv.pion"), "must discover station_conv.pion");
  assert.ok(checkedFiles.includes("locate/src/locate.pion"), "must discover locate.pion");
  assert.ok(checkedFiles.includes("builders_replica/src/export.pion"), "must discover builders_replica/src/export.pion");
  assert.ok(checkedFiles.includes("builders_replica/src/restore.pion"), "must discover builders_replica/src/restore.pion");
  assert.ok(checkedFiles.includes("builders_replica/src/carry.pion"), "must discover builders_replica/src/carry.pion");
  assert.ok(checkedFiles.includes("builders_usage/src/counter.pion"), "must discover builders_usage/src/counter.pion");
  assert.ok(checkedFiles.includes("builders_usage/src/record.pion"), "must discover builders_usage/src/record.pion");
  assert.ok(checkedFiles.includes("builders_search/src/search_docs.pion"), "must discover search_docs.pion");
  assert.ok(checkedFiles.includes("builders_search/src/history_search.pion"), "must discover history_search.pion");
  assert.ok(checkedFiles.includes("sessions_core/src/host.pion"), "must discover sessions_core/src/host.pion");
  assert.ok(checkedFiles.includes("sessions_actors/src/actor_store.pion"), "must discover sessions_actors/src/actor_store.pion");
  assert.ok(checkedFiles.includes("reader_cli/src/reader_cli.pion"), "must discover reader_cli/src/reader_cli.pion");

  // Positive + negative unit checks for direct source-based SQLite handle discovery:
  // a pure protocol package depending on BOTH `sessions_core` and `builders_core` with `"begin"`/`"end"`
  // and `"state.db"` string literals is not tainted, while packages touching `host.db` or `attach_db(...)`
  // ARE tainted and raw transaction SQL inside them is flagged.
  const synthDir = mkdtempSync(join(tmpdir(), "w5-sql-taint-"));
  try {
    mkdirSync(join(synthDir, "builders_core/src"), { recursive: true });
    writeFileSync(join(synthDir, "builders_core/pion.toml"), '[dependencies]\nsql_db = { path = "../sql_db" }\n');
    writeFileSync(join(synthDir, "builders_core/src/loop.pion"), "pub fn run(db : sql_db::Db) -> Unit { let _ = db }\n");

    mkdirSync(join(synthDir, "sessions_core/src"), { recursive: true });
    writeFileSync(join(synthDir, "sessions_core/pion.toml"), '[dependencies]\nsql_db = { path = "../sql_db" }\n');
    writeFileSync(join(synthDir, "sessions_core/src/host.pion"), "pub fn open(db : sql_db::Db) -> Unit { let _ = db }\n");

    mkdirSync(join(synthDir, "pure_proto/src"), { recursive: true });
    writeFileSync(
      join(synthDir, "pure_proto/pion.toml"),
      '[dependencies]\nsessions_core = { path = "../sessions_core" }\nbuilders_core = { path = "../builders_core" }\n',
    );
    writeFileSync(
      join(synthDir, "pure_proto/src/proto.pion"),
      'pub fn f(k : String) -> Bool { let p = "state.db"; k == "begin" || k == "end" || p == "" }\n',
    );

    mkdirSync(join(synthDir, "db_consumer/src"), { recursive: true });
    writeFileSync(join(synthDir, "db_consumer/pion.toml"), '[dependencies]\nsessions_core = { path = "../sessions_core" }\n');
    writeFileSync(join(synthDir, "db_consumer/src/store.pion"), 'pub fn bad(host : Host) -> Unit { let _ = host.db; let _ = db.exec("begin") }\n');

    mkdirSync(join(synthDir, "closure_consumer/src"), { recursive: true });
    writeFileSync(join(synthDir, "closure_consumer/pion.toml"), '[dependencies]\nbuilders_core = { path = "../builders_core" }\n');
    writeFileSync(
      join(synthDir, "closure_consumer/src/sneaky_closure.pion"),
      'pub fn bad() -> Unit { builders_core::with_conn(fn(c) { let _ = c.run("BEGIN", []) }) }\n',
    );

    mkdirSync(join(synthDir, "attach_db_consumer/src"), { recursive: true });
    writeFileSync(join(synthDir, "attach_db_consumer/pion.toml"), '[dependencies]\nsessions_core = { path = "../sessions_core" }\n');
    writeFileSync(
      join(synthDir, "attach_db_consumer/src/sneaky.pion"),
      'pub fn bad(t : Transport, p : String) -> Unit { match t.attach_db(p, 0) { Ok(conn) => { let _ = conn.exec("BEGIN") } Err(_) => () } }\n',
    );

    const synthFiles = collectPionSources(synthDir);
    const synthSqlPkgs = collectSqlPackages(synthDir, synthFiles);
    assert.ok(synthSqlPkgs.has("builders_core"), "builders_core itself must stay in sqlPackages");
    assert.ok(synthSqlPkgs.has("sessions_core"), "sessions_core itself must stay in sqlPackages");
    assert.ok(
      !synthSqlPkgs.has("pure_proto"),
      "pure protocol package depending on sessions_core + builders_core must not be tainted",
    );
    assert.ok(synthSqlPkgs.has("db_consumer"), "package touching host.db must be tainted");
    assert.ok(synthSqlPkgs.has("attach_db_consumer"), "package calling transport.attach_db must be tainted");
    assert.ok(synthSqlPkgs.has("closure_consumer"), "package calling c.run(\"...\") inside untyped lambda must be tainted");
    assert.equal(
      findRawTxControlViolations(
        "closure_consumer/src/sneaky_closure.pion",
        readFileSync(join(synthDir, "closure_consumer/src/sneaky_closure.pion"), "utf8"),
      ).length,
      1,
      'c.run("BEGIN", []) in untyped lambda must be flagged',
    );
    assert.equal(
      findRawTxControlViolations("db_consumer/src/store.pion", readFileSync(join(synthDir, "db_consumer/src/store.pion"), "utf8")).length,
      1,
      'db.exec("begin") in tainted package must be flagged',
    );
    assert.equal(
      findRawTxControlViolations(
        "attach_db_consumer/src/sneaky.pion",
        readFileSync(join(synthDir, "attach_db_consumer/src/sneaky.pion"), "utf8"),
      ).length,
      1,
      'conn.exec("BEGIN") via attach_db must be flagged',
    );
  } finally {
    rmSync(synthDir, { recursive: true, force: true });
  }

  for (const rel of checkedFiles) {
    if (rel === "sql_db/src/sql_db.pion") continue;
    const raw = readFileSync(join(pkgsDir, rel), "utf8");
    const content =
      rel === "reader_cli/src/reader_cli.pion"
        ? stripRunSmokeSqlite(raw)
        : rel === "sqlite_ffi/src/meter.pion"
          ? stripMeterNormalizeKeywordMatches(raw)
          : raw;
    assert.deepStrictEqual(
      findRawTxControlViolations(rel, content),
      [],
      `${rel} must contain zero raw transaction SQL (only sql_db.pion, run_smoke_sqlite, and keyword comparisons inside sqlite_ffi/src/meter.pion::normalize_sql are exempted)`,
    );
  }

  // Mutation guards ensuring meter.pion's scoped keyword-comparison exemption cannot hide SQL execution or outside matches.
  const meterSrc = readFileSync(join(pkgsDir, "sqlite_ffi/src/meter.pion"), "utf8");
  const normMatch = /^pub fn normalize_sql\(/m.exec(meterSrc);
  assert.ok(normMatch, "expected pub fn normalize_sql( in sqlite_ffi/src/meter.pion");
  const normOpen = meterSrc.indexOf("{", normMatch.index);
  assert.ok(normOpen >= 0, "expected opening brace for pub fn normalize_sql");
  for (const [label, mutated] of [
    [
      "Db::exec inside normalize_sql",
      `${meterSrc.slice(0, normOpen + 1)}\n  let _ = Db::exec(db, "ROLLBACK")\n${meterSrc.slice(normOpen + 1)}`,
    ],
    [
      "stq_exec inside normalize_sql",
      `${meterSrc.slice(0, normOpen + 1)}\n  let _ = stq_exec(db.handle, "BEGIN")\n${meterSrc.slice(normOpen + 1)}`,
    ],
    [
      "concatenated ROLLBACK inside normalize_sql",
      `${meterSrc.slice(0, normOpen + 1)}\n  let _ = w0 == "ROLLBACK" + " TO sp1"\n${meterSrc.slice(normOpen + 1)}`,
    ],
    [
      "db.exec outside normalize_sql",
      `${meterSrc}\nfn bad_exec(db : Db) -> Unit { let _ = db.exec("SAVEPOINT sp1") }\n`,
    ],
    [
      "keyword comparison outside normalize_sql",
      `${meterSrc}\nfn bad_cmp(w0 : String) -> Unit { if w0 == "ROLLBACK" { () } }\n`,
    ],
  ] as const) {
    assert.ok(
      findRawTxControlViolations("sqlite_ffi/src/meter.pion", stripMeterNormalizeKeywordMatches(mutated)).length > 0,
      `meter.pion scoped exemption must still catch: ${label}`,
    );
  }

  // Verify quoted SQLite identifiers after SAVEPOINT/RELEASE are detected while standalone directory "release" is allowed.
  assert.deepStrictEqual(findRawTxControlViolations("dir-name.pion", 'let d = "release"'), []);
  for (const quotedStmt of [
    'let _ = db.exec("SAVEPOINT [sp]")',
    'let _ = db.exec("RELEASE [sp]")',
    'let _ = db.exec("SAVEPOINT \\"sp\\"")',
    'let _ = db.exec("RELEASE `sp`")',
    "let _ = db.exec(\"SAVEPOINT 'sp'\")",
    "let _ = db.exec(\"RELEASE 'sp'\")",
  ]) {
    const hits = findRawTxControlViolations("quoted-sp.pion", quotedStmt);
    assert.equal(hits.length, 1, `quoted identifier savepoint mutation ${quotedStmt} must be detected`);
  }

  // In-closure real-file mutation checks: inject directly inside real business function/closure bodies.
  const archiveMarksSrc = readFileSync(join(pkgsDir, "builders_core/src/archive_marks.pion"), "utf8");
  const txClosureRe = /(fn\(tx_db : sql_db::Db\) -> [^\n{]+\{\n)/;
  assert.match(archiveMarksSrc, txClosureRe, "expected db.tx_err closure in archive_marks.pion");
  for (const stmt of ['let _ = tx_db.exec("COMMIT")', 'let _ = tx_db.exec("SAVEPOINT sp")', 'let _ = tx_db.exec("ROLL" + "BACK")']) {
    const mutated = archiveMarksSrc.replace(txClosureRe, `$1      ${stmt}\n`);
    assert.notEqual(mutated, archiveMarksSrc);
    const hits = findRawTxControlViolations("archive_marks.pion", mutated);
    assert.equal(hits.length, 1, `in-closure mutation ${stmt} in archive_marks.pion must be detected`);
  }

  const loopSrc = readFileSync(join(pkgsDir, "builders_core/src/builder_loop.pion"), "utf8");
  const loopAnchor = "let out_opt = on_line(db, line)\n";
  assert.ok(loopSrc.includes(loopAnchor), "expected on_line(db, line) inside builder_loop.pion");
  const permitAnchor = "let out_opt = on_line(db, permit, line)\n";
  assert.ok(loopSrc.includes(permitAnchor), "expected on_line(db, permit, line) inside builder_loop.pion");
  for (const [label, anchor] of [
    ["run_line_loop", loopAnchor],
    ["run_permit_loop", permitAnchor],
  ] as const) {
    for (const stmt of [
      'let _ = db.exec("BEGIN IMMEDIATE")',
      'let _ = db.exec("COMMIT")',
      'let _ = db.exec("ROLL" + "BACK")',
      'let _ = db.exec("SAVEPOINT sp")',
      'let _ = db.exec("RELEASE sp")',
    ]) {
      const mutated = loopSrc.replace(anchor, `${anchor}          ${stmt}\n`);
      assert.notEqual(mutated, loopSrc);
      const hits = findRawTxControlViolations("builder_loop.pion", mutated);
      assert.equal(hits.length, 1, `in-body mutation ${stmt} in ${label} (builder_loop.pion) must be detected`);
    }
  }
});

/// Strip `//` and `/* ... */` comments from Pion source while respecting `"..."` string literals
/// (so URLs like `"https://example.com"` inside strings never truncate the rest of the line).
function stripPionCommentsLexical(source: string, keepStrings = false): string {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n) {
        const c = source[i++]!;
        if (c === "\\" && i < n) i++;
        else if (c === '"') break;
      }
      const literal = source.slice(start, i);
      // Identifier guards need only quotes and line breaks. SQL guards inspect the contents too.
      out += keepStrings ? literal : '"' + literal.slice(1).replace(/\\[^\n]|[^"\n]/g, "");
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      if (i < n) i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function walkPionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkPionFiles(full));
    else if (entry.name.endsWith(".pion")) out.push(full);
  }
  return out;
}

function findForbiddenShellCalls(source: string, opts: { exemptHostTransportLive?: boolean } = {}): string[] {
  const forbidden = [
    /\bshell_call_wait\b/,
    /\bshell_call_wait_with\b/,
    /\bshell_sync\b/,
    /\bread_bytes_range\b/,
    /\bwrite_atomic\b/,
    /\bhost_shim::wait\b/,
    /\bhost_shim::shell_call\b/,
    /\bbuilders_usage::(?:unpacked|read_from|packed_from|parts_of|anchor_at|first_line)\b/,
  ];
  const hostLiveExemptions = new Set([
    "pub shell_sync : (String, String) -> String",
    "wait: host_shim::wait,",
    "shell_call: host_shim::shell_call,",
    "shell_sync: host_shim::shell_sync,",
    "shell_sync: fn(op : String, json : String) -> String {",
    "pub fn SessionHost::shell_sync(",
    "let raw = (self.transport.shell_sync)(op, base_codec::json_stringify(builders_core::normalize_json(args)))",
  ]);
  const stripped = stripPionCommentsLexical(source);
  const hits: string[] = [];
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (opts.exemptHostTransportLive && hostLiveExemptions.has(line.trim())) continue;
    for (const pat of forbidden) {
      if (pat.test(line)) hits.push(`line ${i + 1}: ${pat}`);
    }
  }
  return hits;
}

test("Static guard: recursive lexical scan forbids blocking shell ops & raw host_shim wait/call in front/readops_*/reader_*/sessions_*", () => {
  // Lexical counter-example self-tests:
  assert.ok(
    findForbiddenShellCalls('let u = "https://example.com"; shell_call_wait(x)').length === 1,
    "URL string literal before forbidden call must NOT hide the call",
  );
  assert.equal(findForbiddenShellCalls("// shell_call_wait(x)\n/* host_shim::wait(0) */\nlet ok = 1").length, 0);
  assert.ok(findForbiddenShellCalls("let _ = shell_call_wait_with(c, op, j, None)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = client.shell_sync(op, j)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = SessionHost::shell_sync(host, op, j)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = (self.transport.shell_sync)(op, j)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = host_shim::wait(10)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = host_shim::shell_call(id, op, j, None)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = builders_usage::unpacked(sh, p)").length === 1);
  assert.ok(findForbiddenShellCalls("let _ = builders_usage::read_from(sh, p, 0)").length === 1);

  const pkgRoot = join(REPO_ROOT, "pion", "station", "packages");
  const guardedPkgs = readdirSync(pkgRoot).filter(
    (name) =>
      name === "front" ||
      name.startsWith("readops_") ||
      (name.startsWith("reader_") && name !== "reader_cli") ||
      name.startsWith("sessions_"),
  );
  assert.ok(guardedPkgs.includes("front"));
  assert.ok(guardedPkgs.includes("readops_core"));
  assert.ok(guardedPkgs.includes("reader_data"));
  assert.ok(guardedPkgs.includes("reader_serve"));
  assert.ok(guardedPkgs.includes("reader_sessions"));
  assert.ok(guardedPkgs.includes("sessions_core"));
  assert.ok(guardedPkgs.includes("sessions_actors"));
  assert.ok(guardedPkgs.includes("sessions_jobs_live"));
  assert.ok(guardedPkgs.includes("sessions_remote"));
  assert.ok(guardedPkgs.includes("sessions_agents"));

  // Negative mutation self-tests on real sessions_agents source (method, associated-fn, and fn-value call):
  const agentsReal = readFileSync(join(pkgRoot, "sessions_agents", "src", "agents.pion"), "utf8");
  assert.ok(
    findForbiddenShellCalls(agentsReal + "\nlet _ = host.shell_sync(\"fs.meta\", j)\n").length >= 1,
    "mutated sessions_agents source with .shell_sync( must be caught",
  );
  assert.ok(
    findForbiddenShellCalls(agentsReal + "\nlet _ = SessionHost::shell_sync(host, \"fs.meta\", j)\n").length >= 1,
    "mutated sessions_agents source with SessionHost::shell_sync( must be caught",
  );
  assert.ok(
    findForbiddenShellCalls(agentsReal + "\nlet _ = (self.transport.shell_sync)(\"fs.meta\", j)\n").length >= 1,
    "mutated sessions_agents source with (self.transport.shell_sync)( must be caught",
  );

  for (const pkg of guardedPkgs) {
    const files = walkPionFiles(join(pkgRoot, pkg, "src"));
    for (const fullPath of files) {
      const rel = relative(pkgRoot, fullPath).replace(/\\/g, "/");
      // `sessions_core/src/host.pion` is still scanned; only the 3 exact function-pointer bindings
      // inside `HostTransport::live()` (`wait`, `shell_call`, `shell_sync`) are exempted.
      const hits = findForbiddenShellCalls(readFileSync(fullPath, "utf8"), {
        exemptHostTransportLive: rel === "sessions_core/src/host.pion",
      });
      assert.deepStrictEqual(hits, [], `Forbidden shell call in ${rel}`);
    }
  }
});

test("pion-sqlite-tx-scanner catches concatenated, interpolated and identifier tx SQL, throws on a missing dir, and finds none in sessions_actors", () => {
  const concatHits = sharedScanner.findRawTxControlViolations("concat.pion", 'let _ = tx_db.exec("ROLL" + "BACK")');
  assert.equal(concatHits.length, 1, `expected concatenated ROLLBACK violation, got: ${concatHits.join("; ")}`);
  const multilineHits = sharedScanner.findRawTxControlViolations("multiline.pion", 'let _ = tx_db.exec("COM" +\n  "MIT")');
  assert.equal(multilineHits.length, 1, `expected multiline COMMIT violation, got: ${multilineHits.join("; ")}`);
  assert.equal(
    sharedScanner.findRawTxControlViolations("method.pion", 'if method == "release" || method == "savepoint" { () }').length,
    0,
    "standalone release/savepoint method names without a following identifier must not false-positive",
  );
  for (const op of ["SAVEPOINT", "RELEASE"]) {
    const source = `let _ = db.exec("${op} " + name)`;
    assert.equal(
      sharedScanner.findRawTxControlViolations("dynamic.pion", source).length,
      1,
      `dynamic ${op} concatenation must be caught`,
    );
  }
  assert.equal(
    sharedScanner.findRawTxControlViolations("interp.pion", 'let _ = db.exec("RELEASE \\{n}")').length,
    1,
    "RELEASE with Pion string interpolation must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("assign.pion", 'let op = "RELEASE"').length,
    1,
    "uppercase RELEASE assignment must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("multiline_rel.pion", 'let _ = db.exec("RELEASE"\n  + sp)').length,
    1,
    "multiline RELEASE + sp concatenation must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("sp1.pion", 'let _ = db.exec("RELEASE sp1")').length,
    1,
    "RELEASE <ident> must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("sp2.pion", 'let _ = db.exec("RELEASE \\"sp1\\"")').length,
    1,
    "RELEASE with double-quoted identifier must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("sp3.pion", 'let _ = db.exec("RELEASE [sp1]")').length,
    1,
    "RELEASE with bracketed identifier must be caught",
  );
  assert.equal(
    sharedScanner.findRawTxControlViolations("sp4.pion", 'let _ = db.exec("SAVEPOINT sp1")').length,
    1,
    "SAVEPOINT <ident> must be caught",
  );
  assert.throws(
    () => sharedScanner.scanPionDirForRawTxControl(join(tmpdir(), "definitely-nonexistent-pion-dir-w8-0")),
    /does not exist/,
  );

  // The real `sessions_actors/src` scanned, and a mutation of a real copied file caught.
  const actorsSrcDir = resolve(fileURLToPath(new URL("../../pion/station/packages/sessions_actors/src", import.meta.url)));
  assert.deepEqual(sharedScanner.scanPionDirForRawTxControl(actorsSrcDir), []);
  const mutDir = mkdtempSync(join(tmpdir(), "sf-w8-tx-mut-"));
  const realStore = readFileSync(join(actorsSrcDir, "actor_store.pion"), "utf8");
  writeFileSync(join(mutDir, "actor_store.pion"), realStore + '\nlet _ = db.exec("BEGIN IMMEDIATE")\n', "utf8");
  try {
    assert.ok(sharedScanner.scanPionDirForRawTxControl(mutDir).length >= 1, "mutated actor_store.pion with raw BEGIN IMMEDIATE must be caught");
  } finally {
    rmSync(mutDir, { recursive: true, force: true });
  }
});

// ── Station packages ask sql_db's kept schema, never read `sqlite_master` themselves: a scan of it each question was
// most of a small read ──

function findSchemaTableReads(source: string): { line: number; fn: string; sql: string }[] {
  const lines = source.split("\n");
  return extractPionStringExprs(source)
    .filter((e) => /\bsqlite_(master|schema|temp_master|temp_schema)\b/i.test(e.value))
    .map((e) => {
      let fn = "(top level)";
      for (let at = e.line - 1; at >= 0; at--) {
        const m = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w:]*)/.exec(lines[at] ?? "");
        if (m) { fn = m[1]!; break; }
      }
      return { line: e.line, fn, sql: e.value.slice(0, 120) };
    });
}

// The reads of `sqlite_master` there were when the guard came, by file and the fn each is in, and where it runs:
// `actor` on an actor as it handles a message (host_sessions' sessions actor, host_devices', host_vault's), `builder` in
// a background builder's or upkeep's step, `open` as a store or index is opened, installed or migrated. None answers a
// read someone waits for (a reader's request, a search, a vault lookup): those ask the kept schema. This list only
// falls: move a read to `Db::has_schema`/`sqlite_master_sql` and drop its entry; add none.
const SCHEMA_READS_ALLOWED: Record<string, [fn: string, where: "actor" | "builder" | "open"][]> = {
  "pion/station/packages/builders_core/src/usage_retire.pion": [["usage_retire_drop_step", "builder"], ["usage_retire_drop_step", "builder"]],
  "pion/station-main/packages/station_store/src/card_scan_guard.pion": [["triggers_valid", "open"]],
  "pion/station-main/packages/station_store/src/schema.pion": [["init_schema", "open"], ["ensure_restore_target_schema", "open"], ["ensure_restore_target_schema", "open"]],
  "pion/station-main/packages/station_store/src/usage_compact.pion": [["install_compact_usage", "open"], ["stop_usage_indexes", "open"], ["stop_usage_indexes", "open"]],
  "pion/station-host/host_sessions/src/usage_maintenance.pion": [["usage_maint_install_all", "open"], ["has_retired_usage_tables", "open"]],
  "pion/station-host/host_vault/src/schema.pion": [["schema_installed", "open"], ["has_legacy_lookup_triggers", "open"]],
};

/// Production sources. The schema guard skips sql_db itself.
function stationPionSources(includeSqlDb = false): string[] {
  const out: string[] = [];
  for (const root of ["pion/station/packages", "pion/station-main/packages", "pion/station-host"]) {
    for (const full of walkPionFiles(join(REPO_ROOT, root))) {
      const rel = relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (!includeSqlDb && rel.startsWith("pion/station/packages/sql_db/")) continue;
      if (rel.endsWith("_test.pion") || /\/tests?\//.test(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

test("Static guard: station packages ask sql_db's kept schema, never read sqlite_master themselves", () => {
  assert.equal(findSchemaTableReads('let _ = db.all("SELECT 1 FROM sqlite_master WHERE name = ?", [n])').length, 1);
  assert.equal(findSchemaTableReads('let _ = db.all("SELECT name FROM " +\n  "sqlite_schema WHERE type=\'index\'", [])').length, 1);
  assert.equal(findSchemaTableReads('let _ = db.all("select sql from SQLITE_MASTER", [])').length, 1);
  assert.equal(findSchemaTableReads('let _ = db.sqlite_master_sql("table", "threads")').length, 0, "the kept probe's name is no read");
  assert.equal(findSchemaTableReads('// SELECT sql FROM sqlite_master\nlet x = 1').length, 0, "a comment is no read");
  assert.equal(findSchemaTableReads('pub fn a() {\n  1\n}\nfn Db::b() {\n  db.first("SELECT 1 FROM sqlite_master", [])\n}')[0]!.fn, "Db::b");
  assert.equal(findSchemaTableReads('fn a() {\n  1\n}\npub async fn Db::b() {\n  db.first("SELECT 1 FROM sqlite_master", [])\n}')[0]!.fn, "Db::b");
  const across = findSchemaTableReads('fn a() {\n  let _ = "SELECT " + f(\n    1,\n  ) + " FROM t"\n}\nfn b() {\n  db.first("SELECT 1 FROM sqlite_master", [])\n}');
  assert.deepStrictEqual([across[0]!.line, across[0]!.fn], [7, "b"], "lines inside a folded `+ expr(...)` are counted");
  const sources = stationPionSources();
  assert.ok(sources.some((f) => f.startsWith("pion/station/packages/readops_core/")), "readops guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station-host/host_sessions/src/")), "station-host guarded");
  assert.ok(!sources.some((f) => f.startsWith("pion/station/packages/sql_db/")), "sql_db keeps the schema");
  const seen = new Set<string>();
  for (const rel of sources) {
    const found = findSchemaTableReads(readFileSync(join(REPO_ROOT, rel), "utf8"));
    if (found.length === 0) continue;
    seen.add(rel);
    const allowed = (SCHEMA_READS_ALLOWED[rel] ?? []).map(([fn]) => fn);
    const left = [...allowed];
    for (const r of found) {
      const at = left.indexOf(r.fn);
      assert.ok(at >= 0, `sqlite_master read in ${rel}:${r.line} (${r.fn}): ask Db::has_schema or sqlite_master_sql — ${r.sql}`);
      left.splice(at, 1);
    }
    assert.deepStrictEqual(left, [], `${rel} reads sqlite_master less now: drop ${left.join(", ")} from SCHEMA_READS_ALLOWED`);
  }
  const gone = Object.keys(SCHEMA_READS_ALLOWED).filter((f) => !seen.has(f));
  assert.deepStrictEqual(gone, [], "no longer read sqlite_master: drop them from SCHEMA_READS_ALLOWED");
});

// ── Station packages set a connection's own settings through sql_db's `Db::set_*`, never a `PRAGMA` run as a statement:
// `exec`/`run` take a statement naming no table for a write to every one, letting go every answer the process keeps by
// its shared write generations (outflowChats, live projects, mesh announcements, member events' workspaces) ──

// Only inspect the first argument. Skip strings outside calls and keep offsets for diagnostics.
function findConnPragmaStatements(source: string): { line: number; sql: string }[] {
  const code = stripPionCommentsLexical(source, true);
  const out: { line: number; sql: string }[] = [];
  const token = /"(?:\\.|[^"\\])*"|\.\s*(?:exec|run)\s*\(|[()[\]{},]|\w+_PRAGMAS\b/g;
  for (const call of code.matchAll(token)) {
    if (!call[0].startsWith(".")) continue;
    const args = new RegExp(token, "g");
    args.lastIndex = call.index + call[0].length;
    let depth = 0;
    let sql = "";
    for (let m = args.exec(code); m; m = args.exec(code)) {
      const t = m[0];
      if (t.startsWith('"')) sql += t.slice(1, -1);
      else if (t.endsWith("_PRAGMAS")) sql += t;
      else if (t === "," && !depth) break;
      else if (t.endsWith("(") || t === "[" || t === "{") depth++;
      else if (t !== ",") {
        if (depth === 0) break;
        depth--;
      }
    }
    if (/\bPRAGMA\s+(?!\s*user_version\s*=)|\w+_PRAGMAS\b/i.test(sql)) {
      out.push({ line: code.slice(0, call.index).split("\n").length, sql: sql.slice(0, 120) });
    }
  }
  return out;
}

test("Static guard: station packages set a connection's own PRAGMAs through Db::set_*, never exec or run", () => {
  assert.equal(findConnPragmaStatements('let _ = db.exec("PRAGMA query_only = ON")').length, 1);
  assert.equal(findConnPragmaStatements('match ro.exec("PRAGMA query_only = ON;") {').length, 1);
  assert.equal(findConnPragmaStatements('let _ = db.exec("PRAGMA busy_timeout = " + MS.to_string())').length, 1);
  assert.equal(findConnPragmaStatements('match db.exec(\n    "PRAGMA busy_timeout = " +\n    wait.to_string() +\n    "; PRAGMA journal_mode = WAL;",\n  ) {').length, 1, "folded across lines");
  assert.equal(findConnPragmaStatements('let _ = db.exec("PRAGMA schema_version;")').length, 1);
  assert.equal(findConnPragmaStatements('let _ = d.exec("PRAGMA shrink_memory")').length, 1);
  assert.equal(findConnPragmaStatements('let _ = db.run("pragma main.cache_size = -1024", [])').length, 1, "any case, a schema named");
  assert.equal(findConnPragmaStatements('let _ = db.exec("CREATE TABLE t(x); PRAGMA journal_mode = WAL")').length, 1, "after another statement");
  assert.equal(findConnPragmaStatements('db.exec("PRAGMA user_version = " + V.to_string())?').length, 0, "a schema's own version");
  assert.equal(findConnPragmaStatements('let _ = db.first("PRAGMA schema_version", [])').length, 0, "a read is no setting");
  assert.equal(findConnPragmaStatements('let _ = db.set_query_only(true)').length, 0);
  assert.equal(findConnPragmaStatements('// db.exec("PRAGMA query_only = ON")\nlet x = 1').length, 0, "a comment is no call");
  assert.equal(findConnPragmaStatements('let _ = db.exec(sql_of("x"))\nlet y = "PRAGMA query_only = ON"').length, 0, "a literal outside the call");
  assert.deepStrictEqual(findConnPragmaStatements('fn a() {\n  1\n}\nfn b() {\n  let _ = db.exec("PRAGMA query_only = ON")\n}').map((f) => f.line), [5]);
  assert.equal(findConnPragmaStatements('/* db.run("PRAGMA query_only = ON", []) */').length, 0);
  assert.equal(findConnPragmaStatements('db.exec("PRAG" +\n /* part */ "MA busy_timeout = 0")').length, 1);
  for (const name of ["sql_db::WRITER_WAL_PRAGMAS", "READ_CONN_PRAGMAS", "WRITER_CONN_PRAGMAS"]) {
    assert.equal(findConnPragmaStatements("db.exec(\n  " + name + ")").length, 1);
  }
  assert.equal(findConnPragmaStatements('db.exec("PRAGMA user_version = 1; PRAGMA temp_store = FILE")').length, 1);
  assert.equal(findConnPragmaStatements('db.exec("SELECT 1"); db.first("PRAGMA schema_version", [])').length, 0);
  // These settings run directly on sqlite_ffi::Db, which has no shared generations.
  const sources = stationPionSources(true).filter((rel) =>
    rel !== "pion/station/packages/reader_cli/src/reader_cli.pion" &&
    rel !== "pion/station-host/host_upkeep/src/wal_upkeep.pion");
  assert.ok(sources.some((f) => f.startsWith("pion/station-host/host_sessions/src/")), "station-host guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station-main/packages/station_store/")), "station-main guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station/packages/builders_replica/")), "the reader's packages guarded");
  const found: string[] = [];
  for (const rel of sources) {
    for (const f of findConnPragmaStatements(readFileSync(join(REPO_ROOT, rel), "utf8"))) {
      found.push(`${rel}:${f.line}: ${f.sql}`);
    }
  }
  assert.deepStrictEqual(found, [], "set a connection's own settings through sql_db's Db::set_* (sql_db/AGENTS.md)");
});

// ── Production station code must never reference `.handle_id` or `::handle_id` outside `sql_db.pion`:
// `Db::handle_id()` sets `raw_handle_exposed` / `conn_has_untrusted_temp`, blocking `BRIEF` reuse
// and inducing spurious `EXT_MISMATCH_WAVE`. Production read caches must use `Db::conn_token()`. ──

function findHandleIdCalls(source: string): { line: number; text: string }[] {
  const code = stripPionCommentsLexical(source);
  const out: { line: number; text: string }[] = [];
  const rawLines = source.split("\n");
  for (const m of code.matchAll(/(?:\.|::)\s*handle_id\b/g)) {
    const line = code.slice(0, m.index).split("\n").length;
    out.push({ line, text: (rawLines[line - 1] ?? "").trim() });
  }
  return out;
}

test("Static guard: station production code forbids .handle_id and ::handle_id outside sql_db.pion", () => {
  // Counter-example self-tests: catches real calls and value references (dot, qualified ::, grouped call,
  // function value, spaced, multiline, and post-URL-string calls), skips comments, string literals,
  // and longer identifiers like `handle_id_next`.
  assert.equal(findHandleIdCalls("let _ = db.handle_id()").length, 1);
  assert.equal(findHandleIdCalls("let _ = (db.handle_id)()").length, 1);
  assert.equal(findHandleIdCalls("let f = sql_db::Db::handle_id").length, 1);
  assert.equal(findHandleIdCalls("let id = conn . handle_id ()").length, 1);
  assert.equal(findHandleIdCalls("let _ = sql_db::Db::handle_id(db)").length, 1);
  assert.equal(findHandleIdCalls("let _ = Db :: handle_id (db)").length, 1);
  assert.deepStrictEqual(
    findHandleIdCalls("fn a() {\n  let _ = db\n    .handle_id()\n}").map((h) => h.line),
    [3],
  );
  assert.equal(
    findHandleIdCalls('let u = "https://example.com"; let _ = db.handle_id()').length,
    1,
    "URL string literal before .handle_id must NOT hide the reference",
  );
  assert.equal(findHandleIdCalls("// db.handle_id()\n/* conn.handle_id() */\n// Db::handle_id(db)\nlet x = 1").length, 0);
  assert.equal(findHandleIdCalls('let s = "db.handle_id() sql_db::Db::handle_id(db)"').length, 0);
  assert.equal(findHandleIdCalls('let s = "ok \\" db.handle_id()"').length, 0);
  assert.equal(findHandleIdCalls("let _ = db.conn_token()").length, 0);
  assert.equal(findHandleIdCalls("let _ = db.handle_id_next()").length, 0);
  assert.equal(findHandleIdCalls("let _ = Db::handle_id_str(db)").length, 0);

  const commonSrc = readFileSync(join(REPO_ROOT, "pion/station/packages/readops_core/src/common.pion"), "utf8");
  assert.ok(
    findHandleIdCalls(commonSrc + "\nlet _ = db.handle_id()\n").length >= 1,
    "mutated readops_core/src/common.pion with .handle_id must be caught",
  );

  const allowedFile = "pion/station/packages/sql_db/src/sql_db.pion";
  const sources = stationPionSources(true).filter((rel) => rel !== allowedFile);
  assert.ok(sources.some((f) => f.startsWith("pion/station/packages/readops_core/")), "readops guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station/packages/sql_db/src/") && f !== allowedFile), "other sql_db sources guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station-main/packages/station_store/")), "station-main guarded");
  assert.ok(sources.some((f) => f.startsWith("pion/station-host/host_sessions/src/")), "station-host guarded");
  assert.ok(!sources.includes(allowedFile), "sql_db.pion defines/forwards handle_id");
  assert.ok(!sources.some((f) => f.endsWith("_test.pion") || /\/tests?\//.test(f)), "test files excluded");

  const found: string[] = [];
  for (const rel of sources) {
    for (const hit of findHandleIdCalls(readFileSync(join(REPO_ROOT, rel), "utf8"))) {
      found.push(`${rel}:${hit.line}: ${hit.text}`);
    }
  }
  assert.deepStrictEqual(
    found,
    [],
    "forbidden handle_id reference in production code (use Db::conn_token() instead so BRIEF and EXT_MISMATCH_WAVE stay clean)",
  );
});

test("Static guard: .node-version matches Pion own-node and Colab default Node versions", () => {
  const nodeVersion = readFileSync(join(REPO_ROOT, ".node-version"), "utf8").trim();
  assert.match(nodeVersion, /^\d+\.\d+\.\d+$/, ".node-version must be semver");

  const ownNodeSrc = readFileSync(join(REPO_ROOT, "pion/station-host/host_main/src/updates_own_node.pion"), "utf8");
  const ownMatch = ownNodeSrc.match(/let\s+DEFAULT_OWN_NODE_VERSION\s*:\s*String\s*=\s*"([^"]+)"/);
  assert.ok(ownMatch, "DEFAULT_OWN_NODE_VERSION not found in updates_own_node.pion");
  assert.equal(ownMatch[1], nodeVersion, "updates_own_node.pion DEFAULT_OWN_NODE_VERSION drifted from .node-version");

  const colabSrc = readFileSync(join(REPO_ROOT, "pion/station-host/host_sessions/src/colab_sandbox_cli.pion"), "utf8");
  const colabMatch = colabSrc.match(/fn\s+colab_default_node_version\(\)\s*->\s*String\s*\{\s*"v?([^"]+)"\s*\}/);
  assert.ok(colabMatch, "colab_default_node_version() not found in colab_sandbox_cli.pion");
  assert.equal(colabMatch[1], nodeVersion, "colab_sandbox_cli.pion colab_default_node_version() drifted from .node-version");
});
