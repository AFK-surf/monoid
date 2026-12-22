// A conservative index of the days and stations in Comma's stored statistics. It is rebuilt in bounded batches, and every writer,
// including an older station during handover, marks changed rows for reclassification.
import type { DatabaseSync } from "node:sqlite";

type Json = any;

// Dirty rows and rows whose day is not a string are always checked by the original JavaScript predicate. A missing day
// or a removed row cannot satisfy it. String days use the first ten UTF-16 code units: fromDay is always ten ASCII units.
const STRING = 1, OMIT = 2, OTHER = 3, LARGE_STRING = 4, LARGE_OMIT = 5;
const BATCH_BYTES = 256 * 1024;
const MIN_OMITTED = 256;
const LARGE_BYTES = BATCH_BYTES / MIN_OMITTED;
// The compared ISO date contains only +, -, and digits. Code units outside that span can be folded to one ASCII byte
// on either side without changing their order relative to a date; padding is below every character in an ISO date.
const dayKey = (day: string) => Array.from({ length: 10 }, (_, i) => {
  const unit = i < day.length ? day.charCodeAt(i) : 0;
  return String.fromCharCode(unit < 43 ? 33 : unit > 57 ? 126 : unit);
}).join("");

const safeStation = (s: string) => !s.includes("\0") && s.isWellFormed();

function classify(json: Json, large: boolean): { kind: number; day: string; station: string } {
  try {
    const row = JSON.parse(json);
    const day = row.day;
    if (day === undefined) return { kind: large ? LARGE_OMIT : OMIT, day: "", station: "" };
    const station = row.station ?? "";
    if (typeof day === "string" && typeof station === "string" && safeStation(station)) {
      return { kind: large ? LARGE_STRING : STRING, day: dayKey(day), station };
    }
  } catch { /* The original reader must still see and report malformed JSON. */ }
  return { kind: OTHER, day: "", station: "" };
}

const stationIndex = "CREATE INDEX IF NOT EXISTS comma_stats_age_station ON comma_stats_age (generation, kind, station, day, id)";
const has = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !== undefined;
const hasScope = (db: DatabaseSync) => has(db, "index", "comma_stats_age_station")
  && has(db, "table", "comma_stats_age_station_gen") && has(db, "trigger", "comma_stats_age_dirty_station");

