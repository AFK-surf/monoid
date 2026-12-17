// A test's Store.open of a database file not there yet: copied from one this run already made, its clock's time put
// where a fresh open writes it, then opened as a station opens its own again (setup-env.mjs puts this in front of
// store.ts's `Store.open`). Made fresh, a database runs every migration of store.ts, each its own commit, and each
// ALTER or CREATE parses the whole schema again: some 230 ms of CPU an open, about a third of what the station's tests
// took (875 opens in one CI slice). Opened again, those migrations find what they would make already there: some 75 ms.
//
// The run's first such open makes two databases fresh, at two times no test uses, and compares them: the same schema,
// the same rows, and where they differ only a cell holding each one's time (what a fresh open writes of its clock:
// usage_counter, usage_cache's, session_work_from). Those cells are what is put right in each copy, so a copy holds
// what a fresh open at that time would. Anything else differing (a time computed from the clock, a row of its own) and
// every open of the run is a fresh one as before. An in-memory store and a file already there are opened as they were.
// STILLFAIL_TEST_FRESH_STORES=1 makes every one fresh.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";

type Clock = { currentTimeMillisUnsafe(): number };
type Open<S> = (path: string, archive?: string | null, clock?: Clock) => S;
// (a cell to put right in each copy, found by the value it has in the template: the time a fresh open wrote, or a
// random token it made, which each copy gets one of its own of as each fresh database does)
type Fix = { table: string; column: string; was: number | string; random: number | null };

// (two times no test's clock is at, apart by an odd amount: a value computed from the time differs by another)
const AT = [4_102_444_800_017, 4_102_444_800_017 + 1_000_003];

const fixed = (at: number): Clock => ({ currentTimeMillisUnsafe: () => at });
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const HEX = /^[0-9a-f]{16,}$/;

/// The cells holding a fresh open's time or a token of its own, or null where the two differ in anything else.
function clockCells(a: DatabaseSync, b: DatabaseSync): Fix[] | null {
  const schema = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name";
  if (JSON.stringify(a.prepare(schema).all()) !== JSON.stringify(b.prepare(schema).all())) return null;
  if (JSON.stringify(a.prepare("PRAGMA user_version").get()) !== JSON.stringify(b.prepare("PRAGMA user_version").get())) return null;
  const tables = a.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  const fixes: Fix[] = [];
  const seen = new Set<number | string>();
  for (const { name } of tables) {
    // (the same tables made the same way: read in the same order)
    const all = `SELECT * FROM ${quoted(name)}`;
    const ra = a.prepare(all).all() as Record<string, unknown>[];
    const rb = b.prepare(all).all() as Record<string, unknown>[];
    if (ra.length !== rb.length) return null;
    for (let i = 0; i < ra.length; i++) {
      const x = ra[i]!, y = rb[i]!;
      for (const column of Object.keys(x)) {
        const was = x[column], other = y[column];
        if (Object.is(was, other)) continue;
        let random: number | null;
        if (was === AT[0] && other === AT[1]) random = null;
        else if (typeof was === "string" && typeof other === "string" && was.length === other.length && was.length % 2 === 0 &&
          HEX.test(was) && HEX.test(other)) random = was.length / 2;
        else return null;
        // (each found by its value alone: one the template holds twice is no longer one cell)
        if (random !== null && seen.has(was)) return null;
        seen.add(was);
        fixes.push({ table: name, column, was, random });
      }
    }
  }
  // (and nowhere else: a value found by is in that cell alone)
  for (const f of fixes) {
    if ((a.prepare(`SELECT count(*) AS n FROM ${quoted(f.table)} WHERE ${quoted(f.column)} = ?`).get(f.was) as { n: number }).n !== 1) return null;
  }
  return fixes;
}

/// The run's template (made by its first copy), or null where a copy would not be what a fresh open makes.
function template<S extends { close(): void }>(open: Open<S>, dir: string): { db: string; fixes: Fix[] } | null {
  const meta = join(dir, "fixes.json");
  if (!existsSync(meta)) {
    mkdirSync(dirname(dir), { recursive: true });
    const own = mkdtempSync(`${dir}-make-`);
    try {
      const made = AT.map((at, i) => {
        const path = join(own, `at${i}.db`);
        open(path, join(own, `archive${i}`), fixed(at)).close();
        return path;
      });
      const [a, b] = made.map((path) => new DatabaseSync(path, { readOnly: true }));
      let fixes: Fix[] | null;
      try {
        fixes = clockCells(a!, b!);
      } finally {
        a!.close();
        b!.close();
      }
      renameSync(made[0]!, join(own, "store.db"));
      for (const f of ["at1.db", "archive0", "archive1"]) rmSync(join(own, f), { recursive: true, force: true });
      writeFileSync(join(own, "fixes.json"), JSON.stringify(fixes));
      // (another test file's process may have made it first: the same, and kept)
      try {
        renameSync(own, dir);
      } catch {}
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  }
  const fixes = JSON.parse(readFileSync(meta, "utf8")) as Fix[] | null;
  return fixes === null ? null : { db: join(dir, "store.db"), fixes };
}

/// `Store.open` put in front of `open`, which it keeps as its `fresh` (store-template.test.ts compares the two).
export function templated<S extends { close(): void }>(open: Open<S>): Open<S> & { fresh: Open<S> } {
  const base = process.env.STILLFAIL_TEST_TMP;
  if (!base || process.env.STILLFAIL_TEST_FRESH_STORES === "1") return Object.assign((...args: Parameters<Open<S>>) => open(...args), { fresh: open });
  const dir = join(base, "store-template");
  return Object.assign((path: string, archive: string | null = null, clock?: Clock) => {
    if (path === ":memory:" || existsSync(path) || existsSync(`${path}-wal`)) return open(path, archive, clock);
    const made = template(open, dir);
    if (made === null) return open(path, archive, clock);
    // (Store.open's own clock where it is given none: the wall's)
    const now = clock === undefined ? Date.now() : clock.currentTimeMillisUnsafe();
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(made.db, path);
    if (made.fixes.length > 0) {
      const db = new DatabaseSync(path);
      try {
        for (const f of made.fixes) {
          const set = f.random === null ? "?" : `lower(hex(randomblob(${f.random})))`;
          const args = f.random === null ? [now, f.was] : [f.was];
          if (db.prepare(`UPDATE ${quoted(f.table)} SET ${quoted(f.column)} = ${set} WHERE ${quoted(f.column)} = ?`).run(...args).changes !== 1) {
            throw new Error(`store-template.ts: ${f.table}.${f.column} not put right in ${path}`);
          }
        }
      } finally {
        db.close();
      }
    }
    return open(path, archive, clock);
  }, { fresh: open });
}
