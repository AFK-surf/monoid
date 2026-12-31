import { STATIONS_PER_WORKSPACE } from "../../../client/limits.ts";
import { nowSeconds } from "../auth";
import { MESH_RELAY_TABLES } from "../mesh-relay-registry";
import { RELAY_TABLES } from "../relay-registry";
import type { DirectoryDb } from "./db";
import { indexesLeft, type LateIndex } from "./indexes";

/**
 * Sets up Durable Object SQLite tables and forward-only column migrations, as the object starts: every call waits for it.
 * Answers the indexes left to make after it (indexes.ts), where a new one on a table that has rows goes too.
 */
export function initSchema(db: DirectoryDb, runMigrations: { freePlan(): void; stationMembers(): void; stationCapFloor(): void }): LateIndex[] {
  db.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER, deleting_at INTEGER, deleting_token TEXT, deleting_lease_at INTEGER, instance_id TEXT);
      CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS workspaces_by_creator ON workspaces (created_by);
      CREATE TABLE IF NOT EXISTS told (workspace TEXT PRIMARY KEY, rev INTEGER NOT NULL, view TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS members (workspace TEXT NOT NULL, sub TEXT NOT NULL, role TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace, sub));
      CREATE INDEX IF NOT EXISTS members_by_user ON members (sub);
      CREATE TABLE IF NOT EXISTS invitations (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, email TEXT, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS invitations_by_email ON invitations (email, expires_at);
      CREATE INDEX IF NOT EXISTS invitations_by_workspace ON invitations (workspace, expires_at);
      CREATE TABLE IF NOT EXISTS stations (id TEXT PRIMARY KEY, last_seen INTEGER, version TEXT);
      CREATE TABLE IF NOT EXISTS station_caps (station TEXT PRIMARY KEY, caps TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS station_members (workspace TEXT NOT NULL, station TEXT NOT NULL, name TEXT NOT NULL, emoji TEXT, icon TEXT, enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL, PRIMARY KEY (workspace, station));
      CREATE INDEX IF NOT EXISTS station_members_by_station ON station_members (station, enrolled_at);
      CREATE TABLE IF NOT EXISTS enrollments (token_hash TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS enrollments_by_expires ON enrollments (expires_at);
      CREATE TABLE IF NOT EXISTS revocations (workspace TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, kind, id));
      CREATE TABLE IF NOT EXISTS added (workspace TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (workspace, email));
      CREATE INDEX IF NOT EXISTS added_by_email ON added (email);
      CREATE TABLE IF NOT EXISTS added_mails (workspace TEXT NOT NULL, email TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (workspace, email));
      CREATE INDEX IF NOT EXISTS added_mails_by_at ON added_mails (at);
      CREATE TABLE IF NOT EXISTS added_mail_retries (workspace TEXT NOT NULL, email TEXT NOT NULL, PRIMARY KEY (workspace, email));
      CREATE TABLE IF NOT EXISTS pending (email TEXT PRIMARY KEY, beta INTEGER, may_create INTEGER, added_by TEXT NOT NULL, added_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invite_codes (code TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, used_by TEXT, used_at INTEGER, workspace TEXT);
      CREATE TABLE IF NOT EXISTS push (id TEXT PRIMARY KEY, sub TEXT NOT NULL, sid TEXT NOT NULL, kind TEXT NOT NULL, endpoint TEXT, p256dh TEXT, auth TEXT, token TEXT, created INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS push_by_endpoint ON push (sub, endpoint);
      CREATE UNIQUE INDEX IF NOT EXISTS push_by_token ON push (sub, token);
      CREATE INDEX IF NOT EXISTS push_by_token_kind ON push (token, kind);
      CREATE INDEX IF NOT EXISTS push_by_user ON push (sub, sid);
      CREATE TABLE IF NOT EXISTS push_id_seq (id INTEGER PRIMARY KEY CHECK (id = 1), last_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_push (sub TEXT NOT NULL, sid TEXT NOT NULL, workspace TEXT NOT NULL, expires INTEGER NOT NULL, token TEXT UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY (sub, sid));
      CREATE INDEX IF NOT EXISTS activity_push_workspace ON activity_push (workspace, expires);
      CREATE INDEX IF NOT EXISTS activity_push_expiry ON activity_push (expires);
      DROP TRIGGER IF EXISTS activity_push_left;
      CREATE TRIGGER activity_push_left AFTER DELETE ON members BEGIN
        DELETE FROM activity_push WHERE +workspace = OLD.workspace AND sub = OLD.sub;
      END;
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lock_entries (workspace TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (workspace, seq));
      CREATE TABLE IF NOT EXISTS devices (workspace TEXT NOT NULL, sub TEXT NOT NULL, device TEXT NOT NULL, base TEXT, kind TEXT, label TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY (workspace, sub, device));
      CREATE TABLE IF NOT EXISTS lock_turned_off (workspace TEXT NOT NULL, genesis TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (workspace, genesis, seq));
      CREATE TABLE IF NOT EXISTS lock_moved_returns (workspace TEXT NOT NULL, old_genesis TEXT NOT NULL, new_genesis TEXT NOT NULL, body TEXT NOT NULL, log TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, PRIMARY KEY (workspace, old_genesis, new_genesis));
      CREATE TABLE IF NOT EXISTS lock_requests (workspace TEXT NOT NULL, base TEXT NOT NULL, sub TEXT NOT NULL, request TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (workspace, base));
      CREATE INDEX IF NOT EXISTS lock_requests_by_created ON lock_requests (workspace, created_at DESC);
      DROP INDEX IF EXISTS users_by_email;
      CREATE INDEX IF NOT EXISTS pending_by_lower_email ON pending (lower(email));
      CREATE INDEX IF NOT EXISTS added_by_lower_email ON added (lower(email));
      CREATE INDEX IF NOT EXISTS invitations_by_lower_email ON invitations (lower(email));
      CREATE INDEX IF NOT EXISTS added_mail_retries_by_lower_email ON added_mail_retries (lower(email));
      CREATE TABLE IF NOT EXISTS federated_identities (issuer TEXT NOT NULL, external_sub TEXT NOT NULL, user_sub TEXT NOT NULL, email TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (issuer, external_sub));
      CREATE INDEX IF NOT EXISTS federated_identities_by_user ON federated_identities (user_sub);
      CREATE TABLE IF NOT EXISTS apple_identities (apple_sub TEXT PRIMARY KEY, user_sub TEXT NOT NULL, email TEXT NOT NULL, refresh_token TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS apple_identities_by_user ON apple_identities (user_sub);
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS outbox_retry ON outbox (next_at) WHERE tries > 0;
      CREATE TABLE IF NOT EXISTS live (kind TEXT NOT NULL, key TEXT NOT NULL, gen INTEGER NOT NULL, PRIMARY KEY (kind, key));
      CREATE TABLE IF NOT EXISTS hits (hour INTEGER NOT NULL, family TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (hour, family));
      CREATE TABLE IF NOT EXISTS provision_keys (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
      CREATE INDEX IF NOT EXISTS provision_keys_workspace ON provision_keys (workspace, created_at DESC);
    `);
  const columns = new Set(db.rows("PRAGMA table_info(users)").map((r) => r.name as string));
  for (const column of ["last_seen INTEGER", "admitted TEXT", "beta INTEGER", "blocked INTEGER", "own_picture TEXT", "email_lower TEXT", "classic TEXT", "classic_rev INTEGER", "deleting_at INTEGER", "deleting_token TEXT", "deleting_lease_at INTEGER", "instance_id TEXT"]) {
    if (!columns.has(column.split(" ")[0]!)) db.run(`ALTER TABLE users ADD COLUMN ${column}`);
  }
  db.run("DROP TABLE IF EXISTS lock_aside");
  const inviteCols = new Set(db.rows("PRAGMA table_info(invite_codes)").map((r) => r.name as string));
  if (!inviteCols.has("beta")) db.run("ALTER TABLE invite_codes ADD COLUMN beta INTEGER");
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "relays")) db.run("ALTER TABLE workspaces ADD COLUMN relays TEXT");
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "ways_off")) db.run("ALTER TABLE workspaces ADD COLUMN ways_off TEXT");
  for (const column of ["ways_at INTEGER", "ways_station TEXT"]) {
    if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === column.split(" ")[0])) db.run(`ALTER TABLE workspaces ADD COLUMN ${column}`);
  }
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "sign_in_joins")) db.run("ALTER TABLE workspaces ADD COLUMN sign_in_joins INTEGER");
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "lang")) db.run("ALTER TABLE push ADD COLUMN lang TEXT");
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "shows")) db.run("ALTER TABLE push ADD COLUMN shows TEXT");
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "sandbox")) db.run("ALTER TABLE push ADD COLUMN sandbox INTEGER");
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "app")) db.run("ALTER TABLE push ADD COLUMN app TEXT");
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "product")) db.run("ALTER TABLE push ADD COLUMN product TEXT");
  const marked = new Set(db.rows("PRAGMA table_info(workspaces)").map((r) => r.name as string));
  for (const column of ["emoji TEXT", "icon TEXT", "max_members INTEGER", "max_stations INTEGER", "ui_config TEXT"]) {
    if (!marked.has(column.split(" ")[0]!)) db.run(`ALTER TABLE workspaces ADD COLUMN ${column}`);
  }
  runMigrations.freePlan();
  runMigrations.stationMembers();
  db.run(`CREATE TRIGGER IF NOT EXISTS station_caps_delete AFTER DELETE ON stations BEGIN
    DELETE FROM station_caps WHERE station = OLD.id;
  END`);
  runMigrations.stationCapFloor();
  for (const table of ["station_members", "enrollments"]) {
    if (!db.rows(`PRAGMA table_info(${table})`).some((r) => r.name === "rig")) db.run(`ALTER TABLE ${table} ADD COLUMN rig INTEGER`);
  }
  for (const table of ["station_members", "enrollments"]) {
    if (!db.rows(`PRAGMA table_info(${table})`).some((r) => r.name === "alone")) db.run(`ALTER TABLE ${table} ADD COLUMN alone INTEGER`);
  }
  db.run("CREATE TABLE IF NOT EXISTS stations_taken_out (workspace TEXT NOT NULL, station TEXT NOT NULL, PRIMARY KEY (workspace, station))");
  db.run("CREATE INDEX IF NOT EXISTS station_members_whole_by_station ON station_members (station, enrolled_at) WHERE rig IS NULL");
  migrateProvisionKeysWorkspaceLevel(db);
  db.ctx.storage.sql.exec(RELAY_TABLES);
  if (!db.rows("PRAGMA table_info(relays)").some((r) => r.name === "quarantined_at")) db.run("ALTER TABLE relays ADD COLUMN quarantined_at INTEGER");
  if (!db.rows("PRAGMA table_info(relays)").some((r) => r.name === "move_to")) db.run("ALTER TABLE relays ADD COLUMN move_to TEXT");
  db.ctx.storage.sql.exec(MESH_RELAY_TABLES);
  db.ctx.storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS users_by_created ON users (created_at DESC, sub);
    CREATE INDEX IF NOT EXISTS users_by_seen ON users (last_seen DESC, created_at DESC, sub);
    CREATE INDEX IF NOT EXISTS users_unseen_by_created ON users (created_at DESC, sub) WHERE last_seen IS NULL OR last_seen <= 0;
    CREATE INDEX IF NOT EXISTS workspaces_by_created ON workspaces (created_at DESC, id);
    CREATE INDEX IF NOT EXISTS pending_by_added ON pending (added_at DESC);
    CREATE INDEX IF NOT EXISTS invite_codes_by_created ON invite_codes (created_at DESC, code);
    CREATE INDEX IF NOT EXISTS invite_codes_by_user ON invite_codes (used_by) WHERE used_by IS NOT NULL;
    CREATE INDEX IF NOT EXISTS users_by_email_lower ON users (email_lower);
    CREATE INDEX IF NOT EXISTS users_email_lower_null ON users (sub) WHERE email_lower IS NULL;
    CREATE TRIGGER IF NOT EXISTS users_email_lower_stale AFTER UPDATE OF email ON users
      WHEN NEW.email IS NOT OLD.email AND OLD.email_lower IS NOT NULL AND NEW.email_lower IS OLD.email_lower
      BEGIN UPDATE users SET email_lower = NULL WHERE sub = NEW.sub; END;
    CREATE INDEX IF NOT EXISTS stations_by_version ON stations (version, id) WHERE version IS NOT NULL;
    CREATE INDEX IF NOT EXISTS invitations_by_expires ON invitations (expires_at);
  `);
  const left = indexesLeft(db);
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "latest_seen")) db.run("ALTER TABLE workspaces ADD COLUMN latest_seen INTEGER");
  const machinesOf = (station: string) => `SELECT workspace FROM station_members WHERE station = ${station} AND (rig IS NULL OR rig = 1)`;
  const raise = `UPDATE workspaces SET latest_seen = NEW.last_seen WHERE latest_seen IS NOT NULL AND latest_seen < NEW.last_seen AND id IN (${machinesOf("NEW.id")});`;
  const unknown = `UPDATE workspaces SET latest_seen = NULL WHERE latest_seen = OLD.last_seen AND id IN (${machinesOf("OLD.id")});`;
  db.ctx.storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS workspaces_by_active ON workspaces (latest_seen DESC, created_at DESC, id) WHERE latest_seen > 0;
    CREATE INDEX IF NOT EXISTS workspaces_unseen_by_created ON workspaces (created_at DESC, id) WHERE latest_seen = 0;
    CREATE INDEX IF NOT EXISTS workspaces_latest_seen_null ON workspaces (id) WHERE latest_seen IS NULL;
    DROP TRIGGER IF EXISTS stations_seen_insert;
    DROP TRIGGER IF EXISTS stations_seen_later;
    DROP TRIGGER IF EXISTS stations_seen_earlier;
    DROP TRIGGER IF EXISTS stations_seen_delete;
    DROP TRIGGER IF EXISTS station_members_seen_insert;
    DROP TRIGGER IF EXISTS station_members_seen_update;
    DROP TRIGGER IF EXISTS station_members_seen_delete;
    CREATE TRIGGER stations_seen_insert AFTER INSERT ON stations WHEN NEW.last_seen > 0 BEGIN ${raise} END;
    CREATE TRIGGER stations_seen_later AFTER UPDATE OF last_seen ON stations
      WHEN NEW.last_seen > 0 AND (OLD.last_seen IS NULL OR NEW.last_seen >= OLD.last_seen) BEGIN ${raise} END;
    CREATE TRIGGER stations_seen_earlier AFTER UPDATE OF last_seen ON stations
      WHEN OLD.last_seen > 0 AND (NEW.last_seen IS NULL OR NEW.last_seen < OLD.last_seen) BEGIN ${unknown} END;
    CREATE TRIGGER stations_seen_delete AFTER DELETE ON stations WHEN OLD.last_seen > 0 BEGIN ${unknown} END;
    CREATE TRIGGER station_members_seen_insert AFTER INSERT ON station_members
      BEGIN UPDATE workspaces SET latest_seen = NULL WHERE id = NEW.workspace; END;
    CREATE TRIGGER station_members_seen_update AFTER UPDATE OF workspace, station, rig ON station_members
      BEGIN UPDATE workspaces SET latest_seen = NULL WHERE id IN (OLD.workspace, NEW.workspace); END;
    CREATE TRIGGER station_members_seen_delete AFTER DELETE ON station_members
      BEGIN UPDATE workspaces SET latest_seen = NULL WHERE id = OLD.workspace; END;
  `);
  emailLowers(db);
  workspaceLatestSeen(db);
  return left;
}

export function workspaceLatestSeen(db: DirectoryDb): void {
  db.run(`UPDATE workspaces INDEXED BY workspaces_latest_seen_null SET latest_seen = COALESCE((SELECT MAX(CASE WHEN s.last_seen > 0 THEN s.last_seen END)
    FROM station_members sm JOIN stations s ON s.id = sm.station WHERE sm.workspace = workspaces.id AND (sm.rig IS NULL OR sm.rig = 1)), 0)
    WHERE latest_seen IS NULL`);
}

export function emailLowers(db: DirectoryDb): void {
  db.lowerEmails();
}

export function migrateStationMembers(db: DirectoryDb): void {
  const columns = new Set(db.rows("PRAGMA table_info(stations)").map((r) => r.name as string));
  if (!columns.has("workspace")) return;
  const kept = (column: string) => (columns.has(column) ? column : "NULL");
  db.ctx.storage.transactionSync(() => {
    db.run(`INSERT OR IGNORE INTO station_members (workspace, station, name, emoji, icon, enrolled_at, enrolled_by)
      SELECT workspace, id, name, ${kept("emoji")}, ${kept("icon")}, enrolled_at, enrolled_by FROM stations ORDER BY enrolled_at, rowid`);
    db.run("CREATE TABLE stations_split (id TEXT PRIMARY KEY, last_seen INTEGER, version TEXT)");
    db.run("INSERT INTO stations_split (id, last_seen, version) SELECT id, last_seen, version FROM stations");
    db.run("DROP TABLE stations");
    db.run("ALTER TABLE stations_split RENAME TO stations");
  });
}

export function migrateFreePlan(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'free-plan'")) return;
  db.ctx.storage.transactionSync(() => {
    db.run(`UPDATE users SET admitted = 'granted' WHERE sub IN (SELECT created_by FROM workspaces)
      AND (admitted IS NULL OR admitted NOT IN ('code', 'granted')) AND NOT (admitted IS NULL AND sub IN (SELECT sub FROM members))`);
    db.run("INSERT INTO migrations (name, at) VALUES ('free-plan', ?)", nowSeconds());
  });
}

export function migrateStationCapFloor(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'station-cap-floor'")) return;
  db.ctx.storage.transactionSync(() => {
    db.run("UPDATE workspaces SET max_stations = ? WHERE max_members IS NOT NULL AND max_stations IS NOT NULL AND max_stations <> ?", STATIONS_PER_WORKSPACE, STATIONS_PER_WORKSPACE);
    db.run("INSERT INTO migrations (name, at) VALUES ('station-cap-floor', ?)", nowSeconds());
  });
}

export function migrateProvisionKeysWorkspaceLevel(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'provision_keys_workspace_level'")) return;
  const now = nowSeconds();
  db.run(
    `UPDATE provision_keys SET revoked_at = ?
     WHERE revoked_at IS NULL AND NOT EXISTS (
       SELECT 1 FROM members m JOIN users u ON u.sub = m.sub
       WHERE m.workspace = provision_keys.workspace AND m.sub = provision_keys.created_by
         AND m.role IN ('owner', 'admin') AND u.blocked IS NULL
     )`,
    now,
  );
  db.run("INSERT INTO migrations (name, at) VALUES ('provision_keys_workspace_level', ?)", now);
}
