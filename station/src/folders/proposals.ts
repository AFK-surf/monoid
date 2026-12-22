// In-chat approval proposals for organizing a member's personal folders (`folders_organize`).
// Personal folders remain strictly owned by the person: an agent can read only the chat starter's own folders
// and local pins (`action: "list"`), propose a structured reorganization (`action: "propose"`) that posts a
// system approval card assigned to that person, and once the person approves in the app, client-core fetches the
// authoritative plan from `GET /folders/proposals/:id/check`, applies folder changes & cross-station pins using
// the member's own credential, and settles the proposal via `POST /folders/proposals/:id/decide`.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Clock } from "effect";
import { folderId, folderName, userFoldersOf, type FolderRecord, type UserFoldersDoc } from "../../../shared/folder-records.ts";
import { SHARED_FOLDERS_SUB, SHARED_FOLDER_VIEWER } from "../../../shared/workspace-settings.ts";
import { Fibers } from "../ops/fibers.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { CodedRefusal } from "../ops/notice-code.ts";
import { postCard, type CardHub } from "../sessions/card-place.ts";
import type { Hub } from "../sessions/hub.ts";
import { INTERNAL_CONNECT } from "../sessions/internal.ts";
import { ensureConversationChat } from "../sessions/lifecycle.ts";
import { starterOf } from "../sessions/starter.ts";
import type { PartCards } from "../sessions/system-cards.ts";
import type { CardOutcomeSaver } from "../store/card-outbox.ts";
import { STILLFAIL_SURFACE, type SessionThread } from "../store/store.ts";

export type FolderProposalStatus = "pending" | "approved" | "denied" | "expired" | "withdrawn";

export type FolderCreateOp = { name: string; prompt?: string; icon?: string };
export type FolderUpdateOp = { id: string; name?: string; prompt?: string; icon?: string };
export type FolderMoveOp = { station: string; session: string; pinned: boolean; folder: string; title?: string };

export type FolderOrganizePlan = {
  create: FolderCreateOp[];
  update: FolderUpdateOp[];
  delete: string[];
  moves: FolderMoveOp[];
};

export type FolderProposalStats = {
  created?: number;
  updated?: number;
  deleted?: number;
  applied?: number;
  skipped?: number;
  failed?: number;
};

export type FolderProposal = {
  id: string;
  ws: string;
  session: string;
  person: string;
  reason: string;
  plan: FolderOrganizePlan;
  planJson: string;
  status: FolderProposalStatus;
  by: string;
  thread: number | null;
  cardTs: string | null;
  at: number;
  decidedAt: number | null;
};

export type FolderProposalCheckResult =
  | { ok: true; proposal: FolderProposal }
  | { ok: false; status: number; message: string; code: string };

const SCHEMA = `CREATE TABLE IF NOT EXISTS folder_organize_proposals (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  session TEXT NOT NULL,
  person TEXT NOT NULL,
  reason TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  status TEXT NOT NULL,
  by TEXT NOT NULL DEFAULT '',
  thread INTEGER,
  card_ts TEXT,
  at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS folder_organize_proposals_by_session ON folder_organize_proposals (session, status);
CREATE INDEX IF NOT EXISTS folder_organize_proposals_by_status_at ON folder_organize_proposals (status, at);`;

const PENDING_SECS = 86400;
const DUE_PAGE = 64;
const DUE_RETRY_MS = 60_000;
const REASON_MAX = 400;
const CREATE_MAX = 20;
const UPDATE_MAX = 50;
const DELETE_MAX = 50;
const MOVES_MAX = 200;
const PROMPT_MAX = 4000;
const ICON_MAX = 64;
const SESSION_MAX = 200;
const STATION_MAX = 128;
const TITLE_MAX = 80;
const PLAN_BYTES_MAX = 48 * 1024;
const PREVIEW_MAX = 8;
const LIST_PINS_MAX = 500;

export class Refused extends CodedRefusal {}

type Row = {
  id: string;
  ws: string;
  session: string;
  person: string;
  reason: string;
  plan_json: string;
  status: string;
  by: string;
  thread: number | null;
  card_ts: string | null;
  at: number;
  decided_at: number | null;
};

