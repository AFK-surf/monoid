// Pure `garden.chat.v1` record encoding, cursor/hash helpers, streaming `/raw` adopt folding,
// and segment framing for automatic Monoid Garden chat syncing.
// 1:1 parity with `monoid-garden-spec.pion` and `pion/station-host/host_upkeep/src/garden_chat_records.pion`.
import { createHash } from "node:crypto";
import type { ChatFileObject, PlaceChatFile } from "./chat-files.ts";

export const SEGMENT_TARGET_BYTES = 2 * 1024 * 1024;
export const MAX_RECORD_BYTES = 12 * 1024 * 1024;
export const OUTBOX_MAX_BYTES = 32 * 1024 * 1024;
export const RAW_ADOPT_MAX_BYTES = 24 * 1024 * 1024;
export const TRUNCATED_SUFFIX = "...[truncated]";

export interface CursorWatermark {
  entry_n: number;
  letter_n: number;
  turn_at: number;
  turn_seq: number;
  turn_hist_ceiling: number;
  turn_hist_at: number;
  turn_hist_id: string;
  meta_hash: string;
  links_hash: string;
  meta_seq: number;
}

export interface EntryLike {
  n: number;
  kind?: string | null;
  target?: number | null;
  author_kind?: string | null;
  author?: string | null;
  text?: string | null;
  attachments?: string | null;
  card?: string | null;
  at?: number | null;
}

export interface LetterLike {
  n: number;
  author_kind?: string | null;
  author?: string | null;
  text?: string | null;
  attachments?: string | null;
  at?: number | null;
  letter?: string | null;
}

export interface TurnLike {
  id: string;
  session_key?: string | null;
  declared?: string | null;
  ended_at?: number | null;
  need?: string | null;
  wait_for?: string | null;
  detail?: string | null;
}

export interface ThreadMetaLike {
  ws?: string | null;
  surface?: string | null;
  channel?: string | null;
  thread_ts?: string | null;
  title?: string | null;
  auto_title?: string | null;
  project?: string | null;
  tags?: string | null;
  archived_at?: number | null;
  home?: string | null;
}

export interface WatchLike {
  id: string;
  participant_id: string;
  name?: string | null;
  kind?: string | null;
  started_at?: number | null;
}

export interface WatchRecord {
  id: string;
  participant_id: string;
  name: string;
  kind: "process" | "schedule";
  started_at: string;
}

export type SessionRef = readonly [runtime: string, id: string] | null;

export interface RawPage {
  ndjson: string;
  firstSeq: number;
  lastSeq: number;
  hasMore: boolean;
}

export interface AdoptAccumulator {
  entry_n: number;
  letter_n: number;
  turn_at: number;
  meta_hash: string;
  last_watches: unknown[] | null;
  last_seq: number;
  turn_sigs: Map<string, number>;
}

/** Canonical content signature of a declared agent status record for verified prefix adoption. */
export function turnStatusSig(atMs: number, authorId: string, statusKind: string, statusText: string): string {
  return sha256Hex(`${Math.trunc(atMs)}\0${authorId}\0${statusKind}\0${statusText}`);
}

/** Computes the canonical status signature of a local `turns` row (or `""` if not a declared status). */
export function turnRowStatusSig(row: TurnLike): string {
  const kind = statusKind(typeof row.declared === "string" ? row.declared : "");
  if (kind === "") return "";
  const rawText =
    typeof row.need === "string" && row.need !== ""
      ? row.need
      : typeof row.wait_for === "string" && row.wait_for !== ""
        ? row.wait_for
        : typeof row.detail === "string"
          ? row.detail
          : "";
  return turnStatusSig(Number(row.ended_at ?? 0), cleanOr(row.session_key, "agent"), kind, clean(rawText));
}

/** Strips NUL bytes so Garden never rejects a record due to a single bad row. */
export function clean(s: unknown): string {
  return typeof s === "string" ? s.replaceAll("\0", "") : "";
}

