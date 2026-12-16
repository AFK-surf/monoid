// The SQLite statements both cores' account databases are kept by, as `gen-maint.mjs` writes them into
// `packages/store/src/maint_gen.pion` (`store`'s chat_tag.pion, chat_filter.pion, md_layout.pion and entry things):
// the chat list's counts (`chat_counts`: its table, triggers, rebuild and overlay, and the reads of it, `listCounts`,
// `projectCounts`, which `test/pion-scale-gate.test.mjs` holds to their plans), the sparse set of entries that may carry
// a chat's links or media (`entry_thing`) and the Markdown cache's layout and copy (`md_kept`). One chat's bucket key and
// contribution are the same for inserts, updates and the rebuild. Plain strings with nothing of a runtime.

// ── the chat list's counts ──

export const CHAT_COUNTS_REMAKE = "chat_counts_rebuild";
export const countsTable = `CREATE TABLE IF NOT EXISTS chat_counts (
  station TEXT NOT NULL,
  project TEXT NOT NULL,
  project_null INTEGER NOT NULL,
  mine INTEGER NOT NULL,
  hidden INTEGER NOT NULL,
  watched INTEGER NOT NULL,
  unread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  run INTEGER NOT NULL,
  group_run INTEGER NOT NULL,
  asks INTEGER NOT NULL,
  done INTEGER NOT NULL,
  alert INTEGER NOT NULL,
  waiting INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (station, project, project_null, mine, hidden, watched, unread)
) WITHOUT ROWID;`;

const keys = ["station", "project", "project_null", "mine", "hidden", "watched", "unread"];
const metrics = ["n", "run", "group_run", "asks", "done", "alert", "waiting", "active"];
const listed = (r) => `${r}.archived = 0 AND coalesce(${r}.led, 0) = 0`;
const flags = (prefix) => [
  `coalesce(${prefix}mine = 1, 0)`, `(coalesce(${prefix}hidden, 0) = 1)`,
  `coalesce(${prefix}watched = 1, 0)`, `coalesce(${prefix}unread = 1, 0)`,
];
const bucket = (r) => [
  `${r}.station`, `coalesce(${r}.project, '')`, `(${r}.project IS NULL)`, ...flags(`${r}.`),
];
const values = (r) => [
  "1", `(${r}.state IS 'run')`, `(CASE WHEN ${r}.state IS NOT NULL THEN ${r}.state IS 'run' ELSE coalesce(${r}.running, 0) = 1 END)`,
  `coalesce(${r}.asks = 1, 0)`, `(${r}.tone IS 'done')`, `(${r}.tone IS 'alert')`, `coalesce(${r}.waiting = 1, 0)`,
  `(CASE WHEN ${r}.state IS NOT NULL OR coalesce(${r}.asks, 0) = 1 OR ${r}.pinned_at IS NOT NULL THEN 1 ELSE 0 END)`,
];
const contribution = (r) => [`(${listed(r)})`, ...bucket(r), ...values(r).slice(1)].join(", ");
const changed = `(${contribution("old")}) IS NOT (${contribution("new")})`;
const insert = `INSERT INTO chat_counts (${[...keys, ...metrics].join(", ")})`;
const increment = `ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${metrics.map((m) => `${m} = ${m} + excluded.${m}`).join(", ")}`;
export const refillCounts = `${insert}
SELECT ${[...bucket("c"), ...values("c")].join(", ")}
FROM chat AS c WHERE ${listed("c")}
${increment}`;

const oldKey = keys.map((k, i) => `${k} = ${bucket("old")[i]}`).join(" AND ");
const remove = (guard) => `UPDATE chat_counts SET ${metrics.map((m, i) => `${m} = ${m} - ${values("old")[i]}`).join(", ")}
        WHERE ${guard}${oldKey};
        DELETE FROM chat_counts WHERE ${guard}${oldKey} AND n <= 0;`;
const add = (guard) => `${insert}
        SELECT ${[...bucket("new"), ...values("new")].join(", ")} WHERE ${guard}${listed("new")}
        ${increment};`;