// An older writer can repair the day without setting the station. NULL means unknown, "" means local.
// An older rebuild can also reuse rowids after VACUUM, so track the generation it could not have updated.
export function installStatsAge(db: DatabaseSync): void {
  const hasProgress = () => has(db, "table", "comma_stats_age_progress");
  if (hasProgress() && hasScope(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const upgrade = hasProgress();
    if (upgrade) {
      if (hasScope(db)) { db.exec("COMMIT"); return; }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('comma_stats_age') WHERE name = 'station'").get()) {
        db.exec("ALTER TABLE comma_stats_age ADD COLUMN station TEXT");
      }
    } else {
      db.exec(`
      CREATE TABLE comma_stats_age (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, kind INTEGER NOT NULL, day TEXT NOT NULL, station TEXT);
      CREATE INDEX comma_stats_age_day ON comma_stats_age (generation, kind, day, id);
      CREATE TABLE comma_stats_age_progress (id INTEGER PRIMARY KEY CHECK (id = 1), cursor INTEGER, last INTEGER,
        done INTEGER NOT NULL, generation INTEGER NOT NULL, schema_version INTEGER NOT NULL);
      INSERT INTO comma_stats_age_progress SELECT 1, NULL, MAX(rowid), MAX(rowid) IS NULL, 1, 0 FROM stats_index;

      -- An ignored conflicting insert still makes the existing row dirty; an implicit REPLACE can remove its old rowid
      -- without firing a DELETE trigger. Dirty orphan rows are removed by the batch reader.
      CREATE TRIGGER comma_stats_age_before_insert BEFORE INSERT ON stats_index BEGIN
        UPDATE comma_stats_age SET generation = (SELECT generation FROM comma_stats_age_progress WHERE id = 1), kind = 0, day = '' WHERE id IN
          (SELECT rowid FROM stats_index WHERE key = NEW.key OR rowid = NEW.rowid);
      END;
      CREATE TRIGGER comma_stats_age_insert AFTER INSERT ON stats_index BEGIN
        INSERT INTO comma_stats_age (id, generation, kind, day)
          VALUES (NEW.rowid, (SELECT generation FROM comma_stats_age_progress WHERE id = 1), 0, '')
          ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, kind = 0, day = '';
      END;
      CREATE TRIGGER comma_stats_age_before_update BEFORE UPDATE OF rowid, _rowid_, oid, key, json ON stats_index BEGIN
        -- An ignored update leaves its old row in place; a REPLACE can implicitly remove another row without a
        -- DELETE trigger. Mark both for repair instead of removing the old entry before the update succeeds.
        UPDATE comma_stats_age SET generation = (SELECT generation FROM comma_stats_age_progress WHERE id = 1), kind = 0, day = '' WHERE id = OLD.rowid OR id IN
          (SELECT rowid FROM stats_index WHERE key = NEW.key OR rowid = NEW.rowid);
      END;
      CREATE TRIGGER comma_stats_age_update AFTER UPDATE OF rowid, _rowid_, oid, key, json ON stats_index BEGIN
        DELETE FROM comma_stats_age WHERE id = OLD.rowid AND OLD.rowid <> NEW.rowid;
        INSERT INTO comma_stats_age (id, generation, kind, day)
          VALUES (NEW.rowid, (SELECT generation FROM comma_stats_age_progress WHERE id = 1), 0, '')
          ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, kind = 0, day = '';
      END;
      CREATE TRIGGER comma_stats_age_restore AFTER UPDATE OF removed ON stats_index
        WHEN OLD.removed <> 0 AND NEW.removed = 0 BEGIN
        INSERT INTO comma_stats_age (id, generation, kind, day)
          VALUES (NEW.rowid, (SELECT generation FROM comma_stats_age_progress WHERE id = 1), 0, '')
          ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, kind = 0, day = '';
      END;
      CREATE TRIGGER comma_stats_age_delete AFTER DELETE ON stats_index BEGIN
        DELETE FROM comma_stats_age WHERE id = OLD.rowid;
      END;
      `);
    }
    db.exec(`${stationIndex};
      CREATE TABLE IF NOT EXISTS comma_stats_age_station_gen (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL);
      INSERT OR IGNORE INTO comma_stats_age_station_gen VALUES (1, ${upgrade ? 0 : 1});
      CREATE TRIGGER IF NOT EXISTS comma_stats_age_dirty_station AFTER UPDATE OF kind ON comma_stats_age
      WHEN NEW.kind = 0 AND NEW.station IS NOT NULL BEGIN
        UPDATE comma_stats_age SET station = NULL WHERE id = NEW.id;
      END;`);
    // Leave the old schema cookie in place on upgrade. The next batch starts a new generation.
    if (!upgrade) {
      const schema = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
      db.prepare("UPDATE comma_stats_age_progress SET schema_version = ? WHERE id = 1").run(schema);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/// Classify at most limit old or dirty rows and about BATCH_BYTES of JSON in one transaction, including orphaned rows
/// left by REPLACE. A single larger row still has to be read whole; no batch collects several such bodies.
export function statsAgeStep(db: DatabaseSync, limit = 64): { visited: number; done: boolean } {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("statistics age batch must be positive");
  db.exec("BEGIN IMMEDIATE");
  try {
    const progress = db.prepare("SELECT cursor, last, done, generation, schema_version, (SELECT generation FROM comma_stats_age_station_gen WHERE id = 1) AS scoped FROM comma_stats_age_progress WHERE id = 1");
    progress.setReadBigInts(true);
    type Progress = { cursor: bigint | null; last: bigint | null; done: bigint; generation: bigint; scoped: bigint | null; schema_version: bigint };
    let state = progress.get() as Progress;
    const schema = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
    if (state.schema_version !== BigInt(schema) || state.scoped !== state.generation) {
      // VACUUM can renumber stats_index rowids without firing triggers. An unrelated schema change is harmless but
      // indistinguishable here, so invalidate the old generation and rescan under the writer lock in bounded steps.
      db.prepare(`UPDATE comma_stats_age_progress SET cursor = NULL, last = (SELECT MAX(rowid) FROM stats_index),
        done = NOT EXISTS (SELECT 1 FROM stats_index), generation = generation + 1, schema_version = ? WHERE id = 1`).run(schema);
      state = progress.get() as Progress;
      db.prepare("INSERT INTO comma_stats_age_station_gen VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET generation = excluded.generation").run(state.generation);
    }
    const put = db.prepare(`INSERT INTO comma_stats_age (id, generation, kind, day, station) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, kind = excluded.kind, day = excluded.day, station = excluded.station`);
    let visited = 0;
    let bytes = 0;
    const body = db.prepare("SELECT removed = 0 AS active, CASE WHEN removed = 0 THEN json ELSE NULL END AS json FROM stats_index WHERE rowid = ?");
    const add = (id: bigint) => {
      const row = body.get(id) as { active: number; json: Json };
      if (row.active === 0) { put.run(id, state.generation, OMIT, "", ""); return; }
      const size = row.json instanceof Uint8Array ? row.json.byteLength : Buffer.byteLength(String(row.json));
      bytes += size;
      const found = classify(row.json, size >= LARGE_BYTES);
      put.run(id, state.generation, found.kind, found.day, found.station);
    };
    if (state.done === 0n) {
      const query = db.prepare(state.cursor === null
        ? "SELECT rowid AS id FROM stats_index WHERE rowid <= ? ORDER BY rowid LIMIT ?"
        : "SELECT rowid AS id FROM stats_index WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?");
      query.setReadBigInts(true);
      const rows = (state.cursor === null ? query.all(state.last, limit) : query.all(state.cursor, state.last, limit)) as { id: bigint }[];
      for (const row of rows) {
        if (visited > 0 && bytes >= BATCH_BYTES) break;
        add(row.id);
        visited++;
      }
      db.prepare("UPDATE comma_stats_age_progress SET cursor = ?, done = ? WHERE id = 1")
        .run(rows[visited - 1]?.id ?? state.cursor, visited === rows.length && rows.length < limit ? 1 : 0);
    } else {
      const remove = db.prepare("DELETE FROM comma_stats_age WHERE id = ?");
      // Give stale generations part of every batch. A busy old writer can otherwise keep supplying dirty rows and
      // prevent the previous generation from ever being discarded after a VACUUM.
      const stale = db.prepare(`SELECT id FROM comma_stats_age INDEXED BY comma_stats_age_day
        WHERE generation < ? ORDER BY generation, kind, day, id LIMIT ?`);
      stale.setReadBigInts(true);
      for (const row of stale.all(state.generation, Math.max(1, Math.floor(limit / 2))) as { id: bigint }[]) {
        remove.run(row.id);
        visited++;
      }
      const dirty = db.prepare(`SELECT a.id, s.rowid AS present FROM comma_stats_age a INDEXED BY comma_stats_age_day
        LEFT JOIN stats_index s ON s.rowid = a.id WHERE a.generation = ? AND a.kind = 0 ORDER BY a.day, a.id LIMIT ?`);
      dirty.setReadBigInts(true);
      const rows = dirty.all(state.generation, limit - visited) as { id: bigint; present: bigint | null }[];
      const remaining = limit - visited - rows.length;
      if (remaining > 0) {
        const unknown = db.prepare(`SELECT a.id, s.rowid AS present FROM comma_stats_age a INDEXED BY comma_stats_age_station
          LEFT JOIN stats_index s ON s.rowid = a.id WHERE a.generation = ? AND a.kind IN (1, 4) AND a.station IS NULL
          ORDER BY a.kind, a.station, a.day, a.id LIMIT ?`);
        unknown.setReadBigInts(true);
        rows.push(...unknown.all(state.generation, remaining) as typeof rows);
      }
      for (const row of rows) {
        if (visited > 0 && bytes >= BATCH_BYTES) break;
        if (row.present === null) remove.run(row.id);
        else add(row.id);
        visited++;
      }
    }
    const done = statsAgeReady(db, 0);
    db.exec("COMMIT");
    return { visited, done };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}

/// Can a reader use the index, with at most maxDirty rows that still need the original predicate? Null allows all dirty rows.
export function statsAgeReady(db: DatabaseSync, maxDirty: number | null = 64): boolean {
  if (!hasScope(db)) return false;
  const progress = db.prepare("SELECT done, generation, schema_version FROM comma_stats_age_progress WHERE id = 1 AND generation = (SELECT generation FROM comma_stats_age_station_gen WHERE id = 1)").get() as
    { done: number; generation: number; schema_version: number };
  const schema = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
  if (!progress || progress.done !== 1 || progress.schema_version !== schema) return false;
  if (db.prepare("SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation < ? LIMIT 1").get(progress.generation) !== undefined) return false;
  if (maxDirty === null) return true;
  return db.prepare("SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ? AND kind = 0 " +
    "UNION ALL SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_station WHERE generation = ? AND kind IN (1, 4) AND station IS NULL LIMIT 1 OFFSET ?")
    .get(progress.generation, progress.generation, maxDirty) === undefined;
}

// Select and order rowids before fetching the JSON bodies. Sorting whole bodies can dominate a build when nearly all
// statistics are recent. The day index still finds the candidates, and rowid order keeps tombstone revisions stable.
const AGE_GENERATION = "(SELECT generation FROM comma_stats_age_progress WHERE id = 1)";
export const STATS_AGE_CANDIDATES = `SELECT s.rowid AS id, CAST(s.key AS BLOB) AS key, s.json AS json
  FROM stats_index s WHERE s.rowid IN (
  SELECT a.id FROM comma_stats_age a INDEXED BY comma_stats_age_day
    WHERE a.generation = ${AGE_GENERATION} AND a.kind IN (0, 3)
  UNION ALL
  SELECT a.id FROM comma_stats_age a INDEXED BY comma_stats_age_day
    WHERE a.generation = ${AGE_GENERATION} AND a.kind IN (1, 4) AND a.day >= ?
) AND s.removed = 0 ORDER BY s.rowid`;

export const STATS_AGE_CANDIDATES_SCOPED = `SELECT s.rowid AS id, CAST(s.key AS BLOB) AS key, s.json AS json
  FROM stats_index s WHERE s.rowid IN (
  SELECT a.id FROM comma_stats_age a INDEXED BY comma_stats_age_day
    WHERE a.generation = ${AGE_GENERATION} AND a.kind IN (0, 3)
  UNION ALL
  SELECT a.id FROM comma_stats_age a INDEXED BY comma_stats_age_station
    WHERE a.generation = ${AGE_GENERATION} AND a.kind IN (1, 4) AND a.station IS NULL
  UNION ALL
  SELECT a.id FROM comma_stats_age a INDEXED BY comma_stats_age_station
    WHERE a.generation = ${AGE_GENERATION} AND a.kind IN (1, 4)
      AND a.station IN (SELECT value FROM json_each(?2)) AND a.day >= ?1
) AND s.removed = 0 ORDER BY s.rowid`;

// Seek outside the scope's UTF-8 bounds. Gaps inside it can only make us underestimate the savings.
// The day branch runs first, so fewer than 256 old rows can remain in the station ranges.
function scopeProbe(large: boolean, empty: boolean): string {
  const recent = `SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_station WHERE generation = ${AGE_GENERATION} AND kind = ${large ? 4 : 1}`;
  const ranges = empty ? `${recent} AND station IS NOT NULL AND day >= ?1`
    : `${recent} AND station < ?2 AND day >= ?1 UNION ALL ${recent} AND station > ?3 AND day >= ?1`;
  return `SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = ${large ? 5 : 2}
    UNION ALL SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = ${large ? 4 : 1} AND day < ?1
    UNION ALL ${ranges} LIMIT 1${large ? "" : empty ? " OFFSET ?2" : " OFFSET ?4"}`;
}

// The caller checks readiness in the same transaction: a VACUUM or schema change makes the old rowids unusable.
export function statsAgeCandidates(db: DatabaseSync, fromDay: string, stations?: Iterable<string>): { key: Uint8Array; json: string }[] {
  const day = dayKey(fromDay);
  const scope = stations === undefined ? undefined : [...new Set(stations)];
  if (scope && scope.every(safeStation)) {
    scope.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const empty = scope.length === 0;
    const args: Record<string, string | number> = { "?1": day };
    if (!empty) { args["?2"] = scope[0]; args["?3"] = scope[scope.length - 1]; }
    const large = db.prepare(scopeProbe(true, empty)).get(args);
    args[empty ? "?2" : "?4"] = MIN_OMITTED - 1;
    if (large ?? db.prepare(scopeProbe(false, empty)).get(args)) {
      const query = db.prepare(STATS_AGE_CANDIDATES_SCOPED);
      query.setReadBigInts(true);
      return query.all({ "?1": day, "?2": JSON.stringify(scope) }) as { key: Uint8Array; json: string }[];
    }
  } else {
    // With very little old history, the joins and sort can cost more than reading it. One large omitted body or 256
    // small ones make the index worthwhile. Both probes seek only into the day index and have a fixed result bound.
    const large = db.prepare(`SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = 5
      UNION ALL SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = 4 AND day < ? LIMIT 1`).get(day);
    const omitted = large ?? db.prepare(`SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = 2
      UNION ALL SELECT 1 FROM comma_stats_age INDEXED BY comma_stats_age_day WHERE generation = ${AGE_GENERATION} AND kind = 1 AND day < ? LIMIT 1 OFFSET ?`).get(day, MIN_OMITTED - 1);
    if (omitted !== undefined) {
      const query = db.prepare(STATS_AGE_CANDIDATES);
      query.setReadBigInts(true);
      return query.all(day) as { key: Uint8Array; json: string }[];
    }
  }
  return db.prepare("SELECT CAST(key AS BLOB) AS key, json FROM stats_index WHERE removed = 0").all() as { key: Uint8Array; json: string }[];
}
