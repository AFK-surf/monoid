import { STATIONS_PER_WORKSPACE } from "../../../client/limits.ts";
import { nowSeconds } from "../auth";
import { MESH_RELAY_TABLES } from "../mesh-relay-registry";
import { RELAY_TABLES } from "../relay-registry";
import type { DirectoryDb } from "./db";

/** Sets up Durable Object SQLite tables and forward-only column migrations. */
export function initSchema(db: DirectoryDb, runMigrations: { freePlan(): void; stationMembers(): void; stationCapFloor(): void }, initEnterprise?: (db: DirectoryDb) => void): void {
  db.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER);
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
      CREATE INDEX IF NOT EXISTS push_by_user ON push (sub, sid);
      CREATE TABLE IF NOT EXISTS activity_push (sub TEXT NOT NULL, sid TEXT NOT NULL, workspace TEXT NOT NULL, expires INTEGER NOT NULL, token TEXT UNIQUE, snapshot TEXT NOT NULL, PRIMARY KEY (sub, sid));
      CREATE INDEX IF NOT EXISTS activity_push_workspace ON activity_push (workspace, expires);
      CREATE INDEX IF NOT EXISTS activity_push_expiry ON activity_push (expires);
      CREATE TRIGGER IF NOT EXISTS activity_push_left AFTER DELETE ON members BEGIN
        DELETE FROM activity_push WHERE workspace = OLD.workspace AND sub = OLD.sub;
      END;
      CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, key TEXT NOT NULL, channel TEXT NOT NULL, sender TEXT NOT NULL, station TEXT, workspace TEXT, account TEXT, title TEXT NOT NULL, body TEXT NOT NULL, area TEXT NOT NULL, reporter TEXT NOT NULL DEFAULT '', context TEXT, logs TEXT, status TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS feedback_by_key ON feedback (sender, key);
      CREATE INDEX IF NOT EXISTS feedback_by_sender ON feedback (sender, created_at);
      CREATE INDEX IF NOT EXISTS feedback_by_station ON feedback (station, number);
      CREATE TABLE IF NOT EXISTS feedback_replies (id TEXT PRIMARY KEY, feedback TEXT NOT NULL, author TEXT NOT NULL, by TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER);
      CREATE INDEX IF NOT EXISTS feedback_replies_by_feedback ON feedback_replies (feedback, created_at);
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS lock_entries (workspace TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (workspace, seq));
      CREATE TABLE IF NOT EXISTS devices (workspace TEXT NOT NULL, sub TEXT NOT NULL, device TEXT NOT NULL, base TEXT, kind TEXT, label TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, PRIMARY KEY (workspace, sub, device));
      CREATE TABLE IF NOT EXISTS lock_turned_off (workspace TEXT NOT NULL, genesis TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (workspace, genesis, seq));
      -- (a moved chain a linear one followed: its genesis, the new one's, the owner's succeed body, which names no person,
      -- and the owner's own log committing to it, which a device that reaches no station has of no one else)
      CREATE TABLE IF NOT EXISTS lock_moved_returns (workspace TEXT NOT NULL, old_genesis TEXT NOT NULL, new_genesis TEXT NOT NULL, body TEXT NOT NULL, log TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, PRIMARY KEY (workspace, old_genesis, new_genesis));
      CREATE TABLE IF NOT EXISTS lock_requests (workspace TEXT NOT NULL, base TEXT NOT NULL, sub TEXT NOT NULL, request TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (workspace, base));
      CREATE INDEX IF NOT EXISTS lock_requests_by_created ON lock_requests (workspace, created_at DESC);
      -- (accounts are found by email along email_lower: DirectoryDb lowerEmails; and admin_keys.key_hash is UNIQUE, its own index)
      DROP INDEX IF EXISTS users_by_email;
      DROP INDEX IF EXISTS admin_keys_hash;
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
      CREATE TABLE IF NOT EXISTS operators (sub TEXT PRIMARY KEY, email TEXT NOT NULL, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS admin_audit (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS idx_admin_audit_at ON admin_audit (created_at DESC);
      CREATE TABLE IF NOT EXISTS admin_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT, created_by TEXT NOT NULL, created_by_email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS provision_keys (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
      CREATE INDEX IF NOT EXISTS provision_keys_workspace ON provision_keys (workspace, created_at DESC);
    `);
  // users had neither column before invite codes, nor beta (1: let into the test channel) before it, nor blocked (1:
  // the admin blocked the account; the account's own object is what keeps it out) before the console could block,
  // nor own_picture (the picture the account put up for itself: setOwnPicture) before it could; the table in
  // production gains them here.
  const columns = new Set(db.rows("PRAGMA table_info(users)").map((r) => r.name as string));
  // (and its email lowered as JavaScript lowers it, which SQLite's lower() does not past ASCII: emailLowers)
  for (const column of ["last_seen INTEGER", "admitted TEXT", "beta INTEGER", "blocked INTEGER", "own_picture TEXT", "referral_code TEXT", "first_station_at INTEGER", "referral_revoked INTEGER", "email_lower TEXT", "classic TEXT", "classic_rev INTEGER"]) {
    if (!columns.has(column.split(" ")[0]!)) db.run(`ALTER TABLE users ADD COLUMN ${column}`);
  }
  // Nor its referral code (made as it is first asked for), when it first enrolled a whole station, whether the admin
  // stopped its referrals counting, who claimed whose, nor every station identity ever enrolled, before referrals
  // (directory/referrals.ts): a station identity counts for one claim at most, and only as it is first enrolled.
  db.ctx.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS enrolled_stations (station TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code ON users (referral_code) WHERE referral_code IS NOT NULL;
    CREATE TABLE IF NOT EXISTS referrals (invitee_sub TEXT PRIMARY KEY, inviter_sub TEXT NOT NULL, code TEXT NOT NULL, claimed_at INTEGER NOT NULL, activated_at INTEGER, activated_station TEXT);
    CREATE INDEX IF NOT EXISTS referrals_by_inviter ON referrals (inviter_sub, activated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS referrals_by_station ON referrals (activated_station) WHERE activated_station IS NOT NULL;
  `);
  db.run("DROP TABLE IF EXISTS lock_aside");
  // Nor had feedback where it was fixed (the changelog's version and parts, changelog.ts) and when its station was
  // told, before the changelog.
  const reported = new Set(db.rows("PRAGMA table_info(feedback)").map((r) => r.name as string));
  for (const column of ["fixed_in INTEGER", "fixed_parts TEXT", "told_at INTEGER"]) {
    if (!reported.has(column.split(" ")[0]!)) db.run(`ALTER TABLE feedback ADD COLUMN ${column}`);
  }
  // Nor had invite codes the test channel to give with them (1), before they could.
  if (!db.rows("PRAGMA table_info(invite_codes)").some((r) => r.name === "beta")) db.run("ALTER TABLE invite_codes ADD COLUMN beta INTEGER");
  // Nor had admin API keys explicit scopes (JSON array; legacy NULL decodes to ["*"]).
  if (!db.rows("PRAGMA table_info(admin_keys)").some((r) => r.name === "scopes")) db.run("ALTER TABLE admin_keys ADD COLUMN scopes TEXT");
  // Nor had workspaces relays of their own (a JSON array of URLs, null for none), before they could have.
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "relays")) db.run("ALTER TABLE workspaces ADD COLUMN relays TEXT");
  // Nor ways turned off (a JSON array of relay URLs and kinds of way, null for none: setWay), before they could be.
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "ways_off")) db.run("ALTER TABLE workspaces ADD COLUMN ways_off TEXT");
  // Nor which record of its stations' those two are (`ways_at` its time in ms, `ways_station` the station that made
  // it, "" a change made here: #waysPut), before the stations said theirs.
  for (const column of ["ways_at INTEGER", "ways_station TEXT"]) {
    if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === column.split(" ")[0])) db.run(`ALTER TABLE workspaces ADD COLUMN ${column}`);
  }
  // Nor whether whoever signs in through the cloud's OpenID provider joins it (1: joinBySignIn), before a machine's
  // cloud let its organization's people in so (selfhost/setup.ts).
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "sign_in_joins")) db.run("ALTER TABLE workspaces ADD COLUMN sign_in_joins INTEGER");
  // Nor did push keep a device's language, before there were languages.
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "lang")) db.run("ALTER TABLE push ADD COLUMN lang TEXT");
  // Nor what a device shows of notices (JSON: noticeText.ts Shows; null all, in full), before a device said.
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "shows")) db.run("ALTER TABLE push ADD COLUMN shows TEXT");
  // Nor whether an APNs token is a development build's (1) or not, before there was APNs.
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "sandbox")) db.run("ALTER TABLE push ADD COLUMN sandbox INTEGER");
  // The credential that last took an app's token (its Firebase project, its APNs topic: push.ts), tried first.
  if (!db.rows("PRAGMA table_info(push)").some((r) => r.name === "app")) db.run("ALTER TABLE push ADD COLUMN app TEXT");
  // Nor had workspaces a mark of their own (an emoji, an icon, as a station's), before they could; their first letter till then.
  const marked = new Set(db.rows("PRAGMA table_info(workspaces)").map((r) => r.name as string));
  for (const column of ["emoji TEXT", "icon TEXT"]) {
    if (!marked.has(column.split(" ")[0]!)) db.run(`ALTER TABLE workspaces ADD COLUMN ${column}`);
  }
  // Nor had workspaces limits of their own (people, stations; both or neither), before the admin could make one for
  // a company. max_stations is its full station cap (its rigs keep the shared one). ui_config: what the operator turned
  // off of its members' app (JSON of `WorkspaceUiConfig`), NULL for none. operator_provision: 1 when the admin made it
  // letting platform operators make its provisioning keys without being its owners (stations.ts), NULL when not or
  // once its owners turned that off.
  for (const column of ["max_members INTEGER", "max_stations INTEGER", "hub_enabled INTEGER", "ui_config TEXT", "operator_provision INTEGER", "transport_mode TEXT"]) {
    if (!marked.has(column.split(" ")[0]!)) db.run(`ALTER TABLE workspaces ADD COLUMN ${column}`);
  }
  db.ctx.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS hub_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      url TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'allowlist',
      signing_seed TEXT NOT NULL,
      key_id TEXT NOT NULL,
      prev_public_key TEXT,
      prev_key_id TEXT,
      prev_expires_at INTEGER,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL DEFAULT ''
    );
  `);
  db.run(`CREATE TABLE IF NOT EXISTS workspace_l4es (
    workspace TEXT PRIMARY KEY, l4es_url TEXT NOT NULL, l4es_org_id INTEGER NOT NULL, l4es_org_name TEXT NOT NULL,
    token_prefix TEXT NOT NULL, token TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
  )`);
  // (a binding from before OAuth kept an L4ES wake token, which L4ES takes as a token of scope `wake`)
  if (db.rows("PRAGMA table_info(workspace_l4es)").some((r) => r.name === "wake_token")) db.run("ALTER TABLE workspace_l4es RENAME COLUMN wake_token TO token");
  // directory/l4es.ts: authorizations begun at L4ES, and the stations still.fail runs there.
  db.run("CREATE TABLE IF NOT EXISTS l4es_grants (state TEXT PRIMARY KEY, workspace TEXT NOT NULL, sub TEXT NOT NULL, url TEXT NOT NULL, verifier TEXT NOT NULL, expires_at INTEGER NOT NULL)");
  db.run(`CREATE TABLE IF NOT EXISTS managed_stations (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, provider TEXT NOT NULL, name TEXT NOT NULL,
    size TEXT NOT NULL, enrollment TEXT UNIQUE, station TEXT, external_id TEXT, failed INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  db.run("CREATE INDEX IF NOT EXISTS managed_stations_by_workspace ON managed_stations (workspace, station)");
  // (NULL: Linux, as every station made before macOS ones)
  if (!db.rows("PRAGMA table_info(managed_stations)").some((r) => r.name === "system")) db.run("ALTER TABLE managed_stations ADD COLUMN system TEXT");
  // A granted L4ES token no binding holds any more (disconnected, replaced by connecting again, its workspace deleted
  // by anyone: every way a binding goes, as these triggers see it) waits here until L4ES took it back (RFC 7009,
  // l4es.ts revokeRetired): L4ES never revokes a client's earlier tokens itself.
  db.run("CREATE TABLE IF NOT EXISTS l4es_retired (token TEXT PRIMARY KEY, url TEXT NOT NULL, at INTEGER NOT NULL)");
  // (made again at each start, so a trigger's condition is always this code's)
  db.run("DROP TRIGGER IF EXISTS l4es_retired_on_delete");
  db.run("DROP TRIGGER IF EXISTS l4es_retired_on_replace");
  db.run(`CREATE TRIGGER l4es_retired_on_delete AFTER DELETE ON workspace_l4es
    BEGIN INSERT OR IGNORE INTO l4es_retired (token, url, at) VALUES (old.token, old.l4es_url, unixepoch()); END`);
  // (a token sealed in place, directory/l4es.ts sealLegacy, is the same token: not retired)
  db.run(`CREATE TRIGGER l4es_retired_on_replace AFTER UPDATE OF token ON workspace_l4es WHEN old.token IS NOT new.token AND old.token LIKE 'sealed1:%'
    BEGIN INSERT OR IGNORE INTO l4es_retired (token, url, at) VALUES (old.token, old.l4es_url, unixepoch()); END`);
  db.run(`CREATE TABLE IF NOT EXISTS workspace_garden (
    workspace TEXT PRIMARY KEY, origin TEXT NOT NULL, tenant_id TEXT NOT NULL, tenant_slug TEXT NOT NULL,
    principal_id TEXT NOT NULL, handle TEXT NOT NULL, token_id TEXT NOT NULL, token TEXT NOT NULL,
    updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS garden_grants (
    workspace TEXT PRIMARY KEY, sub TEXT NOT NULL, origin TEXT NOT NULL, device_code TEXT NOT NULL,
    user_code TEXT NOT NULL, expires_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS hub_wake_jtis (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS hub_kick_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    aud TEXT NOT NULL,
    sub TEXT NOT NULL,
    workspace TEXT NOT NULL,
    device TEXT NOT NULL,
    cutoff INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'failed')),
    tries INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL DEFAULT 0,
    last_status INTEGER,
    last_error TEXT,
    last_jti TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS hub_kick_outbox_due ON hub_kick_outbox (next_at) WHERE state = 'pending'");
  db.run(`CREATE TABLE IF NOT EXISTS hub_kick_cutoffs (
    workspace TEXT NOT NULL,
    sub TEXT NOT NULL,
    cutoff INTEGER NOT NULL,
    PRIMARY KEY (workspace, sub)
  )`);
  db.run("CREATE INDEX IF NOT EXISTS hub_kick_cutoffs_by_cutoff ON hub_kick_cutoffs (cutoff)");
  runMigrations.freePlan();
  runMigrations.stationMembers();
  db.run(`CREATE TRIGGER IF NOT EXISTS station_caps_delete AFTER DELETE ON stations BEGIN
    DELETE FROM station_caps WHERE station = OLD.id;
  END`);
  runMigrations.stationCapFloor();
  // A rig (a station that only runs tasks, 2026-11-10): a machine that only runs what the workspace's stations send it, its person's (the one
  // who added it: `enrolled_by`). `rig` is 1 on its row and on the enrollment that makes one; absent before them.
  for (const table of ["station_members", "enrollments"]) {
    if (!db.rows(`PRAGMA table_info(${table})`).some((r) => r.name === "rig")) db.run(`ALTER TABLE ${table} ADD COLUMN rig INTEGER`);
  }
  // The first whole membership is the station's home. The index breaks enrollment ties by rowid.
  db.run("CREATE INDEX IF NOT EXISTS station_members_whole_by_station ON station_members (station, enrolled_at) WHERE rig IS NULL");
  migrateReferralHistory(db);
  migrateProvisionKeysWorkspaceLevel(db);
  // The cloud's list of relays (relay-registry.ts), and the tokens made for relays to put themselves on it. (What a
  // deploy's config said before was taken as the list once, 2026-11-17: the `relays-listed` migration.)
  db.ctx.storage.sql.exec(RELAY_TABLES);
  if (!db.rows("PRAGMA table_info(relays)").some((r) => r.name === "quarantined_at")) db.run("ALTER TABLE relays ADD COLUMN quarantined_at INTEGER");
  if (!db.rows("PRAGMA table_info(relays)").some((r) => r.name === "move_to")) db.run("ALTER TABLE relays ADD COLUMN move_to TEXT");
  db.ctx.storage.sql.exec(MESH_RELAY_TABLES);
  // The console's lists in their order, and a user's code by who redeemed it (directory/admin-pages.ts).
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
    -- (an email changed without its lowered one, by code from before it, run again: it is lowered again as next read)
    CREATE TRIGGER IF NOT EXISTS users_email_lower_stale AFTER UPDATE OF email ON users
      WHEN NEW.email IS NOT OLD.email AND OLD.email_lower IS NOT NULL AND NEW.email_lower IS OLD.email_lower
      BEGIN UPDATE users SET email_lower = NULL WHERE sub = NEW.sub; END;
    -- (the versions machines run, each sought once: admin-pages.ts #versions; and the invitations by when they end)
    CREATE INDEX IF NOT EXISTS stations_by_version ON stations (version, id) WHERE version IS NOT NULL;
    CREATE INDEX IF NOT EXISTS invitations_by_expires ON invitations (expires_at);
  `);
  // When a workspace's machine (a whole station or a rig) was last seen, kept on the workspace so its list by activity
  // is read along an index (admin-pages.ts workspacesByActive): NULL not known (worked out as next read:
  // workspaceLatestSeen), 0 none seen, else the latest. A machine seen later raises it in place; anything that may lower
  // it (a machine gone, seen earlier than before, moved between workspaces or kinds) makes it not known.
  if (!db.rows("PRAGMA table_info(workspaces)").some((r) => r.name === "latest_seen")) db.run("ALTER TABLE workspaces ADD COLUMN latest_seen INTEGER");
  const machinesOf = (station: string) => `SELECT workspace FROM station_members WHERE station = ${station} AND (rig IS NULL OR rig = 1)`;
  const raise = `UPDATE workspaces SET latest_seen = NEW.last_seen WHERE latest_seen IS NOT NULL AND latest_seen < NEW.last_seen AND id IN (${machinesOf("NEW.id")});`;
  const unknown = `UPDATE workspaces SET latest_seen = NULL WHERE latest_seen = OLD.last_seen AND id IN (${machinesOf("OLD.id")});`;
  db.ctx.storage.sql.exec(`
    CREATE INDEX IF NOT EXISTS workspaces_by_active ON workspaces (latest_seen DESC, created_at DESC, id) WHERE latest_seen > 0;
    CREATE INDEX IF NOT EXISTS workspaces_unseen_by_created ON workspaces (created_at DESC, id) WHERE latest_seen = 0;
    CREATE INDEX IF NOT EXISTS workspaces_latest_seen_null ON workspaces (id) WHERE latest_seen IS NULL;
    -- (made again at each start, so a trigger's condition is always this code's)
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
  initEnterprise?.(db);
}

/**
 * Enterprise organizations (directory/orgs.ts, directory/org-iam.ts), as RFD v4.1 has them: an org's people and the
 * emails invited to it, one team tree, its own control-plane roles and one table of role bindings (control-plane roles
 * over the org or a team's subtree; `ws_admin` / `ws_member` over a workspace, projected into `members` as
 * `source = 'iam'`), compute pools and the workspaces they serve one way, and the stations it holds (an agent station
 * serving one workspace at most, a compute node one pool). Every table keys by its org. The model before RFD v3.1
 * (org roles, break-glass, per-binding caps, claimed stations) is dropped once (`org-iam-v31`): no org of it was in use.
 * RFD v3.1's control grants and workspace access rules are moved into the bindings once (`org-rbac-v4`). A workspace
 * of no org is left as it is.
 */
export function migrateOrgs(db: DirectoryDb): void {
  const has = (table: string) => new Set(db.rows(`PRAGMA table_info(${table})`).map((r) => r.name as string));
  const add = (table: string, columns: string[]) => {
    const kept = has(table);
    for (const column of columns) if (!kept.has(column.split(" ")[0]!)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
  };
  add("workspaces", ["org TEXT", "team_id TEXT", "allow_guests_override INTEGER", "allow_external_xshare_override INTEGER", "agent_station TEXT"]);
  add("station_members", ["access TEXT"]);
  add("members", ["source TEXT NOT NULL DEFAULT 'direct'"]);
  // (each step may be run again: one cut short is finished by the next start, before anything of the new model is kept)
  if (!db.one("SELECT 1 AS x FROM migrations WHERE name = 'org-iam-v31'")) {
    db.ctx.storage.sql.exec(`DROP TABLE IF EXISTS org_added; DROP TABLE IF EXISTS org_enrollments; DROP TABLE IF EXISTS org_provision_keys;
      DROP TABLE IF EXISTS org_stations; DROP TABLE IF EXISTS org_members; DROP TABLE IF EXISTS orgs;`);
    db.run("UPDATE workspaces SET org = NULL, team_id = NULL WHERE org IS NOT NULL OR team_id IS NOT NULL");
    db.run("DELETE FROM station_members WHERE access = 'oneway'");
    db.ctx.storage.sql.exec(ORG_TABLES);
    db.run("INSERT INTO migrations (name, at) VALUES ('org-iam-v31', ?)", nowSeconds());
  }
  db.ctx.storage.sql.exec(ORG_TABLES);
  // (who invited an email into each team, so each inviter is checked for their own at its first sign-in)
  add("org_invited", ["initial_team_inviters_json TEXT"]);
  add("orgs", ["platform_access_until INTEGER", "platform_access_gen INTEGER NOT NULL DEFAULT 0"]);
  add("org_support_codes", ["gen INTEGER NOT NULL DEFAULT 0"]);
  migrateOrgRbac(db);
}

/**
 * RFD v3.1's control grants (`org_control_grants`) and workspace access rules (`org_workspace_access`) moved into the
 * role bindings once, in one transaction with dropping them (`org-rbac-v4`): an owner stays an owner, an admin over
 * the org an `org_admin`, over a team a `team_admin`, an auditor an `auditor`, a rule's admin a `ws_admin` and its
 * member a `ws_member`, each with who gave it, why and until when. An owner by a team (no binding is: owners are
 * people) is each of that team's people then, the team's subtree's, as owners of their own. Rules saying the same
 * thing twice keep the longest. An email invited as an owner (`control_role`) is invited by `initial_role_id`.
 */
export function migrateOrgRbac(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'org-rbac-v4'")) return;
  const tables = new Set(db.rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('org_control_grants', 'org_workspace_access')").map((r) => r.name as string));
  db.ctx.storage.transactionSync(() => {
    if (tables.has("org_control_grants")) {
      db.run(`INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at, expires_at)
        SELECT g.id, g.org, g.principal_type, g.principal_id,
          CASE WHEN g.role = 'admin' AND g.scope_type = 'team' THEN 'team_admin' WHEN g.role = 'admin' THEN 'org_admin' ELSE g.role END,
          g.scope_type, g.scope_id, g.granted_by, '', g.created_at, NULL
        FROM org_control_grants g WHERE NOT (g.role = 'owner' AND g.principal_type = 'team') AND g.org IN (SELECT id FROM orgs)
        ORDER BY g.created_at, g.id ON CONFLICT DO NOTHING`);
      db.run(`INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at, expires_at)
        SELECT g.id || ':' || tm.sub, g.org, 'user', tm.sub, 'owner', 'org', g.org, g.granted_by, 'team:' || g.principal_id, g.created_at, NULL
        FROM org_control_grants g JOIN org_teams pt ON pt.org = g.org AND pt.id = g.principal_id
        JOIN org_teams t ON t.org = g.org AND t.path >= pt.path AND t.path < substr(pt.path, 1, length(pt.path) - 1) || '0'
        JOIN org_team_members tm ON tm.org = g.org AND tm.team_id = t.id
        WHERE g.role = 'owner' AND g.principal_type = 'team' AND g.org IN (SELECT id FROM orgs)
        GROUP BY g.id, tm.sub ORDER BY g.created_at, g.id ON CONFLICT DO NOTHING`);
    }
    if (tables.has("org_workspace_access")) {
      db.run(`INSERT INTO org_role_bindings (id, org, principal_type, principal_id, role_id, scope_type, scope_id, granted_by, reason, created_at, expires_at)
        SELECT a.id, a.org, a.principal_type, a.principal_id, CASE a.role WHEN 'admin' THEN 'ws_admin' ELSE 'ws_member' END, 'workspace', a.workspace,
          a.granted_by, a.reason, a.created_at, a.expires_at
        FROM org_workspace_access a WHERE a.org IN (SELECT id FROM orgs) ORDER BY a.created_at, a.id
        ON CONFLICT (org, principal_type, principal_id, role_id, scope_type, scope_id) DO UPDATE SET
          expires_at = CASE WHEN org_role_bindings.expires_at IS NULL OR excluded.expires_at IS NULL THEN NULL ELSE MAX(org_role_bindings.expires_at, excluded.expires_at) END,
          reason = CASE WHEN org_role_bindings.reason = '' THEN excluded.reason ELSE org_role_bindings.reason END`);
    }
    const invited = new Set(db.rows("PRAGMA table_info(org_invited)").map((r) => r.name as string));
    if (!invited.has("initial_role_id")) db.run("ALTER TABLE org_invited ADD COLUMN initial_role_id TEXT CHECK (initial_role_id IS NULL OR initial_role_id = 'owner')");
    if (invited.has("control_role")) {
      db.run("UPDATE org_invited SET initial_role_id = 'owner' WHERE control_role = 'owner'");
      db.run("ALTER TABLE org_invited DROP COLUMN control_role");
    }
    db.ctx.storage.sql.exec("DROP TABLE IF EXISTS org_control_grants; DROP TABLE IF EXISTS org_workspace_access;");
    db.run("INSERT INTO migrations (name, at) VALUES ('org-rbac-v4', ?)", nowSeconds());
  });
}

/** The org tables (RFD v4.1 §3), each keyed by its org; their `CHECK`s keep what may not be from being written. */
const ORG_TABLES = `
  CREATE INDEX IF NOT EXISTS workspaces_by_org ON workspaces (org) WHERE org IS NOT NULL;
  CREATE TABLE IF NOT EXISTS orgs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    max_seats INTEGER NOT NULL, max_workspaces INTEGER NOT NULL, max_stations INTEGER NOT NULL, max_rigs INTEGER NOT NULL,
    allow_member_create_ws INTEGER NOT NULL DEFAULT 0 CHECK (allow_member_create_ws IN (0, 1)),
    allow_byod_station INTEGER NOT NULL DEFAULT 0 CHECK (allow_byod_station IN (0, 1)),
    guests_policy TEXT NOT NULL DEFAULT 'deny' CHECK (guests_policy IN ('deny', 'by_workspace', 'allow')),
    xshare_policy TEXT NOT NULL DEFAULT 'deny' CHECK (xshare_policy IN ('deny', 'by_workspace', 'allow')),
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS org_members (
    org TEXT NOT NULL REFERENCES orgs(id), sub TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (org, sub));
  CREATE INDEX IF NOT EXISTS org_members_by_user ON org_members (sub);
  -- (initial_role_id: the role an email is bound to as it first signs in, as the operator's first owner is: an owner's alone;
  -- initial_team_inviters_json: each team's inviter, added_by for a team it does not name)
  CREATE TABLE IF NOT EXISTS org_invited (
    org TEXT NOT NULL REFERENCES orgs(id), email TEXT NOT NULL, initial_teams_json TEXT NOT NULL DEFAULT '[]',
    added_by TEXT NOT NULL, added_at INTEGER NOT NULL, initial_team_inviters_json TEXT,
    initial_role_id TEXT CHECK (initial_role_id IS NULL OR initial_role_id = 'owner'), PRIMARY KEY (org, email));
  CREATE INDEX IF NOT EXISTS org_invited_by_email ON org_invited (email);
  CREATE TABLE IF NOT EXISTS org_teams (
    org TEXT NOT NULL REFERENCES orgs(id), id TEXT NOT NULL, parent_id TEXT, path TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK (depth BETWEEN 0 AND 10), name TEXT NOT NULL, manager_sub TEXT, created_at INTEGER NOT NULL,
    PRIMARY KEY (org, id), FOREIGN KEY (org, parent_id) REFERENCES org_teams(org, id));
  CREATE INDEX IF NOT EXISTS org_teams_by_path ON org_teams (org, path);
  CREATE TABLE IF NOT EXISTS org_team_members (
    org TEXT NOT NULL, team_id TEXT NOT NULL, sub TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (org, team_id, sub),
    FOREIGN KEY (org, team_id) REFERENCES org_teams(org, id), FOREIGN KEY (org, sub) REFERENCES org_members(org, sub));
  CREATE INDEX IF NOT EXISTS org_team_members_by_user ON org_team_members (org, sub);
  -- (an org's own roles, control-plane alone: the built-in ones are code, org-iam.ts BUILTIN_ROLES)
  CREATE TABLE IF NOT EXISTS org_roles (
    org TEXT NOT NULL REFERENCES orgs(id), id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    scope_kinds_json TEXT NOT NULL, permissions_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (org, id), UNIQUE (org, name));
  CREATE TABLE IF NOT EXISTS org_role_bindings (
    id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES orgs(id),
    principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'team')), principal_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('org', 'team', 'workspace')), scope_id TEXT NOT NULL,
    granted_by TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER,
    UNIQUE (org, principal_type, principal_id, role_id, scope_type, scope_id),
    CHECK ((scope_type = 'org' AND scope_id = org) OR scope_type IN ('team', 'workspace')),
    CHECK (role_id != 'owner' OR (scope_type = 'org' AND principal_type = 'user' AND expires_at IS NULL)),
    CHECK ((role_id IN ('ws_admin', 'ws_member') AND scope_type = 'workspace')
      OR (role_id NOT IN ('ws_admin', 'ws_member') AND scope_type IN ('org', 'team'))));
  CREATE INDEX IF NOT EXISTS org_rb_by_scope ON org_role_bindings (org, scope_type, scope_id);
  CREATE INDEX IF NOT EXISTS org_rb_by_principal ON org_role_bindings (org, principal_type, principal_id);
  CREATE INDEX IF NOT EXISTS org_rb_by_role ON org_role_bindings (org, role_id);
  CREATE INDEX IF NOT EXISTS org_rb_by_expires ON org_role_bindings (expires_at) WHERE expires_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS org_pools (
    org TEXT NOT NULL REFERENCES orgs(id), id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', team_id TEXT,
    isolation_mode TEXT NOT NULL DEFAULT 'shared_os' CHECK (isolation_mode IN ('sandboxed', 'shared_os')),
    created_at INTEGER NOT NULL, PRIMARY KEY (org, id), UNIQUE (org, name), FOREIGN KEY (org, team_id) REFERENCES org_teams(org, id));
  CREATE TABLE IF NOT EXISTS org_pool_workspaces (
    org TEXT NOT NULL, pool_id TEXT NOT NULL, workspace TEXT NOT NULL,
    allow_vault_inject INTEGER NOT NULL DEFAULT 0 CHECK (allow_vault_inject IN (0, 1)),
    granted_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (org, pool_id, workspace), FOREIGN KEY (org, pool_id) REFERENCES org_pools(org, id));
  CREATE INDEX IF NOT EXISTS org_pool_ws_by_ws ON org_pool_workspaces (org, workspace);
  CREATE TABLE IF NOT EXISTS org_stations (
    station TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('agent', 'compute')), workspace_id TEXT, pool_id TEXT,
    enrolled_at INTEGER NOT NULL, enrolled_by TEXT NOT NULL,
    FOREIGN KEY (org, pool_id) REFERENCES org_pools(org, id),
    CHECK ((mode = 'agent' AND pool_id IS NULL) OR (mode = 'compute' AND workspace_id IS NULL AND pool_id IS NOT NULL)));
  CREATE INDEX IF NOT EXISTS org_stations_by_org ON org_stations (org, mode);
  CREATE INDEX IF NOT EXISTS org_stations_by_ws ON org_stations (org, workspace_id) WHERE workspace_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS org_stations_by_pool ON org_stations (org, pool_id) WHERE pool_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS org_support_codes (
    code_hash TEXT PRIMARY KEY, org TEXT NOT NULL, operator_sub TEXT NOT NULL, operator_email TEXT NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, audit_by TEXT, gen INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS org_support_codes_expiry ON org_support_codes (expires_at);
  CREATE TABLE IF NOT EXISTS org_provision_keys (
    id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES orgs(id), name TEXT NOT NULL, prefix TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL CHECK (mode IN ('agent', 'compute')), workspace_id TEXT, pool_id TEXT,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER,
    CHECK ((mode = 'agent' AND pool_id IS NULL) OR (mode = 'compute' AND workspace_id IS NULL AND pool_id IS NOT NULL)));
  CREATE INDEX IF NOT EXISTS org_provision_keys_by_org ON org_provision_keys (org);
  CREATE TABLE IF NOT EXISTS org_enrollments (
    token_hash TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES orgs(id),
    mode TEXT NOT NULL CHECK (mode IN ('agent', 'compute')), workspace_id TEXT, pool_id TEXT,
    name TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL,
    CHECK ((mode = 'agent' AND pool_id IS NULL) OR (mode = 'compute' AND workspace_id IS NULL AND pool_id IS NOT NULL)));
  CREATE INDEX IF NOT EXISTS org_enrollments_by_expires ON org_enrollments (expires_at);
  -- (whoever is let into an org's workspace but by its access rules is a guest there: orgs.ts orgAdmits)
  CREATE TRIGGER IF NOT EXISTS members_org_guest AFTER INSERT ON members
    WHEN NEW.source = 'direct' AND (SELECT org FROM workspaces WHERE id = NEW.workspace) IS NOT NULL
    BEGIN UPDATE members SET source = 'guest' WHERE workspace = NEW.workspace AND sub = NEW.sub; END;
`;

/**
 * Each workspace's `latest_seen` worked out where it is not known (schema above): new workspaces, those whose machines
 * changed, all of them as the column is added. Read of those alone (their own index), nothing once done: run as the
 * Directory starts, and before the console reads its workspaces by it.
 */
export function workspaceLatestSeen(db: DirectoryDb): void {
  db.run(`UPDATE workspaces INDEXED BY workspaces_latest_seen_null SET latest_seen = COALESCE((SELECT MAX(CASE WHEN s.last_seen > 0 THEN s.last_seen END)
    FROM station_members sm JOIN stations s ON s.id = sm.station WHERE sm.workspace = workspaces.id AND (sm.rig IS NULL OR sm.rig = 1)), 0)
    WHERE latest_seen IS NULL`);
}

/**
 * Each account's email lowered as JavaScript lowers it (admin.ts `isAdmin`), where it is not yet: accounts from before
 * the column, or put in another way (a move's import, a test's rows). Read of those alone (their own index), as cheap
 * as nothing once done: run as the Directory starts, and before the console finds ADMIN_EMAIL's accounts by it.
 */
export function emailLowers(db: DirectoryDb): void {
  db.lowerEmails();
}

/**
 * A station was in one workspace, its row in `stations` saying which and what it is called there (with an emoji and
 * an icon, which it gained later: absent from a table older than them). It may be in several now: `stations` keeps
 * the machine, `station_members` each workspace it is in, named there. An old table is
 * split here, each row into one of each; one already split has no `workspace` and is left alone.
 */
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

/**
 * Before the free plan, having created a workspace was itself the right to create more; it is the standard plan's
 * now, so those who created one keep it as if the admin had said so. Once: creating on the free plan says 'free'.
 */
export function migrateFreePlan(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'free-plan'")) return;
  db.ctx.storage.transactionSync(() => {
    db.run(`UPDATE users SET admitted = 'granted' WHERE sub IN (SELECT created_by FROM workspaces)
      AND (admitted IS NULL OR admitted NOT IN ('code', 'granted')) AND NOT (admitted IS NULL AND sub IN (SELECT sub FROM members))`);
    db.run("INSERT INTO migrations (name, at) VALUES ('free-plan', ?)", nowSeconds());
  });
}

/**
 * While every workspace shared one station cap, a company's max_stations was kept but not read, and the console wrote
 * other values into it. Now that it is read, each is set to the cap it had in practice (STATIONS_PER_WORKSPACE, also
 * the most a limit may be now), once; one the admin sets after this stands.
 */
export function migrateStationCapFloor(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'station-cap-floor'")) return;
  db.ctx.storage.transactionSync(() => {
    db.run("UPDATE workspaces SET max_stations = ? WHERE max_members IS NOT NULL AND max_stations IS NOT NULL AND max_stations <> ?", STATIONS_PER_WORKSPACE, STATIONS_PER_WORKSPACE);
    db.run("INSERT INTO migrations (name, at) VALUES ('station-cap-floor', ?)", nowSeconds());
  });
}

/**
 * Referrals count a station identity only as this cloud first enrolls it, and a claim only from an account that never
 * enrolled a whole station: those enrolled before referrals were kept are noted as such, once.
 */
export function migrateReferralHistory(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'referral-history'")) return;
  // (each step may be run again: one cut short is finished by the next start)
  db.run("INSERT OR IGNORE INTO enrolled_stations (station, at) SELECT station, MIN(enrolled_at) FROM station_members GROUP BY station");
  db.run(`UPDATE users SET first_station_at = (SELECT MIN(enrolled_at) FROM station_members s WHERE s.enrolled_by = users.sub AND s.rig IS NULL)
    WHERE first_station_at IS NULL AND sub IN (SELECT enrolled_by FROM station_members WHERE rig IS NULL)`);
  db.run("INSERT INTO migrations (name, at) VALUES ('referral-history', ?)", nowSeconds());
}

/**
 * Provisioning keys are now workspace-scoped rather than bound to their creator's live role. Before lifting the
 * runtime creator-role check, revoke any existing unrevoked key whose creator is no longer an unblocked owner/admin
 * of that workspace so previously inactive keys never silently revive.
 */
export function migrateProvisionKeysWorkspaceLevel(db: DirectoryDb): void {
  if (db.one("SELECT 1 AS x FROM migrations WHERE name = 'provision_keys_workspace_level'")) return;
  const now = nowSeconds();
  // (each step may be run again: one cut short is finished by the next start)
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