const move = (guard) => `${remove(guard + listed("old") + " AND ")}
        ${add(guard)}`;

// Even with recursive_triggers off, the inner UPDATE in chat_made_set fires chat_counts_set.
// Apply only the outer statement's explicit column changes here, before that UPDATE derives the final values.
export const countsBeforeDerive = move(`${changed} AND `);
export const countsTriggers = [
  ["chat_counts_put", `CREATE TRIGGER chat_counts_put AFTER INSERT ON chat WHEN ${listed("new")}
      BEGIN
        ${add("")}
      END`],
  ["chat_counts_set", `CREATE TRIGGER chat_counts_set AFTER UPDATE OF station, archived, led, project, mine, hidden, watched, unread, state, running, asks, tone, waiting, pinned_at ON chat
      WHEN (old.made IS NOT new.made OR old.json IS new.json) AND ${changed}
      BEGIN
        ${move("")}
      END`],
  ["chat_counts_drop", `CREATE TRIGGER chat_counts_drop AFTER DELETE ON chat WHEN ${listed("old")}
      BEGIN
        ${remove("")}
      END`],
];

export const oldMadeStart = `CREATE TRIGGER chat_made_set AFTER UPDATE OF json ON chat
      WHEN old.made IS new.made
      BEGIN`;
export const madeStart = `CREATE TRIGGER chat_made_set AFTER UPDATE OF json ON chat
      WHEN old.made IS new.made AND old.json IS NOT new.json
      BEGIN
        ${countsBeforeDerive}`;

// Both cores bind stations, mine, hidden, watching, project mode, project and unread.
const project = "(CASE WHEN b.project_null THEN NULL ELSE b.project END)";
const visible = (r) => `(?2 = 0 OR ${r}.mine = 1) AND (?3 = 2 OR coalesce(${r}.hidden, 0) = ?3)
    AND (?4 = 0 OR ${r}.watched = 1) AND (?7 = 0 OR ${r}.unread = 1)`;
const matching = (raw, ws = false) => {
  const r = raw ? "c" : "b";
  const scope = ws ? "b.ws = ?1" : `${r}.station IN (SELECT value FROM json_each(?1))`;
  return `${scope} AND ${visible(r)}
    AND (?5 = 0 OR (?5 = 1 AND coalesce(${r}.project, '') = '') OR (?5 = 2 AND ${raw ? "" : "b.project_null = 0 AND "}${r}.project = ?6))`;
};
// Each side starts at the overlay key. The same row can appear on both sides.
const point = (kind) => {
  const key = "substr(k.value, instr(k.value, char(1)) + 1)";
  return `SELECT CAST(c.rowid AS TEXT), c.station, c.project, ${values("c").slice(1, 6).join(", ")}, c.last_active, (CASE WHEN c.state IS NOT NULL OR coalesce(c.asks, 0) = 1 OR c.pinned_at IS NOT NULL OR (c.mine = 1 AND c.unread = 1) THEN 1 ELSE 0 END)
  FROM json_each(?${kind === "thread" ? 8 : 9}) AS k CROSS JOIN chat AS c INDEXED BY chat_${kind}
  WHERE c.station = substr(k.value, 1, instr(k.value, char(1)) - 1)
    AND c.${kind} = ${kind === "thread" ? `CAST(${key} AS INTEGER)` : key}
    AND ${listed("c")} AND ${matching(true)}`;
};
export const overlayRows = `${point("thread")} UNION ALL ${point("session")}`;
export const overlayLatest = `SELECT l.last_active FROM chat AS l INDEXED BY chat_group
    WHERE l.station = ?1 AND ${listed("l")} AND l.project IS ?5 AND ${visible("l")}
      AND l.rowid NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?6))
    ORDER BY l.last_active DESC LIMIT 1`;
const latest = (filter) => `(SELECT l.last_active FROM chat AS l INDEXED BY chat_group
    WHERE l.station = b.station AND ${listed("l")} AND l.project IS ${project}
      AND ${filter}
    ORDER BY l.last_active DESC LIMIT 1)`;