const toProposal = (row: Row): FolderProposal => {
  let plan: FolderOrganizePlan = { create: [], update: [], delete: [], moves: [] };
  try {
    const parsed = JSON.parse(row.plan_json) as Partial<FolderOrganizePlan>;
    plan = {
      create: Array.isArray(parsed.create) ? parsed.create : [],
      update: Array.isArray(parsed.update) ? parsed.update : [],
      delete: Array.isArray(parsed.delete) ? parsed.delete : [],
      moves: Array.isArray(parsed.moves) ? parsed.moves : [],
    };
  } catch {
    // Keep empty plan fallback if a corrupted row is inspected.
  }
  return {
    id: row.id,
    ws: row.ws,
    session: row.session,
    person: row.person,
    reason: row.reason,
    plan,
    planJson: row.plan_json,
    status: row.status as FolderProposalStatus,
    by: row.by,
    thread: row.thread,
    cardTs: row.card_ts,
    at: Number(row.at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
  };
};

export type FolderProposalsDeps = {
  db: DatabaseSync;
  cardOutcomes?: CardOutcomeSaver;
  hub: CardHub & {
    internal?: unknown;
    nextTs?: () => string;
    store: CardHub["store"] & {
      getSession(key: string): { archivedAt?: number | null; createdBy?: string | null; ws: string | null; workspace?: string | null } | null;
      starter(session: string): string | null;
      sessionCreatorSub?(key: string): string | null;
      lookupCreatorSubByEmail?(email: string): { kind: "unique"; sub: string } | { kind: "none" } | { kind: "ambiguous" };
      userFolders?(ws: string, sub: string): UserFoldersDoc;
      latestThread(session: string): SessionThread | null;
      latestThreadIfReady?(session: string): SessionThread | null | undefined;
      sessionThreadById(session: string, thread: number): SessionThread | null;
      homeChat?(session: string): { id: number; hiddenAt?: number | null } | null;
      manuallyArchived?(thread: number): boolean;
      joinThread?(thread: number, session: string, connect: string): void;
      withdrawCard(agent: string, thread: number, ts: string): boolean;
      restateCard(agent: string, thread: number, ts: string, card: (was: any) => any): boolean;
      subscribe(f: (c: { type: string; key?: string; id?: number; ws?: string | null }) => void): void;
    };
    prepareLatestThreads?: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null;
    shared(thread: number, n: number, session: string, text: string): void;
    notify(session: string, text: string): void;
    memberEmailOf?(session: string): string | null;
    clock?: Clock.Clock;
    systemCards?: PartCards;
  };
  selfId?(): string;
  homeWs?(): string | null;
  now(): number;
  id?(): string;
};

const hasControl = (s: string): boolean => /[\0-\x1f\x7f]/.test(s);

const clip = (s: string, max: number): string => {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max - 1).join("") + "…";
};

function cleanReason(raw: unknown): string {
  if (typeof raw !== "string") throw new Refused("reason is required (say why you are proposing this folder reorganization)");
  const s = raw.trim();
  if (s === "") throw new Refused("reason is required (say why you are proposing this folder reorganization)");
  if ([...s].length > REASON_MAX) throw new Refused(`reason is too long (at most ${REASON_MAX} characters)`);
  return s;
}

function cleanIcon(raw: unknown, allowEmpty: boolean): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Refused("icon must be a string");
  const icon = raw.trim();
  if (icon === "") return allowEmpty ? "" : undefined;
  if (icon.length > ICON_MAX || /\p{Cc}|^(data|https?):/iu.test(icon)) {
    throw new Refused("invalid folder icon");
  }
  if (icon.startsWith("glyph:") && !/^glyph:[a-zA-Z0-9-]+(:[a-z]+)?$/.test(icon)) {
    throw new Refused("invalid folder glyph icon");
  }
  return icon;
}

function cleanPrompt(raw: unknown, allowEmpty: boolean): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Refused("prompt must be a string");
  if (raw.length > PROMPT_MAX) throw new Refused(`prompt is too long (at most ${PROMPT_MAX} characters)`);
  if (raw === "" && !allowEmpty) return undefined;
  return raw;
}

