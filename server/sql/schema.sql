-- Monoid enterprise Org control-plane schema for PostgreSQL 17.
-- RLS is intentionally disabled on every table; tenant isolation uses
-- compile-time opaque OrgScope / WorkspaceScope (auth.gleam) plus composite
-- (org_id, ...) primary and foreign keys.

CREATE TABLE IF NOT EXISTS users (
  sub         TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  email_lower TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS users_by_email_lower ON users (email_lower);

CREATE TABLE IF NOT EXISTS orgs (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  max_seats              INTEGER NOT NULL CHECK (max_seats >= 0),
  max_workspaces         INTEGER NOT NULL CHECK (max_workspaces >= 0),
  max_stations           INTEGER NOT NULL CHECK (max_stations >= 0),
  max_rigs               INTEGER NOT NULL CHECK (max_rigs >= 0),
  allow_member_create_ws BOOLEAN NOT NULL DEFAULT FALSE,
  allow_byod_station     BOOLEAN NOT NULL DEFAULT FALSE,
  guests_policy          TEXT NOT NULL DEFAULT 'deny' CHECK (guests_policy IN ('deny', 'by_workspace', 'allow')),
  xshare_policy          TEXT NOT NULL DEFAULT 'deny' CHECK (xshare_policy IN ('deny', 'by_workspace', 'allow')),
  version                BIGINT NOT NULL DEFAULT 1,
  created_by             TEXT NOT NULL,
  created_at             BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id   TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  sub      TEXT NOT NULL,
  status   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  added_by TEXT NOT NULL,
  added_at BIGINT NOT NULL,
  PRIMARY KEY (org_id, sub)
);
CREATE INDEX IF NOT EXISTS org_members_by_user ON org_members (sub);

CREATE TABLE IF NOT EXISTS org_invited (
  org_id                     TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email                      TEXT NOT NULL,
  initial_teams_json         TEXT NOT NULL DEFAULT '[]',
  added_by                   TEXT NOT NULL,
  added_at                   BIGINT NOT NULL,
  initial_team_inviters_json TEXT,
  initial_role_id            TEXT CHECK (initial_role_id IS NULL OR initial_role_id = 'owner'),
  PRIMARY KEY (org_id, email)
);
CREATE INDEX IF NOT EXISTS org_invited_by_email ON org_invited (email);

CREATE TABLE IF NOT EXISTS org_teams (
  org_id      TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  parent_id   TEXT,
  path        TEXT COLLATE "C" NOT NULL,
  depth       INTEGER NOT NULL CHECK (depth BETWEEN 0 AND 10),
  name        TEXT NOT NULL,
  manager_sub TEXT,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, parent_id) REFERENCES org_teams(org_id, id)
);
CREATE INDEX IF NOT EXISTS org_teams_by_path ON org_teams (org_id, path);

CREATE TABLE IF NOT EXISTS org_team_members (
  org_id   TEXT NOT NULL,
  team_id  TEXT NOT NULL,
  sub      TEXT NOT NULL,
  added_at BIGINT NOT NULL,
  PRIMARY KEY (org_id, team_id, sub),
  FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, sub) REFERENCES org_members(org_id, sub) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS org_team_members_by_user ON org_team_members (org_id, sub);

CREATE TABLE IF NOT EXISTS workspaces (
  org_id                         TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id                             TEXT NOT NULL,
  name                           TEXT NOT NULL,
  team_id                        TEXT,
  allow_guests_override          BOOLEAN,
  allow_external_xshare_override BOOLEAN,
  agent_station                  TEXT,
  ui_config                      TEXT,
  max_stations                   INTEGER NOT NULL DEFAULT 5,
  version                        BIGINT NOT NULL DEFAULT 1,
  created_by                     TEXT NOT NULL,
  created_at                     BIGINT NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (id),
  FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id)
);
CREATE INDEX IF NOT EXISTS workspaces_by_org ON workspaces (org_id);

CREATE TABLE IF NOT EXISTS members (
  org_id       TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  sub          TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  source       TEXT NOT NULL DEFAULT 'direct' CHECK (source IN ('direct', 'iam', 'guest')),
  added_at     BIGINT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, sub),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS members_by_user ON members (sub);

