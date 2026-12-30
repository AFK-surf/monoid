// A workspace's structured records kept by its stations (station/src/mesh/ws-records.ts, Pion
// pion/station-host/host_mesh/src/ws_records_*.pion) and mirrored by each member's core (client/core-ts/src/views/ws-records.ts,
// pion/client-core/packages/sync/src/cc_ws_records.pion): one rule for all of them. A record is a row keyed by
// `(kind, scope, owner, id)`; `team` rows are everyone's in the workspace (`owner` ""), `personal` rows one person's
// (`owner` their lowercased email, else their sub), never given to another. Rows are brought level by last writer wins:
// the later `updatedAt`, then the greater `updatedBy` (a station id), so every station keeps the same row whatever
// order they were heard in. A deletion is a row of its own (a tombstone, `deletedAt`), later than what it deletes, so a
// late write from before never brings it back.
//
// The first kinds are the 远程 page's folders and bookmarks (`remote_folder`, `remote_item`). A bookmark keeps where it
// goes (a station's screen, or a terminal's station and working directory), never a sign-in waiting to end
// (`until_gone`) nor a terminal's one-time id (`term-…`): what is kept outlives both.
//
// Pure, and run by Hermes too (no `Intl`, no `toSorted`).

import { hasLoneSurrogate, parseJsonStrict, validateChatViewBody } from "./chat-view.ts";
export {
  CHAT_VIEW_AXES,
  CHAT_VIEW_COMPLETED,
  CHAT_VIEW_LAYOUTS,
  CHAT_VIEW_STATUSES,
  CHAT_VIEW_WHENS,
  hasLoneSurrogate,
  parseJsonStrict,
  validateChatViewBody,
  validateChatViewCond,
  type ChatViewAxis,
  type ChatViewCompleted,
  type ChatViewCond,
  type ChatViewDef,
  type ChatViewDisplay,
  type ChatViewLayout,
  type ChatViewPerson,
  type ChatViewStatus,
  type ChatViewWhen,
} from "./chat-view.ts";

export const WS_RECORDS_DEFAULT_KINDS = ["remote_folder", "remote_item", "station_folder", "station_item"] as const;
export const WS_RECORDS_KINDS = [...WS_RECORDS_DEFAULT_KINDS, "chat_view"] as const;
export type WsRecordScope = "team" | "personal";

/// What a request may write at most: ops a batch, bytes a body, items an organizing.
export const WS_RECORDS_BATCH_MOST = 1000;
export const WS_RECORDS_BATCH_BYTES = 256 * 1024;
export const WS_RECORDS_ORGANIZE_BYTES = 128 * 1024;
export const WS_RECORDS_ORGANIZE_MOST = 100;
/// A body's JSON at most, in UTF-8 bytes.
export const WS_RECORDS_BODY_BYTES = 4096;
/// Rows a read gives at most (bounded: the station's AGENTS.md, every read a limit).
export const WS_RECORDS_READ_MOST = 5000;

/// A row as a station keeps it and gives it to a device: `body` as an object.
export type WsRecordRow = {
  kind: string;
  scope: WsRecordScope;
  owner: string;
  id: string;
  rank: string;
  body: Record<string, unknown>;
  updatedAt: number;
  updatedBy: string;
  deletedAt?: number;
};

/// A row as one station gives it another (`wsRecords.get` / `.put`, the hub's `records` state): its body as the JSON
/// text kept, so it is the same bytes on every station whichever engine wrote it.
export type WsRecordWire = {
  kind: string;
  scope: WsRecordScope;
  owner: string;
  id: string;
  rank: string;
  bodyJson: string;
  updatedAt: number;
  updatedBy: string;
  deletedAt: number | null;
};

export type WsRecordOp = { op: "upsert" | "delete"; kind: string; scope: WsRecordScope; id: string; rank?: string; body?: unknown };

const KIND = /^[a-z0-9_]{1,64}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RANK = /^[0-9A-Za-z]{0,64}$/;

export const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

/// Bytes of a string in UTF-8 (lone surrogates as U+FFFD's three).
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/// The key of a row in a workspace (the hub's `records` key too): its four parts joined by U+001F.
export const recordKey = (kind: string, scope: string, owner: string, id: string) => `${kind}\u001f${scope}\u001f${owner}\u001f${id}`;