export function validatePlan(raw: Record<string, unknown>, ws: string, selfId: string): FolderOrganizePlan {
  const create: FolderCreateOp[] = [];
  const createdNames = new Set<string>();
  if (raw.create !== undefined) {
    if (!Array.isArray(raw.create)) throw new Refused("create must be an array");
    if (raw.create.length > CREATE_MAX) throw new Refused(`at most ${CREATE_MAX} folders can be created in one proposal`);
    for (const item of raw.create) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Refused("each create item must be an object");
      const o = item as Record<string, unknown>;
      const name = typeof o.name === "string" ? o.name.trim() : "";
      if (!folderName(name)) throw new Refused("each created folder needs a valid name (1-80 characters, no commas or control characters)");
      const low = name.toLowerCase();
      if (createdNames.has(low)) throw new Refused(`duplicate created folder name "${name}"`);
      createdNames.add(low);
      const prompt = cleanPrompt(o.prompt, false);
      const icon = cleanIcon(o.icon, false);
      create.push({
        name,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(icon !== undefined ? { icon } : {}),
      });
    }
  }

  const update: FolderUpdateOp[] = [];
  const updatedIds = new Set<string>();
  if (raw.update !== undefined) {
    if (!Array.isArray(raw.update)) throw new Refused("update must be an array");
    if (raw.update.length > UPDATE_MAX) throw new Refused(`at most ${UPDATE_MAX} folders can be updated in one proposal`);
    for (const item of raw.update) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Refused("each update item must be an object");
      const o = item as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id.trim() : "";
      if (!folderId(id)) throw new Refused("each update item needs a valid folder id");
      if (updatedIds.has(id)) throw new Refused(`duplicate updated folder id "${id}"`);
      updatedIds.add(id);
      let name: string | undefined;
      if (o.name !== undefined) {
        if (typeof o.name !== "string") throw new Refused("updated folder name must be a string");
        const trimmed = o.name.trim();
        if (!folderName(trimmed)) throw new Refused("updated folder name must be 1-80 characters with no commas or control characters");
        name = trimmed;
      }
      const prompt = cleanPrompt(o.prompt, true);
      const icon = cleanIcon(o.icon, true);
      if (name === undefined && prompt === undefined && icon === undefined) {
        throw new Refused(`update for folder "${id}" must change at least one of name, prompt, or icon`);
      }
      update.push({
        id,
        ...(name !== undefined ? { name } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(icon !== undefined ? { icon } : {}),
      });
    }
  }

  const del: string[] = [];
  const deletedIds = new Set<string>();
  if (raw.delete !== undefined) {
    if (!Array.isArray(raw.delete)) throw new Refused("delete must be an array of folder ids");
    if (raw.delete.length > DELETE_MAX) throw new Refused(`at most ${DELETE_MAX} folders can be deleted in one proposal`);
    for (const item of raw.delete) {
      const id = typeof item === "string" ? item.trim() : "";
      if (!folderId(id)) throw new Refused("each deleted folder must be a valid folder id");
      if (updatedIds.has(id)) throw new Refused(`folder "${id}" cannot be both updated and deleted`);
      if (!deletedIds.has(id)) {
        deletedIds.add(id);
        del.push(id);
      }
    }
  }

  const moves: FolderMoveOp[] = [];
  if (raw.moves !== undefined) {
    if (!Array.isArray(raw.moves)) throw new Refused("moves must be an array");
    if (raw.moves.length > MOVES_MAX) throw new Refused(`at most ${MOVES_MAX} chat moves can be proposed at once`);
    for (const item of raw.moves) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Refused("each move item must be an object");
      const o = item as Record<string, unknown>;
      const session = typeof o.session === "string" ? o.session.trim() : "";
      if (session === "" || session.length > SESSION_MAX || hasControl(session)) {
        throw new Refused("each move item needs a valid session key");
      }
      const rawStation = typeof o.station === "string" ? o.station.trim() : "";
      let station: string;
      if (rawStation === "") {
        if (selfId === "") throw new Refused("station is required for moves when this station has no station id");
        station = `${ws}/${selfId}`;
      } else if (rawStation.includes("/")) {
        const slash = rawStation.indexOf("/");
        const mWs = rawStation.slice(0, slash);
        const mSid = rawStation.slice(slash + 1);
        if (mWs !== ws || mSid === "" || mSid.includes("/") || rawStation.length > STATION_MAX || hasControl(rawStation)) {
          throw new Refused(`move station "${rawStation}" must belong to this workspace`);
        }
        station = rawStation;
      } else {
        if (rawStation.length > STATION_MAX || hasControl(rawStation)) {
          throw new Refused(`invalid move station "${rawStation}"`);
        }
        station = `${ws}/${rawStation}`;
      }
      if (o.pinned !== undefined && typeof o.pinned !== "boolean") {
        throw new Refused("move pinned must be a boolean");
      }
      const pinned = o.pinned !== false;
      let folder = "";
      if (o.folder !== undefined && o.folder !== null) {
        if (typeof o.folder !== "string") throw new Refused("move folder must be a string");
        folder = o.folder.trim();
        if (folder.length > TITLE_MAX || hasControl(folder)) throw new Refused("invalid move folder target");
      }
      if (!pinned) folder = "";
      let title: string | undefined;
      if (typeof o.title === "string") {
        const cleaned = o.title.replace(/[\0-\x1f\x7f]/g, " ").trim();
        if (cleaned !== "") title = clip(cleaned, TITLE_MAX);
      }
      moves.push({
        station,
        session,
        pinned,
        folder,
        ...(title !== undefined ? { title } : {}),
      });
    }
  }

  if (create.length === 0 && update.length === 0 && del.length === 0 && moves.length === 0) {
    throw new Refused("proposal must include at least one folder create, update, delete, or chat move");
  }
  const plan: FolderOrganizePlan = { create, update, delete: del, moves };
  if (Buffer.byteLength(JSON.stringify(plan)) > PLAN_BYTES_MAX) {
    throw new Refused("folder organization proposal is too large (at most 48 KiB)");
  }
  return plan;
}

