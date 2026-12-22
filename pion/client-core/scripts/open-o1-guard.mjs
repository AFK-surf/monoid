#!/usr/bin/env node
// Static guard of what an account's database does as it opens (store's schema), the Pion core's alone:
// 1. The columns SQLite makes of a chat's JSON (`store`'s chat_tag.pion `chat_columns`) are only ever added to: every
//    published one keeps its name, its place and its definition (`PUBLISHED`, which only grows). A database an older app
//    wrote keeps its columns, so a definition changed in place would read differently by what wrote the row: a new
//    meaning is a new column.
// 2. The `ensure*` steps an open runs write nothing unbounded: no `INSERT ... SELECT` or `UPDATE ... WHERE` without a
//    `LIMIT` (work that grows with the database is a task of maintenance.json, after the first views). `OVER` holds the
//    ones from before at the most they may have, which may only fall.
//
//   node pion/client-core/scripts/open-o1-guard.mjs [--check] [--self-test]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const PUBLISHED_CHAT_COLUMNS = [
  ["hidden", "(json_type(j, '$.hidden') IS 'true')"],
  ["led", "(json_type(j, '$.opener.led') IS 'true')"],
  ["title", "(CASE json_type(j, '$.title') WHEN 'text' THEN json_extract(j, '$.title') END)"],
  ["archived_mark", "(json_type(j, '$.archived') IS 'object')"],
  [
    "archived_at",
    "(CASE WHEN json_type(j, '$.archived') IS NOT 'object' THEN NULL WHEN coalesce(json_type(j, '$.archived.at'), 'null') = 'null' THEN (CASE WHEN json_type(j, '$.lastActiveAt') IN ('integer', 'real') THEN json_extract(j, '$.lastActiveAt') END) WHEN json_type(j, '$.archived.at') IN ('integer', 'real') THEN json_extract(j, '$.archived.at') END)",
  ],
  ["project", "(CASE json_type(j, '$.project') WHEN 'text' THEN json_extract(j, '$.project') END)"],
  ["origin_thread", "(CASE WHEN json_type(j, '$.origin.thread') IN ('integer', 'real') THEN json_extract(j, '$.origin.thread') END)"],
  [
    "tags_json",
    "(CASE json_type(j, '$.tags') WHEN 'array' THEN (SELECT CASE WHEN count(*) > 0 THEN json_group_array(jt.value) END FROM json_each(j, '$.tags') AS jt WHERE jt.type = 'text' AND jt.value <> '') END)",
  ],
  [
    "agents_json",
    "(CASE json_type(j, '$.agents') WHEN 'array' THEN (SELECT CASE WHEN count(*) > 0 THEN json_group_array(json_extract(ja.value, '$.key')) END FROM json_each(j, '$.agents') AS ja WHERE ja.type = 'object' AND json_type(ja.value, '$.key') = 'text') END)",
  ],
  ["creator", "(json_extract(j, '$.creator'))"],
  ["created_at", "(CASE WHEN json_type(j, '$.createdAt') IN ('integer', 'real') THEN json_extract(j, '$.createdAt') END)"],
  ["pin_folder", "(CASE json_type(j, '$.pinFolder') WHEN 'text' THEN json_extract(j, '$.pinFolder') END)"],
];

const norm = (s) => s.replace(/\s+/g, " ").trim();

export function pionChatColumnsOf(chatTagPion) {
  const m = /pub fn chat_columns\(j : String\) -> Array\[\(String, String\)\] \{\s*\[([\s\S]*?)\n  \]\n\}/.exec(chatTagPion);
  if (!m) throw new Error("chat_columns not found in chat_tag.pion");
  const out = [];
  for (const row of m[1].matchAll(/\(\s*"([^"]+)"\s*,\s*("[\s\S]*?")\s*,?\s*\),/g)) {
    const expr = row[2]
      .replace(/"\s*\+\s*j\s*\+\s*"/g, "j")
      .replace(/"\s*\+\s*\n\s*"/g, " ")
      .replace(/\\n/g, " ")
      .replace(/^"|"$/g, "");
    out.push([row[1], norm(expr)]);
  }
  return out;
}

export function checkPublishedChatColumns(chatTagPion) {
  const errs = [];
  const pion = pionChatColumnsOf(chatTagPion);
  if (pion.length < PUBLISHED_CHAT_COLUMNS.length) errs.push(`chat_columns has ${pion.length} columns, fewer than the ${PUBLISHED_CHAT_COLUMNS.length} published`);
  PUBLISHED_CHAT_COLUMNS.forEach(([name, expected], i) => {
    const [got, expr] = pion[i] ?? [];
    if (got !== name) errs.push(`chat_columns[${i}] is ${got ?? "none"}, published as ${name}: a published column keeps its place`);
    else if (expr !== expected) errs.push(`chat_columns[${name}] drifted from its published definition: add a new column instead`);
  });
  return errs;
}

const ENSURE_FILES = [
  "pion/client-core/packages/store/src/schema.pion",
  "pion/client-core/packages/store/src/schema_open.pion",
  "pion/client-core/packages/store/src/chat_tag.pion",
  "pion/client-core/packages/store/src/slack_said.pion",
];