// A workspace bucket adds the same metrics as the station groups. The only writers of
// chat_counts update metrics in place and move keys by removing and adding rows.
const wsKey = keys.slice(1);
const wsMetrics = metrics.filter(m => m !== "run" && m !== "waiting");
const workspace = station => `substr(${station},1,instr(${station},'/')-1)`;
const wsAdd = `ON CONFLICT DO UPDATE SET ${wsMetrics.map(m => `${m}=${m}+excluded.${m}`).join(",")}`;
const wsColumns = cols => cols.map(k => `${k} ${k === "project" ? "TEXT" : "INTEGER"} NOT NULL`).join(",");
const wsTable = `CREATE TABLE IF NOT EXISTS chat_ws_counts(ws TEXT NOT NULL,${wsColumns([...wsKey,...wsMetrics])},PRIMARY KEY(ws,${wsKey})) WITHOUT ROWID`;
const wsCursor = `CREATE TABLE IF NOT EXISTS chat_ws_counts_fill(k INTEGER PRIMARY KEY CHECK(k=1),station TEXT NOT NULL,${wsColumns(wsKey)}) WITHOUT ROWID`;
// Seek the newest row in each matching bucket. Unary + removes INTEGER affinity from
// the bucket key so SQLite can use all four expression keys without a sort.
const wsFlags = flags("l.").map((expr, i) => `${expr} = +b.${keys[i + 3]}`).join(" AND ");
const wsIndex = `CREATE INDEX IF NOT EXISTS chat_ws_group ON chat (${workspace("station")},project,${flags("")},last_active DESC) WHERE archived = 0 AND coalesce(led, 0) = 0`;
const wsRefill = lower => `INSERT INTO chat_ws_counts SELECT ${workspace("station")},${wsKey},${wsMetrics} FROM (SELECT ${keys},${wsMetrics}
  FROM chat_counts WHERE ${lower} ORDER BY ${keys} LIMIT ?) WHERE instr(station,'/')>1 ${wsAdd}`;
function wsTriggers(fill) {
  const name = fill ? "chat_ws_counts_fill" : "chat_ws_counts";
  const counted = r => `instr(${r}.station,'/')>1` + (fill ?
    ` AND (${keys.map(k => r + "." + k)}) <= (SELECT ${keys} FROM chat_ws_counts_fill WHERE k=1)` : "");
  const key = `ws=${workspace("old.station")} AND ${wsKey.map(k => k+"=old."+k).join(" AND ")}`;
  const trim = `DELETE FROM chat_ws_counts WHERE ${key} AND n<=0;`;
  const adjust = update => wsMetrics.map(m => `${m}=${m}-old.${m}${update ? "+new."+m : ""}`).join(",");
  const trigger = (suffix, event, when, body) => {
    const id = name + "_" + suffix;
    return [id.toUpperCase(), `CREATE TRIGGER ${id} AFTER ${event} ON chat_counts WHEN ${when} BEGIN ${body} END`];
  };
  return [
    trigger("put", "INSERT", counted("new"), `INSERT INTO chat_ws_counts VALUES(${workspace("new.station")},${[...wsKey,...wsMetrics].map(k => "new."+k)}) ${wsAdd};`),
    trigger("set", "UPDATE", counted("old"), `UPDATE chat_ws_counts SET ${adjust(true)} WHERE ${key}; DELETE FROM chat_ws_counts WHERE new.n<=0 AND ${key} AND n<=0;`),
    trigger("drop", "DELETE", "old.n>0 AND "+counted("old"), `UPDATE chat_ws_counts SET ${adjust(false)} WHERE ${key}; ${trim}`),
  ];
}