export function cleanOr(s: unknown, fallback: string): string {
  const c = clean(s);
  return c !== "" ? c : fallback;
}

/** Returns true for workspaces excluded from Garden chat sync (empty, handed, coming, retired). */
export function isSkippedWorkspace(ws: string): boolean {
  return (
    ws === "" ||
    ws.startsWith("handed:") ||
    ws.startsWith("coming:") ||
    ws.startsWith("retired:")
  );
}

/** SHA-256 hex digest helper. */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export const EMPTY_LINKS_HASH = sha256Hex("");

/** Deterministic target key matching Pion byte-for-byte. */
export function targetKeyOf(ws: string, origin: string, tenantSlug: string, handle: string): string {
  return sha256Hex(`${ws}\0${origin}\0${tenantSlug}\0${handle}`);
}

/** Deterministic segment Idempotency-Key matching Pion byte-for-byte. */
export function idempotencyKeyOf(
  address: string,
  payload: string,
  oldE: number,
  newE: number,
  oldL: number,
  newL: number,
  newTurnAt: number,
  nextMetaSeq: number,
): string {
  const digest = sha256Hex(`monoid-chat-v1:${address}:${payload}`);
  return `${digest}:e${oldE}-${newE}_l${oldL}-${newL}_t${newTurnAt}_m${nextMetaSeq}`;
}

export function emptyWatermark(): CursorWatermark {
  return {
    entry_n: 0,
    letter_n: 0,
    turn_at: 0,
    turn_seq: 0,
    turn_hist_ceiling: 0,
    turn_hist_at: 0,
    turn_hist_id: "",
    meta_hash: "",
    links_hash: "",
    meta_seq: 0,
  };
}

export function serializePendingState(state: CursorWatermark): string {
  return JSON.stringify({
    entry_n: state.entry_n,
    letter_n: state.letter_n,
    turn_at: state.turn_at,
    turn_seq: state.turn_seq,
    turn_hist_ceiling: state.turn_hist_ceiling,
    turn_hist_at: state.turn_hist_at,
    turn_hist_id: state.turn_hist_id,
    meta_hash: state.meta_hash,
    links_hash: state.links_hash,
    meta_seq: state.meta_seq,
  });
}

export function parsePendingState(raw: string): CursorWatermark | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    const numField = (k: string): number | null => {
      const v = o[k];
      return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
    };
    const strField = (k: string): string | null => (typeof o[k] === "string" ? (o[k] as string) : null);
    const entry_n = numField("entry_n");
    const letter_n = numField("letter_n");
    const turn_at = numField("turn_at");
    const turn_seq = numField("turn_seq");
    const turn_hist_ceiling = numField("turn_hist_ceiling") ?? 0;
    const turn_hist_at = numField("turn_hist_at") ?? 0;
    const turn_hist_id = strField("turn_hist_id") ?? "";
    const meta_hash = strField("meta_hash");
    const links_hash = strField("links_hash");
    const meta_seq = numField("meta_seq");
    if (
      entry_n === null ||
      letter_n === null ||
      turn_at === null ||
      turn_seq === null ||
      meta_hash === null ||
      links_hash === null ||
      meta_seq === null
    ) {
      return null;
    }
    return {
      entry_n,
      letter_n,
      turn_at,
      turn_seq,
      turn_hist_ceiling,
      turn_hist_at,
      turn_hist_id,
      meta_hash,
      links_hash,
      meta_seq,
    };
  } catch {
    return null;
  }
}

/** Formats epoch milliseconds as RFC3339 (`YYYY-MM-DDTHH:MM:SS.mmmZ`). Takes explicit ms (does not read clock). */
export function rfc3339Ms(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.trunc(ms) : 0;
  return new Date(safe).toISOString();
}

