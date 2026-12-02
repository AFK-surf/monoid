import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLOUD_CHANNEL_SRC = readFileSync(
  join(ROOT, "pion/station-main/packages/station_connects/src/cloud_channel.pion"),
  "utf8",
);
const CONTROL_PLANE_SRC = readFileSync(
  join(ROOT, "pion/station-main/packages/station_main/src/whole_daemon_control_plane.pion"),
  "utf8",
);

function extractStringsBetween(src: string, startMarker: string, endMarker: string): string[] {
  const s = src.indexOf(startMarker);
  const e = src.indexOf(endMarker, s);
  assert.ok(s >= 0 && e > s, `markers not found: ${startMarker} .. ${endMarker}`);
  return [...src.slice(s, e).matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
}

function openMockStationDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sessions (
      key TEXT PRIMARY KEY,
      runtime TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      ws TEXT,
      archived_at INTEGER
    );
    CREATE TABLE threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      home TEXT NOT NULL
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread INTEGER NOT NULL,
      n INTEGER NOT NULL,
      ts TEXT,
      kind TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      text TEXT,
      at INTEGER NOT NULL
    );
    CREATE TABLE deliveries (
      thread INTEGER NOT NULL,
      n INTEGER NOT NULL,
      session TEXT NOT NULL,
      delivered_at INTEGER
    );
  `);
  return db;
}

function installCloudChannelSchema(db: DatabaseSync): void {
  const schemaSql = extractStringsBetween(
    CLOUD_CHANNEL_SRC,
    "pub let CLOUD_CHANNEL_SCHEMA_SQL",
    "pub let CLOUD_CHANNEL_OUTBOX_MIGRATE_SQLS",
  ).join("");
  const migrateSqls = extractStringsBetween(
    CLOUD_CHANNEL_SRC,
    "pub let CLOUD_CHANNEL_OUTBOX_MIGRATE_SQLS",
    "pub fn cloud_channel_session_key",
  );
  db.exec(schemaSql);
  for (const sql of migrateSqls) {
    try {
      db.exec(sql);
    } catch (err) {
      if (!String(err).includes("duplicate column")) throw err;
    }
  }
}

test("pion CMFT SQLite: mcp_only trigger skips outbox while channel_outbound and legacy channel:* enqueue with exact thread_key", () => {
  const db = openMockStationDb();
  installCloudChannelSchema(db);

  // 1. mcp_only station session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (1, 'channel:cmft:router:p1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 100, 'sys', '{}', '{}', 'station', '', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (1, 1, '1001', 'message', 'agent', 'internal thought', 1001);
  `);

  // 2. mcp_only connect-namespaced session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (2, 'channel:c:conn-1:cmft:router:p1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:c:conn-1:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 100, 'sys', '{}', '{}', 'connect', 'conn-1', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (2, 1, '1002', 'message', 'agent', 'connect internal thought', 1002);
  `);

  // 3. legacy v1 channel_outbound session -> 1 row with canonical thread_key
  db.exec(`
    INSERT INTO threads(id, home) VALUES (3, 'channel:legacy:v1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:legacy:v1', 'legacy:v1', 'channel_outbound', 1, '', '{}', '{}', 'station', '', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (3, 1, '1003', 'message', 'agent', 'legacy reply', 1003);
  `);

  // 4. legacy channel:* with no cloud_channel_sessions row -> 1 row
  db.exec(`
    INSERT INTO threads(id, home) VALUES (4, 'channel:legacy:norow');
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (4, 1, '1004', 'message', 'agent', 'norow reply', 1004);
  `);

  // 5. personal non-channel session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (5, 'chat:personal-1');
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (5, 1, '1005', 'message', 'agent', 'personal reply', 1005);
  `);

  const rows = db
    .prepare("SELECT id, thread_key, chat_key, text FROM cloud_channel_outbox ORDER BY at ASC")
    .all() as Array<{ id: string; thread_key: string; chat_key: string; text: string }>;
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => [r.thread_key, r.chat_key, r.text]),
    [
      ["legacy:v1", "channel:legacy:v1", "legacy reply"],
      ["legacy:norow", "channel:legacy:norow", "norow reply"],
    ],
  );
});