/// Letters A-Z made a-z, nothing else (every engine folds the same).
export const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/// Who a person is for their own rows: their email lowercased, else their sub.
export const recordOwnerOf = (viewer: { email?: string; sub: string }) => asciiLower(viewer.email && viewer.email !== "" ? viewer.email : viewer.sub);

/// Whether a row `a` heard takes the place of `b` kept: newer, or as new and by a greater station.
export const recordWins = (a: { updatedAt: number; updatedBy: string }, b: { updatedAt: number; updatedBy: string } | null | undefined) =>
  b === null || b === undefined || a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.updatedBy > b.updatedBy);

/// Why a write is refused: said to whoever asked, with its code (`station.refused.records.*`).
export class RecordRefusal extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

const refuse = (message: string, code: string): never => {
  throw new RecordRefusal(message, `station.refused.records.${code}`);
};

const trimmed = (v: unknown, most: number, what: string, code: string): string => {
  if (typeof v !== "string") return refuse(`${what}: text`, code);
  const t = v.trim();
  if (t.length < 1 || t.length > most) refuse(`${what}: 1 to ${most} characters`, code);
  return t;
};

const untilGone = (v: Record<string, any>) => v.until_gone === true || v.untilGone === true;

/// A body as it is kept: only the fields its kind has, in their order, each checked; refused whole when one is wrong.
export function recordBody(kind: string, scope: WsRecordScope, raw: unknown): Record<string, unknown> {
  if (kind === "chat_view") return validateChatViewBody(raw, scope, refuse) as unknown as Record<string, unknown>;
  if (!isObj(raw)) return refuse("body: an object", "badBody");
  if (untilGone(raw) || (isObj(raw.target) && untilGone(raw.target))) refuse("a sign-in waiting to end is not kept as a bookmark", "untilGone");
  if (kind === "station_folder") {
    const out: Record<string, unknown> = { name: trimmed(raw.name, 80, "name", "badBody") };
    for (const key of ["note", "icon"] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== "string") return refuse(`${key}: text`, "badBody");
      const text = value.trim();
      const most = key === "note" ? 200 : 32;
      if (text.length > most) refuse(`${key}: at most ${most} characters`, "badBody");
      if (text) out[key] = text;
    }
    return out;
  }
  if (kind === "station_item") {
    const { folderId, station } = raw;
    if (typeof folderId !== "string" || !ID.test(folderId)) return refuse("folderId: an id", "badBody");
    if (typeof station !== "string" || !ID.test(station)) return refuse("station: an id", "badBody");
    return { folderId, station };
  }
  if (kind === "remote_folder") {
    const out: Record<string, unknown> = { name: trimmed(raw.name, 80, "name", "badName") };
    if (raw.note !== undefined && raw.note !== null && raw.note !== "") {
      if (typeof raw.note !== "string" || raw.note.length > 1000) refuse("note: at most 1000 characters", "badNote");
      out.note = raw.note;
    }
    return out;
  }
  if (kind === "remote_item") {
    const folderId = raw.folderId === undefined || raw.folderId === null || raw.folderId === "" ? "" : typeof raw.folderId === "string" && ID.test(raw.folderId) ? raw.folderId : refuse("folderId: a folder's id", "badFolder");
    const title = trimmed(raw.title, 160, "title", "badTitle");
    const t = raw.target;
    if (!isObj(t)) return refuse("target: a screen or a terminal", "badTarget");
    const station = typeof t.station === "string" && ID.test(t.station) ? t.station : refuse("target.station: a station's id", "badTarget");
    let target: Record<string, unknown>;
    if (t.kind === "screen") {
      const screen = typeof t.screen === "string" && t.screen.length >= 1 && t.screen.length <= 128 ? t.screen : refuse("target.screen: a screen's id", "badTarget");
      target = { kind: "screen", station, screen };
    } else if (t.kind === "terminal") {
      // (a terminal's one-time id is gone with it: only where it was opened is kept)
      for (const v of Object.values(t)) if (typeof v === "string" && v.startsWith("term-")) refuse("a terminal is kept by its station and working directory, not its id", "termId");
      const cwd = typeof t.cwd === "string" && t.cwd.length >= 1 && t.cwd.length <= 1024 ? t.cwd : refuse("target.cwd: a working directory", "badTarget");
      target = { kind: "terminal", station, cwd };
    } else return refuse("target: a screen or a terminal", "badTarget");
    const out: Record<string, unknown> = { folderId, title, target };
    if (typeof raw.stationName === "string" && raw.stationName.trim() !== "" && raw.stationName.length <= 80) out.stationName = raw.stationName.trim();
    void scope;
    return out;
  }
  return raw;
}