/** Parses an RFC3339 timestamp to epoch milliseconds. */
export function parseRfc3339Ms(raw: string): number | null {
  if (typeof raw !== "string" || raw === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/** Monoid Garden external chat ID for a station thread (drops `handed:` prefix). */
export function monoidChatId(workspace: string, surface: string, channel: string, threadTs: string): string {
  const ws = workspace.startsWith("handed:") ? workspace.slice(7) : workspace;
  return clean(`${ws}/${surface}/${channel}/${threadTs}`);
}

export function threadAddress(thread: ThreadMetaLike): string {
  return monoidChatId(
    typeof thread.ws === "string" ? thread.ws : "",
    typeof thread.surface === "string" ? thread.surface : "",
    typeof thread.channel === "string" ? thread.channel : "",
    typeof thread.thread_ts === "string" ? thread.thread_ts : "",
  );
}

export function authorKind(kind: string): string {
  switch (kind) {
    case "person":
      return "human";
    case "agent":
      return "agent";
    default:
      return "system";
  }
}

export function gardenRuntime(runtime: string): string {
  return runtime === "claude" ? "claude_code" : runtime;
}

export function statusKind(declared: string): string {
  switch (declared) {
    case "all_done":
    case "final":
      return "done";
    case "need_human":
    case "need_help":
      return "need_human";
    case "waiting":
      return "waiting";
    default:
      return "";
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseAttachments(raw: unknown, place?: PlaceChatFile): Array<{ name: string; size: number; uri: string; object?: ChatFileObject }> | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.map((item) => {
      const o = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const name = typeof o.name === "string" ? o.name : "";
      const path = typeof o.path === "string" ? o.path : "";
      const object = path !== "" ? (place?.(path, name) ?? null) : null;
      return {
        name,
        size: typeof o.size === "number" && Number.isFinite(o.size) ? Math.trunc(o.size) : 0,
        uri: `file://${path}`,
        ...(object !== null ? { object } : {}),
      };
    });
  } catch {
    return null;
  }
}

function sessionObject(session: SessionRef): { runtime: string; external_session_id: string } | undefined {
  if (session === null) return undefined;
  const rt = clean(session[0]);
  const id = clean(session[1]);
  if (rt === "" || id === "") return undefined;
  return { runtime: gardenRuntime(rt), external_session_id: id };
}

function safeNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0;
}

/** Encodes one `entries` row as 1 or 2 `garden.chat.v1` JSONL lines. */
export function monoidEntry(row: EntryLike, session: SessionRef, place?: PlaceChatFile): string[] {
  const out: string[] = [];
  const isEdit = row.kind === "edit";
  const kind = cleanOr(row.author_kind, "station");
  const rec: Record<string, unknown> = {
    type: isEdit ? "edit" : "message",
    id: String(safeNum(row.n)),
    at: rfc3339Ms(safeNum(row.at)),
    author: { kind: authorKind(kind), id: cleanOr(row.author, kind) },
  };
  if (isEdit) {
    rec.target = String(safeNum(row.target));
    rec.text = typeof row.text === "string" ? row.text : null;
    // A platform's file fetched after its message was recorded comes as an edit; one with no files says nothing of them.
    const att = parseAttachments(row.attachments, place);
    if (att !== null && att.length > 0) rec.attachments = att;
  } else {
    rec.text = typeof row.text === "string" ? row.text : "";
    const att = parseAttachments(row.attachments, place);
    if (att !== null) rec.attachments = att;
    const card = parseJsonObject(row.card);
    if (card !== null && Array.isArray(card.options)) rec.options = card.options;
  }
  const sess = sessionObject(session);
  if (sess !== undefined) rec.session = sess;
  out.push(JSON.stringify(rec));
  if (kind === "person" && !isEdit) {
    out.push(JSON.stringify({ type: "meta", at: rfc3339Ms(safeNum(row.at)), status: { kind: "active" } }));
  }
  return out;
}

/** Encodes one `letters` row as a `garden.chat.v1` JSONL line (or empty string if malformed). */
export function monoidLetter(row: LetterLike, session: SessionRef, peer: string, place?: PlaceChatFile): string {
  const letter = parseJsonObject(row.letter);
  if (letter === null) return "";
  const way = letter.way === "in" ? "in" : "out";
  const kind = cleanOr(row.author_kind, "agent");
  const peerObj: Record<string, unknown> = { source: "monoid" };
  const cleanPeer = clean(peer);
  if (cleanPeer !== "") peerObj.external_chat_id = cleanPeer;
  const cleanTitle = clean(letter.title);
  if (cleanTitle !== "") peerObj.title = cleanTitle;
  const rec: Record<string, unknown> = {
    type: "message",
    id: `letter:${safeNum(row.n)}`,
    at: rfc3339Ms(safeNum(row.at)),
    author: { kind: authorKind(kind), id: cleanOr(row.author, kind) },
    text: typeof row.text === "string" ? row.text : "",
    via: { kind: "letter", way, peer: peerObj },
  };
  const att = parseAttachments(row.attachments, place);
  if (att !== null) rec.attachments = att;
  const sess = sessionObject(session);
  if (sess !== undefined) rec.session = sess;
  return JSON.stringify(rec);
}

/** Encodes one declared ended `turns` row as a `garden.chat.v1` meta status line (or empty string). */
export function monoidTurn(row: TurnLike, session: SessionRef): string {
  const kind = statusKind(typeof row.declared === "string" ? row.declared : "");
  if (kind === "") return "";
  const rawText =
    typeof row.need === "string" && row.need !== ""
      ? row.need
      : typeof row.wait_for === "string" && row.wait_for !== ""
        ? row.wait_for
        : typeof row.detail === "string"
          ? row.detail
          : "";
  const text = clean(rawText);
  const status: Record<string, unknown> = { kind };
  if (text !== "") status.text = text;
  const rec: Record<string, unknown> = {
    type: "meta",
    at: rfc3339Ms(safeNum(row.ended_at)),
    author: { kind: "agent", id: cleanOr(row.session_key, "agent") },
    status,
  };
  const sess = sessionObject(session);
  if (sess !== undefined) rec.session = sess;
  return JSON.stringify(rec);
}

/** Encodes active watch jobs in `garden.chat.v1` field order (input is already unique and ordered by `jobs.id`). */
export function encodeWatches(watches: readonly WatchLike[]): WatchRecord[] {
  const out: WatchRecord[] = [];
  for (const w of watches) {
    const id = clean(w.id);
    const participantId = clean(w.participant_id);
    if (id === "" || participantId === "") continue;
    out.push({
      id,
      participant_id: participantId,
      name: cleanOr(w.name, id),
      kind: w.kind === "schedule" ? "schedule" : "process",
      started_at: rfc3339Ms(safeNum(w.started_at)),
    });
  }
  return out;
}

function buildMetaLine(thread: ThreadMetaLike, parent: string, encodedWatches?: readonly WatchRecord[], pageBase = ""): string {
  const manualTitle = clean(thread.title);
  const title = manualTitle !== "" ? manualTitle : clean(thread.auto_title);
  const labels: string[] = [];
  const project = clean(thread.project);
  if (project !== "") labels.push(`project:${project}`);
  if (typeof thread.tags === "string" && thread.tags !== "") {
    try {
      const parsed = JSON.parse(thread.tags) as unknown;
      if (Array.isArray(parsed)) {
        for (const t of parsed) {
          const tag = clean(t);
          if (tag !== "") labels.push(`tag:${tag}`);
        }
      }
    } catch {
      // Ignore malformed tags JSON so one row never blocks sync.
    }
  }
  if (safeNum(thread.archived_at) !== 0) labels.push("archived");
  const rec: Record<string, unknown> = {
    type: "meta",
    labels,
    title: title !== "" ? title : null,
  };
  const home = clean(thread.home);
  if (home !== "") {
    rec.key = home;
    if (pageBase !== "") rec.url = pageBase + encodeURIComponent(home);
  }
  const cleanParent = clean(parent);
  if (cleanParent !== "") rec.parent = { source: "monoid", external_chat_id: cleanParent };
  if (encodedWatches !== undefined) rec.watches = encodedWatches;
  return JSON.stringify(rec);
}

/** Encodes thread attributes (`title`, `labels`, `key`, its page's `url` under `pageBase` where there is one, `parent`, optional `watches`) as a `garden.chat.v1` meta line. */
export function monoidMeta(thread: ThreadMetaLike, parent: string, watches?: readonly WatchLike[], pageBase = ""): string {
  return buildMetaLine(thread, parent, watches !== undefined ? encodeWatches(watches) : undefined, pageBase);
}

/**
 * Builds the wire `meta` line (always carrying `watches` at the end, including `[]` when empty)
 * and its canonical semantic hash (identical to pre-watches `monoidMeta(thread, parent)` when
 * `watches` is empty, so a chat without any is not uploaded again).
 */
export function monoidMetaWireAndHash(
  thread: ThreadMetaLike,
  parent: string,
  watches: readonly WatchLike[],
  maxRecordBytes = MAX_RECORD_BYTES,
  pageBase = "",
): { line: string; hash: string } {
  const encoded = encodeWatches(watches);
  const wireLine = boundRecordSize(buildMetaLine(thread, parent, encoded, pageBase), maxRecordBytes);
  const semanticLine =
    encoded.length > 0 ? wireLine : boundRecordSize(buildMetaLine(thread, parent, undefined, pageBase), maxRecordBytes);
  return { line: wireLine, hash: sha256Hex(semanticLine) };
}

/** Encodes one `(agent, runtime, id)` runtime session link as a `garden.chat.v1` link line. */
export function monoidLink(agent: string, runtime: string, id: string): string {
  const rt = clean(runtime);
  const extId = clean(id);
  if (rt === "" || extId === "") return "";
  return JSON.stringify({
    type: "link",
    session: { runtime: gardenRuntime(rt), external_session_id: extId },
    author: { kind: "agent", id: cleanOr(agent, "agent") },
  });
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/** Decodes `%XX` escapes in a letter peer link's final path segment. */
export function percentDecoded(s: string): string {
  const bytes = Buffer.from(s, "utf8");
  const out = Buffer.allocUnsafe(bytes.length);
  let n = 0;
  let i = 0;
  while (i < bytes.length) {
    const c = bytes[i]!;
    if (c === 37 && i + 2 < bytes.length && hexVal(bytes[i + 1]!) >= 0 && hexVal(bytes[i + 2]!) >= 0) {
      out[n++] = hexVal(bytes[i + 1]!) * 16 + hexVal(bytes[i + 2]!);
      i += 3;
    } else {
      out[n++] = c;
      i += 1;
    }
  }
  return out.subarray(0, n).toString("utf8");
}

/**
 * The longest start of `text` of at most `maxUtf8` bytes, and `maxJson` bytes within a JSON string, that parts no
 * character. One pass: a length searched for over a text of 12 MB held the thread for seconds.
 */
function longestStart(text: string, maxUtf8: number, maxJson: number): string {
  let utf8 = 0;
  let json = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    const high = code >= 0xd800 && code <= 0xdbff;
    const next = high ? text.charCodeAt(i + 1) : 0;
    const pair = next >= 0xdc00 && next <= 0xdfff;
    if (pair) {
      utf8 += 4;
      json += 4;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // (half a character alone: U+FFFD in UTF-8, `\udXXX` in JSON)
      utf8 += 3;
      json += 6;
    } else if (code < 0x80) {
      utf8 += 1;
      if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) json += 2;
      else json += code < 0x20 ? 6 : 1;
    } else {
      const bytes = code < 0x800 ? 2 : 3;
      utf8 += bytes;
      json += bytes;
    }
    if (utf8 > maxUtf8 || json > maxJson) break;
    i += pair ? 2 : 1;
    // (one half alone may end it where another begins after it: records cut before are cut alike)
    if (pair || !high || (next >= 0xd800 && next <= 0xdbff)) end = i;
  }
  return text.slice(0, end);
}