export const workspaceCounts = {
  CHAT_WS_TABLE: wsTable, CHAT_WS_CURSOR: wsCursor, CHAT_WS_INDEX: wsIndex,
  CHAT_WS_KEYS: keys.join(","),
  CHAT_WS_FIRST: wsRefill("station >= ''"),
  CHAT_WS_NEXT: wsRefill(`(${keys}) > (${keys.map(() => "?")})`),
  ...Object.fromEntries([...wsTriggers(false), ...wsTriggers(true)]),
  CHAT_WS_GROUPS: `SELECT b.project,sum(b.n),sum(b.group_run),sum(b.asks),sum(b.done),
    MAX((SELECT l.last_active FROM chat AS l INDEXED BY chat_ws_group
      WHERE ${workspace("l.station")} = ?1 AND ${listed("l")} AND l.project IS ${project}
        AND ${wsFlags} ORDER BY l.last_active DESC LIMIT 1)),
    sum(b.alert),sum(CASE WHEN b.mine = 1 AND b.unread = 1 THEN b.n ELSE b.active END)
    FROM chat_ws_counts AS b WHERE ${matching(false, true)} GROUP BY b.project,b.project_null`,
};

export function projectCounts(pion) {
  return `SELECT ${pion ? "" : "b.station, "}${project}, b.n, b.run, ${latest("coalesce(l.hidden, 0) = 0")},
    b.alert, b.asks, b.done, b.waiting${pion ? ", b.station" : ""}
  FROM (
    SELECT station, project, project_null, sum(n) AS n, sum(${pion ? "group_run" : "run"}) AS run,
      sum(alert) AS alert, sum(asks) AS asks, sum(done) AS done, sum(waiting) AS waiting
    FROM chat_counts WHERE station IN (SELECT value FROM json_each(?1)) AND hidden = 0
    GROUP BY station, project, project_null
  ) AS b`;
}

export function listCounts(pion, groups, withLatest) {
  const run = pion && groups ? "group_run" : "run";
  const source = `FROM chat_counts AS b WHERE ${matching(false)}`;
  if (!groups) {
    if (pion) return `SELECT b.station, sum(b.n), sum(b.run) ${source} GROUP BY b.station`;
    return `SELECT b.station, sum(b.n), sum(b.run) > 0, sum(b.run) ${source} GROUP BY b.station`;
  }
  const activeExpr = "sum(CASE WHEN b.mine = 1 AND b.unread = 1 THEN b.n ELSE b.active END)";
  const grouped = `${source} GROUP BY b.station, b.project, b.project_null`;
  if (!withLatest) return `SELECT b.station, ${project}, sum(b.n), sum(b.${run}), sum(b.asks), sum(b.done), sum(b.alert), ${activeExpr} ${grouped}`;
  const cols = `b.station, ${project}, b.n, b.run, b.asks, b.done, ${latest(visible("l"))}, b.alert, b.active`;
  const projects = `FROM (
    SELECT b.station, b.project, b.project_null, sum(b.n) AS n, sum(b.${run}) AS run,
      sum(b.asks) AS asks, sum(b.done) AS done, sum(b.alert) AS alert, ${activeExpr} AS active ${grouped}
  ) AS b`;
  if (pion) return `SELECT json_group_array(json_array(${cols})) ${projects}`;
  return `SELECT ${cols} ${projects}`;
}

// Only the rows of this answer are mutable. Group keys retain the distinction between NULL and "".

// ── the entries that may contribute to a chat's links or media ──

export const ENTRY_THING_FILL_KEY = "entry_thing_fill";
const pred = (json) => `json_array_length(${json}, '$.attachments') > 0 OR instr(COALESCE(json_extract(${json}, '$.text'), ''), '://') > 0 OR json_extract(${json}, '$.kind') = 'edit'`;
export const ENTRY_THING_PRED = pred("json");
export const ENTRY_THING_TABLE = "CREATE TABLE IF NOT EXISTS entry_thing (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID";
// REPLACE can remove the destination row without firing its DELETE trigger.
const del = (row) => `DELETE FROM entry_thing WHERE station = ${row}.station AND thread = ${row}.thread AND n = ${row}.n`;
const put = `INSERT OR IGNORE INTO entry_thing (station, thread, n) SELECT new.station, new.thread, new.n WHERE ${pred("new.json")}`;
export const entryThingTriggers = [
  ["entry_thing_put", `CREATE TRIGGER entry_thing_put AFTER INSERT ON entry BEGIN ${del("new")}; ${put}; END`],
  ["entry_thing_set", `CREATE TRIGGER entry_thing_set AFTER UPDATE OF station, thread, n, json ON entry BEGIN ${del("old")}; ${del("new")}; ${put}; END`],
  ["entry_thing_drop", `CREATE TRIGGER entry_thing_drop AFTER DELETE ON entry BEGIN ${del("old")}; END`],
];
// The rows the triggers keep are those the predicate holds of: read as they are, never parsed again (a reader filters
// what it draws once merged: `store::entry_things_rows`).
export const ENTRY_THING_ROWS = `SELECT e.n, e.json FROM entry_thing AS t CROSS JOIN entry AS e ON e.station = t.station AND e.thread = t.thread AND e.n = t.n WHERE t.station = ? AND t.thread = ? AND t.n BETWEEN ? AND ? ORDER BY t.n`;