CREATE TABLE IF NOT EXISTS org_roles (
  org_id           TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id               TEXT NOT NULL,
  name             TEXT NOT NULL,
  description      TEXT NOT NULL DEFAULT '',
  scope_kinds_json TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  created_by       TEXT NOT NULL,
  created_at       BIGINT NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS org_role_bindings (
  org_id         TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id             TEXT NOT NULL,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'team')),
  principal_id   TEXT NOT NULL,
  role_id        TEXT NOT NULL,
  scope_type     TEXT NOT NULL CHECK (scope_type IN ('org', 'team', 'workspace')),
  scope_id       TEXT NOT NULL,
  granted_by     TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  created_at     BIGINT NOT NULL,
  expires_at     BIGINT,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, principal_type, principal_id, role_id, scope_type, scope_id),
  CHECK ((scope_type = 'org' AND scope_id = org_id) OR scope_type IN ('team', 'workspace')),
  CHECK (role_id <> 'owner' OR (scope_type = 'org' AND principal_type = 'user' AND expires_at IS NULL)),
  CHECK (
    (role_id IN ('ws_admin', 'ws_member') AND scope_type = 'workspace')
    OR (role_id NOT IN ('ws_admin', 'ws_member') AND scope_type IN ('org', 'team'))
  )
);
CREATE INDEX IF NOT EXISTS org_rb_by_scope ON org_role_bindings (org_id, scope_type, scope_id);
CREATE INDEX IF NOT EXISTS org_rb_by_principal ON org_role_bindings (org_id, principal_type, principal_id);
CREATE INDEX IF NOT EXISTS org_rb_by_role ON org_role_bindings (org_id, role_id);
CREATE INDEX IF NOT EXISTS org_rb_by_expires ON org_role_bindings (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS org_pools (
  org_id         TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id             TEXT NOT NULL,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  team_id        TEXT,
  isolation_mode TEXT NOT NULL DEFAULT 'shared_os' CHECK (isolation_mode IN ('sandboxed', 'shared_os')),
  created_at     BIGINT NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, team_id) REFERENCES org_teams(org_id, id)
);

CREATE TABLE IF NOT EXISTS org_pool_workspaces (
  org_id             TEXT NOT NULL,
  pool_id            TEXT NOT NULL,
  workspace_id       TEXT NOT NULL,
  allow_vault_inject BOOLEAN NOT NULL DEFAULT FALSE,
  granted_by         TEXT NOT NULL,
  created_at         BIGINT NOT NULL,
  PRIMARY KEY (org_id, pool_id, workspace_id),
  FOREIGN KEY (org_id, pool_id) REFERENCES org_pools(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS org_pool_ws_by_ws ON org_pool_workspaces (org_id, workspace_id);

CREATE TABLE IF NOT EXISTS org_stations (
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  station      TEXT NOT NULL,
  name         TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('agent', 'compute')),
  workspace_id TEXT,
  pool_id      TEXT,
  enrolled_at  BIGINT NOT NULL,
  enrolled_by  TEXT NOT NULL,
  PRIMARY KEY (org_id, station),
  UNIQUE (station),
  FOREIGN KEY (org_id, pool_id) REFERENCES org_pools(org_id, id),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id),
  CHECK ((mode = 'agent' AND pool_id IS NULL) OR (mode = 'compute' AND workspace_id IS NULL AND pool_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS org_stations_by_org ON org_stations (org_id, mode);

CREATE TABLE IF NOT EXISTS station_members (
  org_id       TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  station      TEXT NOT NULL,
  name         TEXT NOT NULL,
  rig          INTEGER,
  access       TEXT,
  enrolled_at  BIGINT NOT NULL,
  enrolled_by  TEXT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, station),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, station) REFERENCES org_stations(org_id, station) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_audit (
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  seq          BIGSERIAL NOT NULL,
  created_at   BIGINT NOT NULL,
  actor_sub    TEXT NOT NULL,
  actor_email  TEXT NOT NULL,
  action       TEXT NOT NULL,
  target_kind  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  target_label TEXT NOT NULL,
  detail       TEXT NOT NULL,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS org_audit_by_time ON org_audit (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS org_audit_by_action ON org_audit (org_id, action, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS org_audit_by_actor ON org_audit (org_id, actor_email, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS org_audit_by_actor_sub ON org_audit (org_id, actor_sub, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS org_audit_by_target ON org_audit (org_id, target_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS org_revocations (
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  sub          TEXT NOT NULL,
  cutoff       BIGINT NOT NULL,
  PRIMARY KEY (org_id, workspace_id, sub),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_provision_keys (
  org_id       TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  mode         TEXT NOT NULL CHECK (mode IN ('agent', 'compute')),
  workspace_id TEXT,
  pool_id      TEXT,
  created_by   TEXT NOT NULL,
  created_at   BIGINT NOT NULL,
  expires_at   BIGINT,
  last_used_at BIGINT,
  revoked_at   BIGINT,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, pool_id) REFERENCES org_pools(org_id, id),
  FOREIGN KEY (org_id, workspace_id) REFERENCES workspaces(org_id, id),
  CHECK ((mode = 'agent' AND pool_id IS NULL) OR (mode = 'compute' AND workspace_id IS NULL AND pool_id IS NOT NULL))
);