/** Ensures a serialized JSONL line fits within `maxBytes` (default 12 MiB) via UTF-8-safe truncation. */
export function boundRecordSize(line: string, maxBytes = MAX_RECORD_BYTES): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return line;
    obj = parsed as Record<string, unknown>;
  } catch {
    return line;
  }
  const shrink = (original: string, set: (v: string) => void): string | null => {
    set(TRUNCATED_SUFFIX);
    const room = maxBytes - Buffer.byteLength(JSON.stringify(obj), "utf8");
    if (room < 0) return null;
    const most = Buffer.byteLength(original, "utf8") - Buffer.byteLength(TRUNCATED_SUFFIX, "utf8");
    set(`${longestStart(original, most, room)}${TRUNCATED_SUFFIX}`);
    return JSON.stringify(obj);
  };
  if (typeof obj.text === "string") {
    const fitted = shrink(obj.text, (v) => { obj.text = v; });
    if (fitted !== null) return fitted;
  }
  if (obj.status !== null && typeof obj.status === "object" && !Array.isArray(obj.status)) {
    const st = obj.status as Record<string, unknown>;
    if (typeof st.text === "string") {
      const fitted = shrink(st.text, (v) => { st.text = v; });
      if (fitted !== null) return fitted;
    }
  }
  delete obj.attachments;
  delete obj.options;
  if (typeof obj.text === "string") obj.text = TRUNCATED_SUFFIX;
  const fallback = JSON.stringify(obj);
  if (Buffer.byteLength(fallback, "utf8") <= maxBytes) return fallback;
  return JSON.stringify({
    type: typeof obj.type === "string" ? obj.type : "message",
    ...(typeof obj.id === "string" ? { id: obj.id } : {}),
    ...(typeof obj.at === "string" ? { at: obj.at } : {}),
    ...(obj.author !== undefined ? { author: obj.author } : {}),
    text: TRUNCATED_SUFFIX,
  });
}