// ── the Markdown cache's layout (the old table kept live until the last batch and the switch have committed) ──

const columns = "(station TEXT NOT NULL, key TEXT NOT NULL, of TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, key))";
const used = "(used, station, key, size)";
const owner = "(station, of, key, size)";
const indexes = `CREATE INDEX IF NOT EXISTS md_kept_used ON md_kept ${used}; CREATE INDEX IF NOT EXISTS md_kept_of ON md_kept ${owner};`;
const mirror = `INSERT INTO md_kept_v2 VALUES (new.station, new.key, new.of, new.size, new.used, new.json)
  ON CONFLICT(station, key) DO UPDATE SET of = excluded.of, size = excluded.size, used = excluded.used, json = excluded.json;`;
const unmirror = "DELETE FROM md_kept_v2 WHERE station = old.station AND key = old.key";
const page = "SELECT station, key, size FROM md_kept WHERE ";
const copy = "INSERT OR IGNORE INTO md_kept_v2 SELECT station, key, of, size, used, json FROM md_kept WHERE ";
const after = "(station, key) > (?, ?)";
const through = "(station, key) <= (?, ?)";

export const MD_LAYOUT = {
  MD_TABLE: `CREATE TABLE IF NOT EXISTS md_kept ${columns}; ${indexes}`,
  MD_USED_COLUMNS: used,
  MD_OWNER_COLUMNS: owner,
  MD_REINDEX: `DROP INDEX IF EXISTS md_kept_used; DROP INDEX IF EXISTS md_kept_of; ${indexes}`,
  MD_ANY: "SELECT 1 FROM md_kept WHERE station >= '' LIMIT 1",
  MD_COUNTS: "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('log_bytes', 'log_bytes_done')",
  MD_START: `CREATE TABLE md_kept_v2 ${columns};
    CREATE TRIGGER md_copy_put AFTER INSERT ON md_kept BEGIN ${mirror} END;
    CREATE TRIGGER md_copy_set AFTER UPDATE ON md_kept BEGIN
      ${unmirror} AND (old.station <> new.station OR old.key <> new.key);
      ${mirror} END;
    CREATE TRIGGER md_copy_drop AFTER DELETE ON md_kept BEGIN ${unmirror}; END;
    INSERT INTO meta (key, value) VALUES ('md_kept_copy', '[]');`,
  MD_CURSOR: "SELECT json_array_length(value), json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM meta WHERE key = 'md_kept_copy'",
  MD_FIRST: page + "station >= '' ORDER BY station, key LIMIT ?",
  MD_NEXT: page + after + " ORDER BY station, key LIMIT ?",
  MD_COPY_FIRST: copy + through + " ORDER BY station, key",
  MD_COPY_NEXT: copy + after + " AND " + through + " ORDER BY station, key",
  MD_ADVANCE: "UPDATE meta SET value = json_array(?, ?) WHERE key = 'md_kept_copy'",
  MD_READY: "UPDATE meta SET value = '[null]' WHERE key = 'md_kept_copy'",
  MD_SWITCH: `DROP TABLE md_kept; ALTER TABLE md_kept_v2 RENAME TO md_kept; ${indexes} DELETE FROM meta WHERE key = 'md_kept_copy';`,
};