test("pion CMFT SQLite: mid-turn steer provenance union preserves earlier turn message IDs and excludes prior turns", () => {
  const db = openMockStationDb();
  installCloudChannelSchema(db);
  const ck = "channel:c:conn-1:cmft:router:p1";
  db.exec(`
    INSERT INTO threads(id, home) VALUES (1, '${ck}');
    INSERT INTO cloud_channel_inbound(id, chat_key, thread_key, metadata_json, at) VALUES
      ('m-prev', '${ck}', 'cmft:router:p1', '{"source_message_id":"src-prev","project_id":"p1"}', 900),
      ('m-1',    '${ck}', 'cmft:router:p1', '{"source_message_id":"src-1","project_id":"p1"}', 1000),
      ('m-2',    '${ck}', 'cmft:router:p1', '{"source_message_id":"src-2","project_id":"p1"}', 1050),
      ('m-pend', '${ck}', 'cmft:router:p1', '{"source_message_id":"src-undelivered","project_id":"p1"}', 1090);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at) VALUES
      (1, 1, 'm-prev', 'message', 'person', 'old', 900),
      (1, 2, 'm-1',    'message', 'person', 'turn start', 1000),
      (1, 3, 'm-2',    'message', 'person', 'mid-turn steer', 1050),
      (1, 4, 'm-pend', 'message', 'person', 'not yet delivered', 1090);
    INSERT INTO deliveries(thread, n, session, delivered_at) VALUES
      (1, 1, '${ck}', 910),
      (1, 2, '${ck}', 1010),
      (1, 3, '${ck}', 1060),
      (1, 4, '${ck}', NULL);
  `);

  // Turn started when m-1 was delivered (batch_since_ms = 1010), then m-2 steered in at 1060.
  const unionRows = db
    .prepare(
      "SELECT c.metadata_json FROM entries e " +
        "JOIN deliveries d ON d.thread = e.thread AND d.n = e.n " +
        "JOIN cloud_channel_inbound c ON c.id = e.ts " +
        "WHERE d.session = ? AND d.delivered_at IS NOT NULL AND d.delivered_at >= ? " +
        "ORDER BY e.n ASC",
    )
    .all(ck, 1010) as Array<{ metadata_json: string }>;
  const ids = unionRows.map((r) => (JSON.parse(r.metadata_json) as { source_message_id: string }).source_message_id);
  assert.deepEqual(ids, ["src-1", "src-2"]);
});

test("pion CMFT SQLite: startup hydrate skips stations without table and skips transport='connect' & archived sessions", () => {
  // Fresh unrelated station DB has no cloud_channel_sessions table -> sqlite_master probe returns undefined.
  const fresh = openMockStationDb();
  const hasTable = fresh
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'cloud_channel_sessions' LIMIT 1")
    .get();
  assert.equal(hasTable, undefined);

  // Station with mixed sessions: only active non-connect sessions hydrate on startup.
  const db = openMockStationDb();
  installCloudChannelSchema(db);
  db.exec(`
    INSERT INTO sessions(key, runtime, ws, archived_at) VALUES
      ('channel:cmft:router:p1', 'claude', 'ws-1', NULL),
      ('channel:cmft:worker:archived', 'claude', 'ws-1', 1500),
      ('channel:c:conn-1:cmft:router:p2', 'claude', 'ws-1', NULL);
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at) VALUES
      ('channel:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp"}}', '{}', 'station', '', 1000),
      ('channel:cmft:worker:archived', 'cmft:worker:archived', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp"}}', '{}', 'station', '', 1000),
      ('channel:c:conn-1:cmft:router:p2', 'cmft:router:p2', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp","auth":"bearer"}}', '{}', 'connect', 'conn-1', 1000);
  `);
  const hydrated = db
    .prepare(
      "SELECT c.chat_key, c.transport FROM cloud_channel_sessions c " +
        "JOIN sessions s ON s.key = c.chat_key " +
        "WHERE c.transport != 'connect' AND s.archived_at IS NULL AND length(c.session_mcp_json) > 2",
    )
    .all() as Array<{ chat_key: string; transport: string }>;
  assert.deepEqual(
    hydrated.map((r) => [r.chat_key, r.transport]),
    [["channel:cmft:router:p1", "station"]],
  );
});

test("pion CMFT SQLite: production source enforces dedupe-before-upsert and sqlite_master guard", () => {
  const dedupeIdx = CONTROL_PLANE_SRC.indexOf(
    'SELECT chat_key FROM cloud_channel_inbound WHERE id = ?1 LIMIT 1',
    CONTROL_PLANE_SRC.indexOf("st_db.db.tx("),
  );
  const upsertIdx = CONTROL_PLANE_SRC.indexOf(
    "cp_upsert_channel_session_in_tx(t, chat_key, msg, transport, connect_id, wall_ms)",
    CONTROL_PLANE_SRC.indexOf("st_db.db.tx("),
  );
  assert.ok(dedupeIdx > 0 && upsertIdx > dedupeIdx, "in-tx dedupe check must precede cp_upsert_channel_session_in_tx");
  assert.ok(
    CONTROL_PLANE_SRC.includes("WHERE type = 'table' AND name = 'cloud_channel_sessions'"),
    "hydrate must probe sqlite_master before ensuring tables",
  );
});
