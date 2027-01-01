// A Directory as from before its late indexes (src/directory/indexes.ts): none of them, and a row in each table they are
// on, so that none is made as it starts. For a Directory whose schema is there already.
import { LATE_INDEXES } from "../src/directory/indexes.ts";

export const LATE_NAMES = LATE_INDEXES.map(([name]) => name);

export const FROM_BEFORE_LATE: string[] = [
  ...LATE_NAMES.map((name) => `DROP INDEX ${name}`),
  "INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('before', 'Before', 'dan', 1)",
  "INSERT INTO revocations (workspace, kind, id, at) VALUES ('before', 'sid', 's', 1)",
  "INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES ('before', 'before', 'Rig', 'dan', 4102444800, 1)",
  "INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES ('before', 'b', 'dan', '{}', 1)",
  "INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('before', 'before', 'before', 'member', NULL, 'dan', 4102444800)",
  "INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by) VALUES ('before', 'before', 'S', 1, 'dan')",
  "INSERT INTO devices (workspace, sub, device, first_seen, last_seen) VALUES ('before', 'dan', 'd', 1, 1)",
  "INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created) VALUES ('before', 'dan', 's', 'web', 'https://push.example.test/before', 'k', 'a', 1)",
];