export function pendingSaid(r: FolderProposal, existing = false): string {
  return JSON.stringify({
    request: r.id,
    status: "pending",
    ...(existing ? { existing: true } : {}),
    person: r.person,
    reason: r.reason,
    summary: {
      createCount: r.plan.create.length,
      updateCount: r.plan.update.length,
      deleteCount: r.plan.delete.length,
      moveCount: r.plan.moves.length,
    },
    hint: existing
      ? "An identical folder organization proposal card is already pending. End your turn with kind=need_human to wait for approval, or cancel it first."
      : `Approval card posted for ${r.person}. End your turn with kind=need_human so they can review and apply the folder changes in the still.fail app.`,
  });
}

export function approvedNotice(r: FolderProposal, stats: FolderProposalStats): string {
  const by = r.by ? ` by ${r.by}` : "";
  const parts: string[] = [];
  if ((stats.created ?? 0) > 0) parts.push(`created ${stats.created} folder(s)`);
  if ((stats.updated ?? 0) > 0) parts.push(`updated ${stats.updated} folder(s)`);
  if ((stats.deleted ?? 0) > 0) parts.push(`deleted ${stats.deleted} folder(s)`);
  if ((stats.applied ?? 0) > 0) parts.push(`updated ${stats.applied} pin(s)`);
  if ((stats.skipped ?? 0) > 0) parts.push(`skipped ${stats.skipped}`);
  if ((stats.failed ?? 0) > 0) parts.push(`failed ${stats.failed}`);
  const detail = parts.length > 0 ? `: ${parts.join(", ")}.` : ".";
  return `Folder organization proposal ${r.id} was approved${by}${detail}`;
}

export function deniedNotice(r: FolderProposal): string {
  const by = r.by ? ` by ${r.by}` : "";
  return `Folder organization proposal ${r.id} was denied${by}. Do not re-propose the same reorganization unless asked.`;
}

export function expiredNotice(r: FolderProposal): string {
  return `Folder organization proposal ${r.id} expired after 24 hours without a decision. Propose again only if it is still needed.`;
}

export class FolderOrganizeProposals {
  readonly #d: FolderProposalsDeps;
  readonly #fibers: Fibers | null;
  #due: { at: number; cancel: () => void } | null = null;
  #sweeping = false;

  constructor(d: FolderProposalsDeps) {
    this.#d = d;
    d.db.exec(SCHEMA);
    d.hub.store.subscribe((c) => {
      if ((c.type === "sessionRemoved" || c.type === "session") && typeof c.key === "string" && this.#gone(c.key)) {
        for (const r of this.#pendingOf(c.key)) {
          this.#settle(r, "withdrawn", "", false);
        }
      }
    });
    this.#fibers = d.hub.clock === undefined ? null : new Fibers("folder organize proposals", d.hub.clock);
    d.hub.systemCards?.holds("folderOrganize", (card) => {
      const r = this.get(card.request.id);
      return r !== null && r.status === "pending";
    });
    if (d.hub.systemCards) d.hub.systemCards.onStart(() => this.#letGo());
    else this.#arm();
  }

  async close(): Promise<void> {
    this.#due = null;
    await this.#fibers?.close();
  }

  #secs(): number {
    return Math.floor(this.#d.now() / 1000);
  }

  #gone(session: string): boolean {
    const row = this.#d.hub.store.getSession(session);
    return row === null || row.archivedAt != null;
  }