/** Frames JSONL record strings into NDJSON payloads capped at `targetBytes` (default 2 MiB). */
export function frameSegments(
  lines: readonly string[],
  targetBytes = SEGMENT_TARGET_BYTES,
  maxRecordBytes = MAX_RECORD_BYTES,
): string[] {
  const chunks: string[] = [];
  let parts: string[] = [];
  let bytes = 0;
  for (const raw of lines) {
    if (raw === "") continue;
    const line = boundRecordSize(raw, maxRecordBytes);
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (parts.length > 0 && bytes + lineBytes > targetBytes) {
      chunks.push(`${parts.join("\n")}\n`);
      parts = [];
      bytes = 0;
    }
    parts.push(line);
    bytes += lineBytes;
    if (bytes >= targetBytes) {
      chunks.push(`${parts.join("\n")}\n`);
      parts = [];
      bytes = 0;
    }
  }
  if (parts.length > 0) chunks.push(`${parts.join("\n")}\n`);
  return chunks;
}

/**
 * Parses a real Monoid Garden JSON `/api/v1/chats/{id}/raw` page response:
 * `{"encoding":"utf-8"|"base64","raw":"<ndjson>","first_seq":<int|null>,"last_seq":<int|null>,"has_more":<bool>}`.
 */
export function parseRawPageJson(body: string): RawPage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.raw !== "string") return null;
  const encoding = typeof o.encoding === "string" ? o.encoding : "utf-8";
  let ndjson: string;
  if (encoding === "base64") {
    ndjson = Buffer.from(o.raw, "base64").toString("utf8");
  } else if (encoding === "utf-8" || encoding === "utf8") {
    ndjson = o.raw;
  } else {
    return null;
  }
  const firstSeq = typeof o.first_seq === "number" && Number.isFinite(o.first_seq) ? Math.trunc(o.first_seq) : 0;
  const lastSeq = typeof o.last_seq === "number" && Number.isFinite(o.last_seq) ? Math.trunc(o.last_seq) : 0;
  const hasMore = o.has_more === true;
  return { ndjson, firstSeq, lastSeq, hasMore };
}