/// A row's identity as a member asks to write it, checked; `owner` is the asker's for a personal row, "" for a team's.
export function recordTarget(op: { kind?: unknown; scope?: unknown; id?: unknown }, owner: string): { kind: string; scope: WsRecordScope; owner: string; id: string } {
  const kind = typeof op.kind === "string" && (WS_RECORDS_KINDS as readonly string[]).includes(op.kind) ? op.kind : refuse("kind: remote_folder, remote_item, station_folder, station_item or chat_view", "badKind");
  const scope = op.scope === "team" || op.scope === "personal" ? op.scope : refuse("scope: team or personal", "badScope");
  const id = typeof op.id === "string" && ID.test(op.id) ? op.id : refuse("id: 1 to 128 of A-Z a-z 0-9 _ . : -", "badId");
  return { kind, scope, owner: scope === "team" ? "" : owner, id };
}

/// A rank as kept: "" or up to 64 of 0-9A-Za-z.
export function recordRank(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  return typeof raw === "string" && RANK.test(raw) ? raw : refuse("rank: up to 64 of 0-9 A-Z a-z", "badRank");
}

/// A member's write ops, each checked (the whole batch refused when one is wrong): what the station keeps for each.
export function recordOps(raw: unknown, owner: string): { target: { kind: string; scope: WsRecordScope; owner: string; id: string }; rank: string; bodyJson: string | null }[] {
  const ops = isObj(raw) && Array.isArray(raw.ops) ? raw.ops : refuse("ops: a list", "badOps");
  if (ops.length > WS_RECORDS_BATCH_MOST) refuse(`ops: at most ${WS_RECORDS_BATCH_MOST}`, "tooMany");
  const out: { target: { kind: string; scope: WsRecordScope; owner: string; id: string }; rank: string; bodyJson: string | null }[] = [];
  for (const op of ops) {
    if (!isObj(op) || (op.op !== "upsert" && op.op !== "delete")) refuse("op: upsert or delete", "badOps");
    const target = recordTarget(op as any, owner);
    if (target.kind === "chat_view") {
      if (target.scope !== "team") refuse("chat_view in wsRecords must be team scope", "badScope");
      if (op.owner !== undefined && op.owner !== null && op.owner !== "") refuse("chat_view owner must be empty", "badScope");
    } else if (op.owner !== undefined && op.owner !== null && op.owner !== "" && op.owner !== owner) {
      refuse("a row of another person is not written", "notYours");
    }
    if (target.scope === "personal" && owner === "") refuse("a personal row needs a person", "badScope");
    if ((op as any).op === "delete") {
      out.push({ target, rank: "", bodyJson: null });
      continue;
    }
    const body = recordBody(target.kind, target.scope, (op as any).body);
    const bodyJson = JSON.stringify(body);
    if (utf8Bytes(bodyJson) > WS_RECORDS_BODY_BYTES) refuse(`body: at most ${WS_RECORDS_BODY_BYTES} bytes`, "bodyTooLarge");
    out.push({ target, rank: recordRank((op as any).rank), bodyJson });
  }
  return out;
}

