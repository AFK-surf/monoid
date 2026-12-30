// A Directory as from before its late indexes (src/directory/indexes.ts): none of them, and a row in each table they are
// on, so that none is made as it starts. For a Directory whose schema is there already.
import { LATE_INDEXES } from "../src/directory/indexes.ts";

export const LATE_NAMES = LATE_INDEXES.map(([name]) => name);

export const FROM_BEFORE_LATE: string[] = [
  ...LATE_NAMES.map((name) => `DROP INDEX ${name}`),
  "INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('before', 'Before', 'dan', 1)",
  "INSERT INTO revocations (workspace, kind, id, at) VALUES ('before', 'sid', 's', 1)",
  "INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES ('before', 'before', 'Rig', 'dan', 4102444800, 1)",
  // (put off for ever: no test here is about sending it)
  "INSERT INTO hub_kick_outbox (aud, sub, workspace, device, cutoff, state, next_at, created_at, updated_at) VALUES ('https://hub.example.test/v1/hub/kick', 'dan', 'before', '*', 4102444800, 'failed', 4102444800, 1, 4102444800)",
  "INSERT INTO admin_keys (id, name, prefix, key_hash, created_by, created_by_email, created_at) VALUES ('before', 'K', 'p', 'before', 'dan', 'dan@example.test', 1)",
  "INSERT INTO operators (sub, email, seen_at) VALUES ('dan', 'dan@example.test', 4102444800)",
  "INSERT INTO l4es_retired (token, url, at) VALUES ('sealed1:before', 'https://l4es.example.test', 1)",
  "INSERT INTO l4es_grants (state, workspace, sub, url, verifier, expires_at) VALUES ('before', 'before', 'dan', 'https://l4es.example.test', 'v', 4102444800)",
  "INSERT INTO garden_grants (workspace, sub, origin, device_code, user_code, expires_at) VALUES ('before', 'dan', 'https://garden.example.test', 'd', 'u', 4102444800)",
  "INSERT INTO workspace_l4es (workspace, l4es_url, l4es_org_id, l4es_org_name, token_prefix, token, updated_at, updated_by) VALUES ('before', 'https://l4es.example.test', 1, 'Org', 'tok', 'sealed1:before', 1, 'dan')",
  "INSERT INTO hub_wake_jtis (jti, expires_at) VALUES ('before', 4102444800)",
  "INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES ('before', 'b', 'dan', '{}', 1)",
  "INSERT INTO feedback (id, number, key, channel, sender, account, title, body, area, created_at, updated_at) VALUES ('before', 1, 'k', 'stable', 'dan', 'dan', 'T', 'B', 'app', 1, 1)",
  "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('before', 'before', 'before', 'member', NULL, 'dan', 4102444800)",
  "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('before', 'before', 'S', 1, 'dan')",
  "INSERT INTO devices (workspace, sub, device, first_seen, last_seen) VALUES ('before', 'dan', 'd', 1, 1)",
  "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created) VALUES ('before', 'dan', 's', 'web', 'https://push.example.test/before', 'k', 'a', 1)",
  "INSERT INTO managed_stations (id, workspace, provider, name, size, created_by, created_at) VALUES ('before', 'before', 'l4es', 'Before', 'standard', 'dan', 1)",
];