/** Creates a streaming adopt accumulator that folds NDJSON pages without retaining raw history. */
export function createAdoptState(): AdoptAccumulator {
  return { entry_n: 0, letter_n: 0, turn_at: 0, meta_hash: "", last_watches: null, last_seq: 0, turn_sigs: new Map() };
}

function isThreadMetaObj(rec: Record<string, unknown>): boolean {
  return "title" in rec || "labels" in rec || "key" in rec || "parent" in rec;
}

/** Folds one NDJSON page into the streaming adopt accumulator (1:1 with Pion `garden_adopt_fold_lines`). */
export function foldAdoptNdjson(acc: AdoptAccumulator, ndjson: string, pageLastSeq = 0): void {
  if (pageLastSeq > acc.last_seq) acc.last_seq = pageLastSeq;
  if (ndjson === "") return;
  for (const rawLine of ndjson.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    let rec: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = rec.type;
    if (type === "message" || type === "edit") {
      if (typeof rec.id === "string") {
        if (rec.id.startsWith("letter:")) {
          const n = Number(rec.id.slice(7));
          if (Number.isInteger(n) && n > acc.letter_n) acc.letter_n = n;
        } else if (/^\d+$/.test(rec.id)) {
          const n = Number(rec.id);
          if (Number.isInteger(n) && n > acc.entry_n) acc.entry_n = n;
        }
      }
    } else if (type === "meta") {
      if (rec.status !== null && typeof rec.status === "object" && !Array.isArray(rec.status)) {
        const statusObj = rec.status as Record<string, unknown>;
        const sk = statusObj.kind;
        const author = rec.author as Record<string, unknown> | undefined;
        if (
          author?.kind === "agent" &&
          (sk === "done" || sk === "need_human" || sk === "waiting") &&
          typeof rec.at === "string"
        ) {
          const ms = parseRfc3339Ms(rec.at);
          if (ms !== null) {
            if (ms > acc.turn_at) acc.turn_at = ms;
            const authorId = cleanOr(author.id, "agent");
            const statusText = clean(statusObj.text);
            const sig = turnStatusSig(ms, authorId, sk, statusText);
            acc.turn_sigs.set(sig, (acc.turn_sigs.get(sig) ?? 0) + 1);
          }
        }
      }
      const hasWatches = Object.prototype.hasOwnProperty.call(rec, "watches");
      if (hasWatches) {
        const w = rec.watches;
        acc.last_watches = Array.isArray(w) && w.length > 0 ? w : null;
      }
      if (isThreadMetaObj(rec)) {
        if (hasWatches && acc.last_watches === null) {
          const copy: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(rec)) {
            if (k !== "watches") copy[k] = v;
          }
          acc.meta_hash = sha256Hex(JSON.stringify(copy));
        } else if (!hasWatches && acc.last_watches !== null) {
          acc.meta_hash = sha256Hex(JSON.stringify({ ...rec, watches: acc.last_watches }));
        } else {
          acc.meta_hash = sha256Hex(JSON.stringify(rec));
        }
      } else if (hasWatches) {
        acc.meta_hash = "";
      }
    }
  }
}

/** Finalizes the streaming adopt accumulator into a `CursorWatermark`, using remote segment sequence as `meta_seq`. */
export function finalizeAdoptState(acc: AdoptAccumulator, segCount = 0): CursorWatermark {
  return {
    entry_n: acc.entry_n,
    letter_n: acc.letter_n,
    turn_at: acc.turn_at,
    turn_seq: 0,
    turn_hist_ceiling: 0,
    turn_hist_at: 0,
    turn_hist_id: "",
    meta_hash: acc.meta_hash,
    links_hash: "",
    meta_seq: Math.max(segCount, acc.last_seq),
  };
}
