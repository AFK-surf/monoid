// A member's routes of the workspace's records (mesh/ws-records.ts), answered by the station itself as the lock's and
// the ways' are (serve.ts `handledOf`); the Pion station answers them the same (host_mesh `ws_records_routes.pion`):
//
// - `GET /ws-records?kinds=a,b[&sinceRev=n]`: the team's rows and the asker's own, live ones (all changed after `n`,
//   deletions too, with `sinceRev`), with the workspace's rev and who the asker is for their own rows;
// - `POST /ws-records/batch` `{ops}`: up to 1000 upserts and deletions in one transaction, a personal row always the
//   asker's (the station says whose, never the device), read-only members refused;
// - `POST /ws-records/organize-remote` `{folders, items}`: a plan for the 远程 page, made by rules alone
//   (shared/ws-records.ts `organizeByRules`), only ever into personal folders.
import {
  RecordRefusal, WS_RECORDS_BATCH_BYTES, WS_RECORDS_ORGANIZE_BYTES, organizeByRules, organizeInput, recordKinds, recordOwnerOf,
} from "../../../shared/ws-records.ts";
import type { WsRecords } from "./ws-records.ts";

export type RecordsViewer = { sub: string; email?: string; role: string; workspace: string };

/// The most a body of `route` may be, where it is one of these.
export function recordsBodyMost(route: string): number | undefined {
  if (route === "/admin/api/ws-records/batch") return WS_RECORDS_BATCH_BYTES;
  if (route === "/admin/api/ws-records/organize-remote") return WS_RECORDS_ORGANIZE_BYTES;
  return undefined;
}

const queryOf = (query: [string, string][], name: string) => query.find(([k]) => k === name)?.[1];

/// One of the routes answered: `[status, body]`, or null when `route` is none of them.
export function recordsRoute(records: WsRecords, method: string, route: string, query: [string, string][], body: Buffer, viewer: RecordsViewer, ws: string): [number, unknown] | null {
  if (route !== "/ws-records" && route !== "/ws-records/batch" && route !== "/ws-records/organize-remote") return null;
  const owner = recordOwnerOf(viewer);
  if (route === "/ws-records") {
    if (method !== "GET") return [405, { error: "GET" }];
    const since = queryOf(query, "sinceRev");
    const sinceRev = since === undefined || since === "" ? null : Number(since);
    if (sinceRev !== null && (!Number.isSafeInteger(sinceRev) || sinceRev < 0)) return [400, { error: "sinceRev: a whole number", code: "badSince" }];
    return [200, records.read(ws, owner, recordKinds(queryOf(query, "kinds")), sinceRev)];
  }
  if (method !== "POST") return [405, { error: "POST" }];
  if (viewer.role === "viewer") return [403, { error: "read-only members cannot change this workspace's records", code: "member_refused" }];
  let said: unknown;
  try {
    said = JSON.parse(body.toString("utf8") || "{}");
  } catch {
    return [400, { error: "invalid JSON" }];
  }
  if (route === "/ws-records/organize-remote") return [200, organizeByRules(organizeInput(said))];
  try {
    return [200, records.batch(ws, owner, said)];
  } catch (e) {
    if (e instanceof RecordRefusal) return [400, { error: e.message, code: e.code }];
    throw e;
  }
}