/// A row another station gave, checked as it is kept (a malformed one is none); a bookmark's body is checked again,
/// so no station keeps what a member's write would be refused.
export function recordFromWire(raw: unknown): WsRecordWire | null {
  if (!isObj(raw)) return null;
  const { kind, scope, owner, id, rank, bodyJson, updatedAt, updatedBy, deletedAt } = raw;
  if (typeof kind !== "string" || !KIND.test(kind)) return null;
  if (scope !== "team" && scope !== "personal") return null;
  if (typeof owner !== "string" || (scope === "team" ? owner !== "" : owner === "" || owner.length > 320)) return null;
  if (kind === "chat_view" && (scope !== "team" || owner !== "")) return null;
  if (typeof id !== "string" || !ID.test(id)) return null;
  if (typeof rank !== "string" || !RANK.test(rank)) return null;
  if (typeof bodyJson !== "string" || utf8Bytes(bodyJson) > WS_RECORDS_BODY_BYTES) return null;
  if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0) return null;
  if (typeof updatedBy !== "string" || updatedBy.length < 1 || updatedBy.length > 128) return null;
  if (deletedAt !== null && deletedAt !== undefined && (!Number.isSafeInteger(deletedAt) || deletedAt <= 0)) return null;
  const dead = deletedAt !== null && deletedAt !== undefined;
  if (!dead) {
    let body: unknown;
    try {
      body = kind === "chat_view" ? parseJsonStrict(bodyJson) : JSON.parse(bodyJson);
    } catch {
      return null;
    }
    if (!isObj(body)) return null;
    if ((WS_RECORDS_KINDS as readonly string[]).includes(kind)) {
      try {
        if (JSON.stringify(recordBody(kind, scope, body)) !== bodyJson) return null;
      } catch {
        return null;
      }
    }
  }
  return { kind, scope, owner, id, rank, bodyJson: dead ? "{}" : bodyJson, updatedAt, updatedBy, deletedAt: dead ? deletedAt : null };
}

/// Whether a person sees a row: a team's, or one of their own.
export const recordSeen = (row: { scope: string; owner: string }, viewer: string) => row.scope === "team" || (row.scope === "personal" && row.owner === viewer);

/// The kinds a read asks for (`kinds=a,b`), those known; the default four kinds when none is said (`chat_view` must be explicit).
export function recordKinds(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw === "") return [...WS_RECORDS_DEFAULT_KINDS];
  const out: string[] = [];
  for (const k of raw.split(",")) if (KIND.test(k) && !out.includes(k)) out.push(k);
  return out;
}

// ── ranks between ranks (fractional indexing) ──

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const digitOf = (c: string) => DIGITS.indexOf(c);

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while (n < b.length && (a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a !== "" ? digitOf(a[0]!) : 0;
  const db = b !== null ? digitOf(b[0]!) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)]!;
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da]! + midpoint(a.slice(1), null);
}

/// A rank sorting after `a` and before `b` ("" / null: the start / the end). Ranks never end in "0", so one always fits
/// between two; two the same (two devices placed a row at once) or out of order give one after `a`.
export function rankBetween(a: string | null, b: string | null): string {
  let lo = a ?? "";
  while (lo.endsWith("0")) lo = lo.slice(0, -1);
  let hi = b === "" ? null : b;
  if (hi !== null) while (hi.endsWith("0")) hi = hi.slice(0, -1);
  if (hi !== null && (hi === "" || hi <= lo)) hi = null;
  // (at the end or the start, a step of one rather than half the room: rows put one after another, as a list grows,
  // lengthen their ranks by one character in 36, not in 5)
  if (hi === null && lo !== "") {
    const d = digitOf(lo[0]!);
    return d < DIGITS.length - 1 ? DIGITS[d + 1]! : lo[0]! + rankBetween(lo.slice(1), null);
  }
  if (lo === "" && hi !== null && digitOf(hi[0]!) >= 2) return DIGITS[digitOf(hi[0]!) - 1]!;
  return midpoint(lo, hi);
}

/// `n` ranks in order between `a` and `b`, spread so each is as short as can be.
export function ranksBetween(a: string | null, b: string | null, n: number): string[] {
  if (n <= 0) return [];
  if (n === 1) return [rankBetween(a, b)];
  const mid = Math.floor(n / 2);
  const m = rankBetween(a, b);
  return [...ranksBetween(a, m, mid), m, ...ranksBetween(m, b, n - mid - 1)];
}

// ── organizing the 远程 page ──

export type OrganizeFolder = { id: string; scope: WsRecordScope; name: string; note?: string };
export type OrganizeItem = { key: string; title: string; station: string; stationName?: string; targetKind: "screen" | "terminal"; screen?: string; cwd?: string };
export type OrganizePlan = {
  newFolders: { tempId: string; scope: "personal"; name: string; note?: string }[];
  moves: { key: string; folderId?: string; newFolderTempId?: string; teamFolderId?: string }[];
};