  #save(r: FolderProposal): void {
    this.#d.db
      .prepare(
        `INSERT INTO folder_organize_proposals (id, ws, session, person, reason, plan_json, status, by, thread, card_ts, at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, by = excluded.by, thread = excluded.thread, card_ts = excluded.card_ts, decided_at = excluded.decided_at`,
      )
      .run(r.id, r.ws, r.session, r.person, r.reason, r.planJson, r.status, r.by, r.thread, r.cardTs, r.at, r.decidedAt);
  }

  get(id: string): FolderProposal | null {
    const row = this.#d.db.prepare("SELECT * FROM folder_organize_proposals WHERE id = ?").get(id) as Row | undefined;
    return row === undefined ? null : toProposal(row);
  }

  #pendingOf(session: string): FolderProposal[] {
    const rows = this.#d.db.prepare("SELECT * FROM folder_organize_proposals WHERE session = ? AND status = 'pending'").all(session) as Row[];
    return rows.map(toProposal);
  }

  #arm(retry = 0): void {
    if (this.#fibers === null || this.#sweeping || this.#d.hub.systemCards?.started === false) return;
    const row = this.#d.db.prepare("SELECT at FROM folder_organize_proposals WHERE status = 'pending' ORDER BY at LIMIT 1").get() as { at: number } | undefined;
    const at = row === undefined ? null : Math.max((Number(row.at) + PENDING_SECS) * 1000, this.#d.now() + retry);
    if (this.#due !== null && this.#due.at === at) return;
    this.#due?.cancel();
    this.#due = null;
    if (at === null) return;
    const cancel = this.#fibers.after(at - this.#d.now(), () => {
      this.#due = null;
      this.#letGo();
    });
    this.#due = { at, cancel };
  }

  #letGo(): void {
    let failed = false;
    this.#sweeping = true;
    try {
      for (;;) {
        const rows = this.#d.db
          .prepare("SELECT * FROM folder_organize_proposals WHERE status = 'pending' AND at <= ? ORDER BY at LIMIT ?")
          .all(this.#secs() - PENDING_SECS, DUE_PAGE) as Row[];
        let gone = 0;
        for (const row of rows) {
          try {
            const r = toProposal(row);
            this.#settle(r, "expired", "", true);
            gone++;
          } catch {
            failed = true;
          }
        }
        if (rows.length < DUE_PAGE || gone === 0) break;
      }
    } finally {
      this.#sweeping = false;
    }
    this.#arm(failed ? DUE_RETRY_MS : 0);
  }

  #live(r: FolderProposal): boolean {
    if (r.status !== "pending") return false;
    if (this.#secs() - r.at >= PENDING_SECS) {
      this.#settle(r, "expired", "", true);
      return false;
    }
    return true;
  }

  #resolveSub(session: string, email: string): string | null {
    const bySession = this.#d.hub.store.sessionCreatorSub?.(session) ?? null;
    if (bySession && bySession !== "") return bySession;
    if (email !== "") {
      const byEmail = this.#d.hub.store.lookupCreatorSubByEmail?.(email);
      if (byEmail?.kind === "unique") return byEmail.sub;
    }
    return null;
  }

  #isSharedFolders(ws: string): boolean {
    if (!ws) return false;
    try {
      const row = this.#d.db.prepare("SELECT json FROM workspace_settings WHERE ws = ?").get(ws) as { json?: string } | undefined;
      return typeof row?.json === "string" && JSON.parse(row.json)?.sharedFolders === true;
    } catch {
      return false;
    }
  }

  #readFolders(ws: string, sub: string | null): Map<string, FolderRecord> {
    const out = new Map<string, FolderRecord>();
    const ownerSub = this.#isSharedFolders(ws) ? SHARED_FOLDERS_SUB : sub;
    if (!ownerSub) return out;
    let doc: UserFoldersDoc = { folders: {} };
    try {
      if (this.#d.hub.store.userFolders) {
        doc = this.#d.hub.store.userFolders(ws, ownerSub);
      } else {
        const row = this.#d.db.prepare("SELECT json FROM user_folders WHERE ws = ? AND sub = ?").get(ws, ownerSub) as { json: string } | undefined;
        if (row) doc = userFoldersOf(JSON.parse(row.json));
      }
    } catch {
      return out;
    }
    for (const [id, rec] of Object.entries(doc.folders)) {
      if (!("gone" in rec) && "name" in rec) out.set(id, rec);
    }
    return out;
  }

  #localTitle(session: string): string {
    try {
      const row = this.#d.db
        .prepare(
          `SELECT COALESCE(NULLIF(t.title, ''), NULLIF(t.auto_title, ''), NULLIF(s.title, ''), '') AS label
           FROM sessions s
           LEFT JOIN thread_sessions ts ON ts.session = s.key
           LEFT JOIN threads t ON t.id = ts.thread
           WHERE s.key = ?1 OR s.conv = ?1
           ORDER BY ts.thread DESC LIMIT 1`,
        )
        .get(session) as { label?: string } | undefined;
      return typeof row?.label === "string" ? row.label.trim() : "";
    } catch {
      return "";
    }
  }

  /// Read-only inspection of the chat starter's personal folders and local pins on this station.
  /// Strictly scoped to the chat starter (never reads another workspace member's private folders).
  list(session: string, ws: string): string {
    if (this.#gone(session)) throw new Refused("this chat is archived or gone");
    const email = (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase();
    if (email === "") {
      throw new Refused("cannot determine the starter of this chat to read their personal folders");
    }
    const shared = this.#isSharedFolders(ws);
    const sub = shared ? SHARED_FOLDERS_SUB : this.#resolveSub(session, email);
    const live = this.#readFolders(ws, sub);
    const folders = [...live.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({
        id: f.id,
        name: f.name,
        ...(f.prompt ? { prompt: f.prompt } : {}),
        ...(f.icon ? { icon: f.icon } : {}),
      }));
    const selfId = this.#d.selfId?.() ?? "";
    const home = this.#d.homeWs?.() === ws;
    let pins: { session: string; folder: string | null; title: string }[] = [];
    try {
      const rows = (shared
        ? this.#d.db
            .prepare(
              `SELECT p.session AS session,
                      CASE WHEN p.viewer = ?1 THEN p.folder ELSE NULL END AS folder,
                      COALESCE(NULLIF(t.title, ''), NULLIF(t.auto_title, ''), NULLIF(s.title, ''), '') AS title,
                      MAX(CASE WHEN lower(p.viewer) = ?2 AND (p.folder IS NULL OR p.folder = '') THEN 1 ELSE 0 END) AS personal_top
               FROM pins p
               JOIN sessions s ON (s.key = p.session AND (s.conv IS NULL OR s.conv = '')) OR (p.session != '' AND s.conv = p.session)
               LEFT JOIN thread_sessions ts ON ts.session = s.key
               LEFT JOIN threads t ON t.id = ts.thread
               WHERE ((p.viewer = ?1 AND p.folder IS NOT NULL AND p.folder != '') OR (lower(p.viewer) = ?2 AND (p.folder IS NULL OR p.folder = '')))
                 AND s.archived_at IS NULL AND (t.archived_at IS NULL OR t.id IS NULL)
                 AND (s.ws = ?3 OR (?4 AND s.ws IS NULL))
               GROUP BY p.session
               ORDER BY MAX(p.at) DESC
               LIMIT ?5`,
            )
            .all(SHARED_FOLDER_VIEWER, email, ws, home ? 1 : 0, LIST_PINS_MAX)
        : this.#d.db
            .prepare(
              `SELECT p.session AS session, p.folder AS folder,
                      COALESCE(NULLIF(t.title, ''), NULLIF(t.auto_title, ''), NULLIF(s.title, ''), '') AS title
               FROM pins p
               JOIN sessions s ON (s.key = p.session AND (s.conv IS NULL OR s.conv = '')) OR (p.session != '' AND s.conv = p.session)
               LEFT JOIN thread_sessions ts ON ts.session = s.key
               LEFT JOIN threads t ON t.id = ts.thread
               WHERE lower(p.viewer) = ?1 AND s.archived_at IS NULL AND (t.archived_at IS NULL OR t.id IS NULL)
                 AND (s.ws = ?2 OR (?3 AND s.ws IS NULL))
               GROUP BY p.session
               ORDER BY p.at DESC
               LIMIT ?4`,
            )
            .all(email, ws, home ? 1 : 0, LIST_PINS_MAX)) as { session: string; folder: string | null; title: string; personal_top?: number }[];
      pins = rows.map((r) => ({
        session: r.session,
        folder: r.personal_top === 1 ? null : (r.folder && r.folder !== "" ? r.folder : null),
        title: (r.title ?? "").trim(),
      }));
    } catch {
      pins = [];
    }
    return JSON.stringify({
      workspace: ws,
      ...(selfId ? { station: `${ws}/${selfId}` } : {}),
      person: email,
      ...(shared ? { sharedFolders: true } : {}),
      folders,
      pins,
      ...(!shared && sub === null ? { note: "No personal folder record is synced on this station for this account yet; folders may be empty until the app syncs." } : {}),
    });
  }

  #buildPreview(ws: string, session: string, person: string, plan: FolderOrganizePlan): {
    creates: string[];
    updates: string[];
    deletes: string[];
    moves: string[];
  } {
    const starter = (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase();
    const byEmail = this.#d.hub.store.lookupCreatorSubByEmail?.(person);
    const sub = starter !== "" && starter === person ? this.#resolveSub(session, person) : (byEmail?.kind === "unique" ? byEmail.sub : null);
    const live = this.#readFolders(ws, sub);
    const idToName = new Map<string, string>();
    for (const [id, rec] of live) idToName.set(id, rec.name);
    for (const u of plan.update) {
      if (u.name) idToName.set(u.id, u.name);
    }

    const creates = plan.create.slice(0, PREVIEW_MAX).map((c) => clip(c.name, 60));
    const updates = plan.update.slice(0, PREVIEW_MAX).map((u) => {
      const prev = live.get(u.id)?.name ?? u.id;
      if (u.name && u.name !== prev) return clip(`${prev} → ${u.name}`, 80);
      return clip(u.name ?? prev, 80);
    });
    const deletes = plan.delete.slice(0, PREVIEW_MAX).map((id) => clip(live.get(id)?.name ?? id, 60));
    const selfId = this.#d.selfId?.() ?? "";
    const selfAddr = selfId ? `${ws}/${selfId}` : "";
    const moves = plan.moves.slice(0, PREVIEW_MAX).map((m) => {
      const label = m.title || (selfAddr !== "" && m.station === selfAddr ? this.#localTitle(m.session) : "") || m.session;
      if (!m.pinned) return clip(`- ${label}`, 80);
      if (m.folder === "") return clip(`📌 ${label}`, 80);
      const target = idToName.get(m.folder) ?? m.folder;
      return clip(`${label} → ${target}`, 80);
    });
    return { creates, updates, deletes, moves };
  }

  async proposeWithStatus(
    session: string,
    ws: string,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ proposal: FolderProposal; existing: boolean }> {
    signal?.throwIfAborted();
    if (this.#gone(session)) throw new Refused("this chat is archived or gone");
    const reason = cleanReason(rawArgs.reason);
    const selfId = this.#d.selfId?.() ?? "";
    const plan = validatePlan(rawArgs, ws, selfId);
    const planJson = JSON.stringify(plan);

    const rawPerson = typeof rawArgs.person === "string" ? rawArgs.person.trim().toLowerCase() : "";
    const person = rawPerson || (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase();
    if (person === "") {
      throw new Refused("cannot determine which member owns these personal folders; pass person (email)");
    }

    for (const existing of this.#pendingOf(session)) {
      if (existing.person.toLowerCase() === person && existing.planJson === planJson && this.#live(existing)) {
        return { proposal: existing, existing: true };
      }
    }

    let thread: SessionThread | null;
    const prepare = this.#d.hub.prepareLatestThreads;
    const ready = this.#d.hub.store.latestThreadIfReady;
    if (prepare && ready) {
      if (ready.call(this.#d.hub.store, session) === undefined) {
        await prepare([session], signal);
        signal?.throwIfAborted();
        if (this.#gone(session)) throw new Refused("this chat is archived or gone");
        return this.proposeWithStatus(session, ws, rawArgs, signal);
      }
      thread = ready.call(this.#d.hub.store, session) ?? null;
    } else {
      thread = this.#d.hub.store.latestThread(session);
    }
    if (thread === null) throw new Refused("this session has no chat to ask in");

    const r: FolderProposal = {
      id: this.#d.id?.() ?? `fo_${randomBytes(12).toString("hex")}`,
      ws,
      session,
      person,
      reason,
      plan,
      planJson,
      status: "pending",
      by: "",
      thread: null,
      cardTs: null,
      at: this.#secs(),
      decidedAt: null,
    };
    this.#save(r);
    this.#arm();

    const preview = this.#buildPreview(ws, session, person, plan);
    const posted = await this.#post(session, thread, r, preview, signal);
    if (posted.ts !== null) {
      const current = this.get(r.id);
      if (current !== null && current.status === "pending") {
        current.thread = posted.thread;
        current.cardTs = posted.ts;
        this.#save(current);
        r.thread = posted.thread;
        r.cardTs = posted.ts;
      }
    }
    return { proposal: this.get(r.id) ?? r, existing: false };
  }

  cancel(session: string, id: string): string {
    const r = this.get(id);
    if (r === null || r.session !== session) throw new Refused(`no such folder organization proposal ${id}`);
    if (r.status !== "pending") throw new Refused(`folder organization proposal is already ${r.status}`);
    this.#settle(r, "withdrawn", "", false);
    return JSON.stringify({ request: r.id, status: "withdrawn" });
  }

  #checkDecision(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
  ): FolderProposalCheckResult {
    const r = this.get(id);
    if (r === null || r.ws !== workspace) {
      return { ok: false, status: 404, message: "no such folder organization proposal", code: "station.refused.foldersOrganize.gone" };
    }
    if (!this.#live(r)) {
      return { ok: false, status: 422, message: "folder organization proposal is no longer pending", code: "station.refused.foldersOrganize.gone" };
    }
    if (this.#gone(r.session)) {
      this.#settle(r, "withdrawn", "", false);
      return { ok: false, status: 422, message: "this chat is archived", code: "station.refused.foldersOrganize.gone" };
    }
    if (viewer.role === "viewer") {
      return { ok: false, status: 403, message: "viewers cannot decide folder organization proposals", code: "station.refused.foldersOrganize.viewersCannot" };
    }
    if (!viewer.sub) {
      return { ok: false, status: 403, message: "folders are a person's own", code: "station.refused.foldersOrganize.personRequired" };
    }
    const viewerEmail = (viewer.email ?? "").trim().toLowerCase();
    if (viewerEmail === "" || viewerEmail !== r.person.trim().toLowerCase()) {
      return { ok: false, status: 403, message: "only the owner of these personal folders can decide this proposal", code: "station.refused.foldersOrganize.notAssignee" };
    }
    return { ok: true, proposal: r };
  }

  check(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
  ): FolderProposalCheckResult {
    return this.#checkDecision(id, workspace, viewer);
  }

  decide(
    id: string,
    workspace: string,
    viewer: { sub: string; email?: string; role: string },
    allow: boolean,
    stats: FolderProposalStats = {},
  ): FolderProposalCheckResult {
    const checked = this.#checkDecision(id, workspace, viewer);
    if (!checked.ok) return checked;
    const r = checked.proposal;
    const by = (viewer.email || viewer.sub || "").trim();
    this.#settle(r, allow ? "approved" : "denied", by, true, allow ? stats : undefined);
    return { ok: true, proposal: this.get(r.id) ?? r };
  }

  #appCardThread(session: string, decider: string): SessionThread | null {
    const hub = this.#d.hub;
    if (!hub.internal) return null;
    const row = hub.store.getSession(session);
    if (row === null || row.archivedAt != null) return null;
    const creator = row.createdBy || decider.trim().toLowerCase() || "";
    const home = ensureConversationChat(hub as unknown as Hub, session, creator, null);
    if (home.hiddenAt != null || hub.store.manuallyArchived?.(home.id)) return null;
    const joined = hub.store.sessionThreadById(session, home.id);
    if (joined !== null) return joined;
    hub.store.joinThread?.(home.id, session, INTERNAL_CONNECT);
    return { connect: INTERNAL_CONNECT, thread: home };
  }

  async #post(
    session: string,
    thread: SessionThread,
    r: FolderProposal,
    preview: { creates: string[]; updates: string[]; deletes: string[]; moves: string[] },
    signal?: AbortSignal,
  ): Promise<{ thread: number; ts: string | null }> {
    const lang = stationLang();
    const text = tr(lang, "station.foldersOrganize.ask", { reason: r.reason });
    const card: Record<string, unknown> = {
      type: "options",
      options: [],
      assignee: r.person,
      folderOrganize: {
        request: r.id,
        ws: r.ws,
        reason: r.reason,
        person: r.person,
        createCount: r.plan.create.length,
        updateCount: r.plan.update.length,
        deleteCount: r.plan.delete.length,
        moveCount: r.plan.moves.length,
        creates: preview.creates,
        updates: preview.updates,
        deletes: preview.deletes,
        moves: preview.moves,
      },
    };
    if (thread.thread.surface === STILLFAIL_SURFACE) {
      const ts = await postCard(this.#d.hub, session, thread, text, card, null, undefined, signal);
      return { thread: thread.thread.id, ts };
    }
    await postCard(this.#d.hub, session, thread, text, null, null, undefined, signal);
    if (this.get(r.id)?.status !== "pending") return { thread: thread.thread.id, ts: null };
    const appThread = this.#appCardThread(session, r.person);
    if (appThread === null) return { thread: thread.thread.id, ts: null };
    const ts = await postCard(this.#d.hub, session, appThread, text, card, null, undefined, signal);
    return { thread: appThread.thread.id, ts };
  }

  #settle(r: FolderProposal, status: FolderProposalStatus, by: string, notify: boolean, stats?: FolderProposalStats): void {
    if (r.status !== "pending") return;
    r.status = status;
    r.by = by;
    r.decidedAt = this.#secs();
    const outcome: Record<string, unknown> = {
      status,
      ...(by ? { by } : {}),
      ...(status === "approved" && stats !== undefined
        ? {
            ...(stats.created !== undefined ? { created: stats.created } : {}),
            ...(stats.updated !== undefined ? { updated: stats.updated } : {}),
            ...(stats.deleted !== undefined ? { deleted: stats.deleted } : {}),
            ...(stats.applied !== undefined ? { applied: stats.applied } : {}),
            ...(stats.skipped !== undefined ? { skipped: stats.skipped } : {}),
            ...(stats.failed !== undefined ? { failed: stats.failed } : {}),
          }
        : {}),
    };
    if (r.thread !== null && r.cardTs !== null && this.#d.cardOutcomes) {
      this.#d.cardOutcomes.save({ thread: r.thread, ts: r.cardTs, agent: r.session, field: "folderOrganize", close: true, outcome }, () => this.#save(r));
    } else {
      this.#save(r);
      if (r.thread !== null && r.cardTs !== null) {
        this.#d.hub.store.withdrawCard(r.session, r.thread, r.cardTs);
        this.#d.hub.store.restateCard(r.session, r.thread, r.cardTs, (card) => ({ ...card, folderOrganize: { ...card?.folderOrganize, outcome } }));
      }
    }
    if (notify && !this.#d.hub.systemCards?.quiet) {
      try {
        const msg =
          status === "approved"
            ? approvedNotice(r, stats ?? {})
            : status === "denied"
              ? deniedNotice(r)
              : expiredNotice(r);
        this.#d.hub.notify(r.session, msg);
      } catch {
        // Session gone.
      }
    }
    this.#arm();
  }
}