// Legacy sync-only test paths inside `ensure*` that still hold unbounded backfill SQL. May only shrink; never add one.
const OVER = {
  "pion/client-core/packages/store/src/slack_said.pion:ensure_slack_said_inner": 1,
};

/// The rest of the one SQL statement starting at `from` in `body`, stopping at `;`, a literal's end (`"`, `` ` ``) or a
/// line comment (`//`, `--`), so a `LIMIT` in a following statement or comment never masks an unbounded write.
function sameStatementTail(body, from) {
  let out = "";
  for (let i = from; i < body.length; i++) {
    const ch = body[i];
    if (ch === ";" || ch === "`" || ch === '"') break;
    if ((ch === "/" && body[i + 1] === "/") || (ch === "-" && body[i + 1] === "-")) {
      while (i < body.length && body[i] !== "\n") i++;
      continue;
    }
    out += ch;
  }
  return out;
}

export function findUnboundedEnsureWrites(relPath, source) {
  const lines = source.split("\n");
  const hits = {};
  let i = 0;
  while (i < lines.length) {
    const m = /^(?:pub\s+)?fn\s+(ensure\w*)\b/.exec(lines[i]);
    if (!m) {
      i++;
      continue;
    }
    const fnName = m[1];
    const start = i;
    let depth = 0;
    let opened = false;
    while (i < lines.length) {
      for (const ch of lines[i]) {
        if (ch === "{") {
          depth++;
          opened = true;
        } else if (ch === "}") depth--;
      }
      i++;
      if (opened && depth <= 0) break;
    }
    const body = lines.slice(start, i).join("\n");
    const sqlRe = /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+[^;"`]*?\bSELECT\b|UPDATE\s+\w+\s+SET\b[^;"`]*?\bWHERE\b)/gis;
    for (const km of body.matchAll(sqlRe)) {
      if (/\bLIMIT\b/i.test(sameStatementTail(body, km.index + km[0].length))) continue;
      const key = `${relPath}:${fnName}`;
      hits[key] = (hits[key] ?? 0) + 1;
    }
  }
  const errs = [];
  for (const [key, count] of Object.entries(hits)) {
    const allowed = OVER[key] ?? 0;
    if (count > allowed) errs.push(`${key} has ${count} unbounded INSERT...SELECT / UPDATE...WHERE write(s) without LIMIT (allowed: ${allowed})`);
  }
  return errs;
}

function selfTest() {
  const one = (expr) => `pub fn chat_columns(j : String) -> Array[(String, String)] {\n  [\n${expr}\n  ]\n}`;
  const all = PUBLISHED_CHAT_COLUMNS.map(([n, e]) => `    ("${n}", "${e.replace(/\bj\b/g, '" + j + "')}"),`).join("\n");
  assert.deepEqual(checkPublishedChatColumns(one(all)), []);
  assert.deepEqual(checkPublishedChatColumns(one(`${all}\n    ("extra", "(json_extract(" + j + ", '$.extra'))"),`)), [], "a column added after the published ones");
  assert.ok(checkPublishedChatColumns(one(all.replace("IS 'true')", "IS 'false')"))).some((e) => e.includes("chat_columns[hidden] drifted")));
  assert.ok(checkPublishedChatColumns(one(all.split("\n").slice(1).join("\n"))).some((e) => e.includes("keeps its place")));
  assert.equal(findUnboundedEnsureWrites("f.pion", `pub fn ensure_demo(db : Sql) {\n  db.exec("UPDATE chat SET made = 5 WHERE made IS NULL LIMIT 256")\n}`).length, 0);
  assert.equal(findUnboundedEnsureWrites("f.pion", `pub fn ensure_demo(db : Sql) {\n  db.exec("UPDATE chat SET made = 5 WHERE made IS NULL")\n}`).length, 1);
  // A LIMIT in a following statement or comment must not mask an unbounded write.
  assert.equal(findUnboundedEnsureWrites("f.pion", `pub fn ensure_demo(db : Sql) {\n  db.exec("UPDATE chat SET made = 5 WHERE made IS NULL")\n  // LIMIT 1\n  db.all("SELECT 1 FROM chat LIMIT 1")\n}`).length, 1);
  assert.equal(findUnboundedEnsureWrites("f.pion", `fn ensure_demo(db : Sql) {\n  db.exec("INSERT INTO t SELECT * FROM s")\n}`).length, 1);
  console.log("open-o1-guard self-test: ok");
}

if (process.argv.includes("--self-test")) selfTest();
if (process.argv.includes("--check") || !process.argv.includes("--self-test")) {
  const errs = checkPublishedChatColumns(readFileSync(join(ROOT, "pion/client-core/packages/store/src/chat_tag.pion"), "utf8"));
  for (const rel of ENSURE_FILES) errs.push(...findUnboundedEnsureWrites(rel, readFileSync(join(ROOT, rel), "utf8")));
  if (errs.length > 0) {
    for (const e of errs) console.error(`open-o1-guard: ${e}`);
    process.exit(1);
  }
  console.log(`open-o1-guard: ${PUBLISHED_CHAT_COLUMNS.length} published chat_columns + ${ENSURE_FILES.length} ensure* files verified`);
}