/// The longest prefix of `s` of at most `most` UTF-16 units without splitting a surrogate pair (matching Pion `cut_units`).
function clipUnits(s: string, most: number): string {
  if (most <= 0) return "";
  if (s.length <= most) return s;
  const last = s.charCodeAt(most - 1);
  const next = s.charCodeAt(most);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return s.slice(0, most - 1);
  return s.slice(0, most);
}

const clipTrimmed = (s: string, most: number) => clipUnits(s.trim(), most).trim();

/// What an organizing asks, checked: at most WS_RECORDS_ORGANIZE_MOST folders and items each, malformed ones left out.
export function organizeInput(raw: unknown): { folders: OrganizeFolder[]; items: OrganizeItem[]; lang: "zh" | "en" } {
  const src = isObj(raw) ? raw : {};
  const folders: OrganizeFolder[] = [];
  for (const f of Array.isArray(src.folders) ? src.folders.slice(0, WS_RECORDS_ORGANIZE_MOST) : []) {
    if (!isObj(f) || typeof f.id !== "string" || !ID.test(f.id) || (f.scope !== "team" && f.scope !== "personal") || typeof f.name !== "string") continue;
    const name = clipTrimmed(f.name, 80);
    if (name === "") continue;
    folders.push({ id: f.id, scope: f.scope, name });
  }
  const items: OrganizeItem[] = [];
  const keys = new Set<string>();
  for (const i of Array.isArray(src.items) ? src.items.slice(0, WS_RECORDS_ORGANIZE_MOST) : []) {
    if (!isObj(i) || typeof i.key !== "string" || i.key === "" || i.key.length > 256 || keys.has(i.key)) continue;
    if (typeof i.station !== "string" || !ID.test(i.station) || (i.targetKind !== "screen" && i.targetKind !== "terminal")) continue;
    keys.add(i.key);
    const item: OrganizeItem = { key: i.key, title: typeof i.title === "string" ? clipUnits(i.title, 160) : "", station: i.station, targetKind: i.targetKind };
    if (typeof i.stationName === "string") {
      const stationName = clipTrimmed(i.stationName, 80);
      if (stationName !== "") item.stationName = stationName;
    }
    if (typeof i.screen === "string") item.screen = clipUnits(i.screen, 128);
    if (typeof i.cwd === "string") item.cwd = clipUnits(i.cwd, 1024);
    items.push(item);
  }
  return { folders, items, lang: src.lang === "en" ? "en" : "zh" };
}

const folded = (s: string) => asciiLower(s.trim());
const lastPart = (path: string) => {
  const parts = path.split(/[\\/]+/).filter((p) => p !== "");
  return parts.length > 0 ? parts[parts.length - 1]! : "";
};

/// What a folder name says of an item: its station's name, its working directory's last part.
function namesOf(item: OrganizeItem): string[] {
  const out: string[] = [];
  if (item.stationName) out.push(folded(item.stationName));
  if (item.targetKind === "terminal" && item.cwd) {
    const base = folded(lastPart(item.cwd));
    if (base !== "") out.push(base);
  }
  return out;
}

/// The folder an item goes in by its name alone: one whose name is a name the item says.
function folderOf(item: OrganizeItem, folders: OrganizeFolder[]): OrganizeFolder | null {
  const names = namesOf(item);
  for (const f of folders) if (names.includes(folded(f.name))) return f;
  return null;
}

/// A plan made without a model: each item into a personal folder named as it (its station's name, or where its
/// terminal works), else into a new personal folder of its station; a team folder only ever said as an option beside.
/// The same input gives the same plan, on every station and every core.
export function organizeByRules(input: { folders: OrganizeFolder[]; items: OrganizeItem[]; lang: "zh" | "en" }): OrganizePlan {
  const personal = input.folders.filter((f) => f.scope === "personal");
  const team = input.folders.filter((f) => f.scope === "team");
  const plan: OrganizePlan = { newFolders: [], moves: [] };
  const left: OrganizeItem[] = [];
  for (const item of input.items) {
    const mine = folderOf(item, personal);
    const theirs = folderOf(item, team);
    if (mine !== null) plan.moves.push({ key: item.key, folderId: mine.id, ...(theirs !== null ? { teamFolderId: theirs.id } : {}) });
    else left.push(item);
  }
  // (the rest by station, in the order each station first came)
  const byStation = new Map<string, OrganizeItem[]>();
  for (const item of left) {
    const list = byStation.get(item.station);
    if (list === undefined) byStation.set(item.station, [item]);
    else list.push(item);
  }
  const en = input.lang === "en";
  for (const [station, items] of byStation) {
    // non-ui: the default name of a folder a plan proposes, kept as the folder's data once taken (both cores and stations say it alike)
    const label = items.find((i) => i.stationName)?.stationName ?? (en ? `Station ${station.slice(0, 6)}` : `机器 ${station.slice(0, 6)}`);
    const screens = items.every((i) => i.targetKind === "screen");
    const terminals = items.every((i) => i.targetKind === "terminal");
    // non-ui: as above
    const rawName = screens ? (en ? `${label} Desktops` : `${label} 桌面`) : terminals ? (en ? `${label} Terminals` : `${label} 终端`) : label;
    const name = clipTrimmed(rawName, 80);
    const same = personal.find((f) => folded(f.name) === folded(name) || folded(f.name) === folded(label));
    let tempId: string | null = null;
    if (same === undefined) {
      const had = plan.newFolders.find((f) => folded(f.name) === folded(name));
      if (had !== undefined) tempId = had.tempId;
      else {
        tempId = `new-${plan.newFolders.length + 1}`;
        plan.newFolders.push({ tempId, scope: "personal", name });
      }
    }
    for (const item of items) {
      const theirs = folderOf(item, team);
      plan.moves.push({ key: item.key, ...(same !== undefined ? { folderId: same.id } : { newFolderTempId: tempId! }), ...(theirs !== null ? { teamFolderId: theirs.id } : {}) });
    }
  }
  return plan;
}

/// A plan another said (a model's, a station's), kept only as far as it holds: moves of items asked about, into
/// folders that are (personal ones, or new personal ones it makes), team folders only as options.
export function organizeCleaned(raw: unknown, input: { folders: OrganizeFolder[]; items: OrganizeItem[] }): OrganizePlan | null {
  if (!isObj(raw) || !Array.isArray(raw.newFolders) || !Array.isArray(raw.moves)) return null;
  const keys = new Set(input.items.map((i) => i.key));
  const personal = new Set(input.folders.filter((f) => f.scope === "personal").map((f) => f.id));
  const team = new Set(input.folders.filter((f) => f.scope === "team").map((f) => f.id));
  const plan: OrganizePlan = { newFolders: [], moves: [] };
  const temps = new Set<string>();
  for (const f of raw.newFolders.slice(0, WS_RECORDS_ORGANIZE_MOST)) {
    if (!isObj(f) || typeof f.tempId !== "string" || f.tempId === "" || f.tempId.length > 64 || temps.has(f.tempId)) continue;
    if (typeof f.name !== "string") continue;
    const name = clipTrimmed(f.name, 80);
    if (name === "") continue;
    temps.add(f.tempId);
    const folder: OrganizePlan["newFolders"][number] = { tempId: f.tempId, scope: "personal", name };
    if (typeof f.note === "string" && f.note !== "") folder.note = clipUnits(f.note, 1000);
    plan.newFolders.push(folder);
  }
  const moved = new Set<string>();
  for (const m of raw.moves) {
    if (!isObj(m) || typeof m.key !== "string" || !keys.has(m.key) || moved.has(m.key)) continue;
    const move: OrganizePlan["moves"][number] = { key: m.key };
    if (typeof m.folderId === "string" && personal.has(m.folderId)) move.folderId = m.folderId;
    else if (typeof m.newFolderTempId === "string" && temps.has(m.newFolderTempId)) move.newFolderTempId = m.newFolderTempId;
    if (typeof m.teamFolderId === "string" && team.has(m.teamFolderId)) move.teamFolderId = m.teamFolderId;
    else if (typeof m.folderId === "string" && team.has(m.folderId)) move.teamFolderId = m.folderId;
    if (move.folderId === undefined && move.newFolderTempId === undefined && move.teamFolderId === undefined) continue;
    moved.add(m.key);
    plan.moves.push(move);
  }
  return plan;
}
