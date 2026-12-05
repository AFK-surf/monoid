// Third-party password-manager requests, cards, grants, saves, and command runs on the station.
// Completely separate from the built-in vault: the station keeps NO item listings and NO plaintext secret copies
// on disk. Pending `password_save` requests store only `sealed[]` ciphertexts encrypted to the owner's lock-verified
// `PasswordBoxCert` device keys, with an in-memory copy held solely to rebox newly connected devices.
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import { resolve, sep } from "node:path";
import { type LockState, devicesFor, membersWithEmail } from "../../../shared/lock.ts";
import { postCard } from "../sessions/card-place.ts";
import { starterOf } from "../sessions/starter.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import type { CardOutcomeSaver } from "../store/card-outbox.ts";
import type { SessionThread } from "../store/store.ts";
import { Proxy, placeholder } from "../secret-run/proxy.ts";
import { ACCOUNT_VAR, SECRET_VAR, capture, runWithGrant } from "../secret-run/run.ts";
import {
  PASSWORD_KINDS,
  PASSWORD_MODES,
  PASSWORD_SAVE_KINDS,
  type PasswordBoxCert,
  type PasswordDeny,
  type PasswordGrant,
  type PasswordHistoryEntry,
  type PasswordKind,
  type PasswordMode,
  type PasswordRequest,
  type PasswordSaveComplete,
  type PasswordSaveCustomField,
  type PasswordSaveGrantSpec,
  type PasswordSaveKind,
  type PasswordSaveMeta,
  type PasswordSavePayload,
  type PasswordSavedInfo,
  type PasswordSealed,
  type PasswordTimeout,
  type PasswordUseEntry,
  passwordAccountOf,
  passwordBoxCertOk,
  passwordBoxCertOwners,
  passwordValueOf,
  sealPasswordSave,
} from "./crypto.ts";
import { type CarriedPasswords, type HeldPassword, PasswordKeeper } from "./keeper.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS password_requests (
  id TEXT PRIMARY KEY,
  ws TEXT NOT NULL,
  session TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL,
  at INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS password_requests_by_ws_owner ON password_requests (ws, owner, status, at DESC);
CREATE INDEX IF NOT EXISTS password_requests_by_ws_owner_at ON password_requests (ws, owner, at DESC);
CREATE INDEX IF NOT EXISTS password_requests_by_session ON password_requests (session, status);
CREATE TABLE IF NOT EXISTS password_boxes (
  ws TEXT NOT NULL,
  device TEXT NOT NULL,
  signer TEXT NOT NULL,
  at INTEGER NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  sub TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  PRIMARY KEY (ws, device, signer)
);
CREATE INDEX IF NOT EXISTS password_boxes_by_ws ON password_boxes (ws, device);`;

const RUN_MS = 10 * 60_000;
const CAPTURE_MS = 30_000;
const SAVE_MAX_BYTES = 64 * 1024;
const SAVE_NOTES_MAX = 2000;
const SAVE_FIELDS_MAX = 20;
const PENDING_SECS = 86400;
const MAX_USES_PER_REQUEST = 20;
const MAX_HISTORY_ROWS = 50;

const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid(ms: number): string {
  let t = Math.max(0, Math.floor(ms));
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCK[t % 32]! + head;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(16);
  let tail = "";
  for (let i = 0; i < 16; i++) tail += CROCK[rand[i]! & 31]!;
  return head + tail;
}

const baseEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^(STILLFAIL_|ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/.test(e[0])));

export type PasswordsDeps = {
  db: DatabaseSync;
  data: string;
  home: () => string | null;
  now: () => number;
  lock?: (ws: string) => LockState | null;
  cardOutcomes?: CardOutcomeSaver;
  proxy?: Proxy;
  hub: {
    store: {
      getSession(key: string): { workspace?: string | null; archivedAt?: number | null } | null;
      sessionWs?(session: string): string | null | undefined;
      starter(session: string): string | null;
      participants?(session: string): Map<string, string[]>;
      latestThread(session: string): SessionThread | null;
      latestThreadIfReady?(session: string): SessionThread | null | undefined;
      sessionThreadById(session: string, thread: number): SessionThread | null;
      pendingCardHeader(thread: number): [{ ts: string }, unknown] | null;
      pendingCardHeaderIfReady?(thread: number): [{ ts: string }, unknown] | null | undefined;
      insertMessage(m: Record<string, unknown>): readonly unknown[];
      withdrawCard(agent: string, thread: number, ts: string): boolean;
      restateCard(agent: string, thread: number, ts: string, card: (was: any) => any): boolean;
      subscribe(f: (c: { type: string; key?: string }) => void): void;
      notePasswordRequestsTable?(): void;
    };
    prepareLatestThreads?: ((sessions: readonly string[], signal?: AbortSignal) => Promise<void>) | null;
    prepareCardPosts?: ((threads: readonly number[], signal?: AbortSignal) => Promise<void>) | null;
    chat(connect: string): { post(where: { channel: string; threadTs: string }, text: string, files: never[]): Promise<string> };
    shared(thread: number, n: number, session: string, text: string): void;
    notify(session: string, text: string): void;
    /// The email a platform said of a session's starter (hub.ts `memberEmailOf`, sessions/starter.ts).
    memberEmailOf?(session: string): string | null;
  };
  title?: (session: string) => string | null;
};

export type AskPasswordParams = {
  name?: string;
  uri?: string;
  kind?: string;
  reason: string;
  command?: string;
  mode?: string;
  hosts?: string[];
  env?: string;
  timeout?: PasswordTimeout;
  person?: string;
};

export type SavePasswordFieldParam = {
  name: string;
  value?: string;
  hidden?: boolean;
};

export type SavePasswordGrantParam = {
  mode?: string;
  hosts?: string[];
  env?: string;
  command?: string;
  timeout?: PasswordTimeout;
};

export type SavePasswordParams = {
  name: string;
  kind: string;
  reason: string;
  value?: string;
  command?: string;
  path?: string;
  username?: string;
  uri?: string;
  public_key?: string;
  notes?: string;
  folder?: string;
  fields?: SavePasswordFieldParam[];
  person?: string;
  grant?: SavePasswordGrantParam;
  workspace: string;
};

export type RunPasswordParams = {
  grant: string;
  command: string;
  env?: string;
  cwd?: string;
  timeout?: number;
  workspace: string;
};

function validEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function validHostPattern(h: string): boolean {
  return h.length > 0 && !/\s/.test(h) && h === h.toLowerCase();
}

function resolveCwd(workspace: string, sub?: string): string {
  const root = resolve(workspace);
  if (!sub || sub.trim() === "") return root;
  const target = resolve(root, sub);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("cwd must stay inside your workspace directory");
  }
  return target;
}

export class Passwords {
  readonly #d: PasswordsDeps;
  readonly #keeper: PasswordKeeper;
  readonly proxy: Proxy;
  readonly #ownsProxy: boolean;
  readonly #listeners = new Set<(r: PasswordRequest) => void>();

  constructor(deps: PasswordsDeps) {
    this.#d = deps;
    deps.db.exec(SCHEMA);
    deps.hub.store.notePasswordRequestsTable?.();
    this.#keeper = new PasswordKeeper(() => Math.floor(deps.now() / 1000), {
      ended: (session) => {
        const s = deps.hub.store.getSession(session);
        return s === null || s.archivedAt !== null && s.archivedAt !== undefined;
      },
    });
    if (deps.proxy !== undefined) {
      this.proxy = deps.proxy;
      this.#ownsProxy = false;
    } else {
      this.proxy = new Proxy(`${deps.data}/passwords-proxy`, () => deps.now());
      this.#ownsProxy = true;
    }
    deps.hub.store.subscribe((change) => {
      if (!change.key) return;
      const ended =
        change.type === "archived" ||
        change.type === "deleted" ||
        (change.type === "session" && (() => {
          const s = deps.hub.store.getSession(change.key!);
          return s === null || (s.archivedAt !== null && s.archivedAt !== undefined);
        })());
      if (!ended) return;
      this.#keeper.archive(change.key);
      const rows = this.#d.db
        .prepare(
          "SELECT id, status, body FROM password_requests WHERE session = ? AND (status = 'pending' OR (status = 'withdrawn' AND json_extract(body, '$.archivePendingNotify') = 1))",
        )
        .all(change.key) as { id: string; status: string; body: string }[];
      for (const row of rows) {
        this.#keeper.dropBox(row.id);
        this.#keeper.dropUnsaved(row.id);
        if (row.status === "withdrawn") {
          const upd = this.#d.db
            .prepare("UPDATE password_requests SET body = json_remove(body, '$.archivePendingNotify', '$.sealed') WHERE id = ? AND json_extract(body, '$.archivePendingNotify') = 1")
            .run(row.id);
          if (Number(upd.changes) !== 1) continue;
          try {
            const parsed = JSON.parse(row.body) as PasswordRequest & { archivePendingNotify?: unknown };
            delete parsed.archivePendingNotify;
            delete parsed.sealed;
            this.#closeCard(parsed, true);
            this.#emit(parsed);
          } catch {
            // ignore corrupt body
          }
        }
      }
    });
  }

  listen(fn: (r: PasswordRequest) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(r: PasswordRequest): void {
    for (const fn of this.#listeners) fn(r);
  }

  #save(r: PasswordRequest): void {
    this.#d.db
      .prepare(
        `INSERT INTO password_requests (id, ws, session, owner, status, at, body)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, body=excluded.body`,
      )
      .run(r.id, r.ws, r.session, r.owner, r.status, r.at, JSON.stringify(r));
  }

  #get(id: string): PasswordRequest | null {
    const row = this.#d.db.prepare("SELECT body FROM password_requests WHERE id = ?").get(id) as { body: string } | undefined;
    if (row === undefined) return null;
    try {
      return JSON.parse(row.body) as PasswordRequest;
    } catch {
      return null;
    }
  }

  /// Pending requests for `ownerEmail` in `ws` (expiring stale ones older than 24h).
  pending(ws: string, ownerEmail: string): PasswordRequest[] {
    const owner = ownerEmail.trim().toLowerCase();
    const nowSec = Math.floor(this.#d.now() / 1000);
    const rows = this.#d.db
      .prepare("SELECT body FROM password_requests WHERE ws = ? AND owner = ? AND status = 'pending' ORDER BY at DESC LIMIT 64")
      .all(ws, owner) as { body: string }[];
    const out: PasswordRequest[] = [];
    for (const row of rows) {
      let r: PasswordRequest;
      try {
        r = JSON.parse(row.body) as PasswordRequest;
      } catch {
        continue;
      }
      if (nowSec - r.at > PENDING_SECS) {
        r.status = "expired";
        r.decidedAt = nowSec;
        delete r.sealed;
        this.#closeCard(r, true, () => this.#save(r));
        this.#keeper.dropBox(r.id);
        this.#keeper.dropUnsaved(r.id);
        continue;
      }
      const needsBox = r.save === undefined || r.save.grant !== undefined;
      if (needsBox && !this.#keeper.hasBox(r.id)) {
        r.box = this.#keeper.open(r.id);
        this.#save(r);
      }
      out.push(r);
    }
    return out;
  }

  /// Recent request/grant/save/use/deny/withdraw/expire history for `ownerEmail` in `ws` (newest first).
  history(ws: string, ownerEmail: string): PasswordHistoryEntry[] {
    const owner = ownerEmail.trim().toLowerCase();
    const rows = this.#d.db
      .prepare(`SELECT body FROM password_requests WHERE ws = ? AND owner = ? ORDER BY at DESC LIMIT ${MAX_HISTORY_ROWS}`)
      .all(ws, owner) as { body: string }[];
    const out: PasswordHistoryEntry[] = [];
    for (const row of rows) {
      let r: PasswordRequest;
      try {
        r = JSON.parse(row.body) as PasswordRequest;
      } catch {
        continue;
      }
      const kind = r.save ? r.save.kind : r.kind;
      const provider = r.saved?.provider ?? r.matched?.provider;
      const matchedName = r.saved?.name ?? r.matched?.name;
      out.push({
        id: r.id,
        ws: r.ws,
        session: r.session,
        chat: r.chat,
        query: r.query,
        ...(r.uri ? { uri: r.uri } : {}),
        ...(kind ? { kind } : {}),
        ...(r.save ? { action: "save" as const } : { action: "use" as const }),
        mode: r.mode,
        hosts: r.hosts,
        status: r.status,
        at: r.at,
        ...(r.decidedAt !== undefined ? { decidedAt: r.decidedAt } : {}),
        ...(provider ? { provider } : {}),
        ...(matchedName ? { matchedName } : {}),
        uses: Array.isArray(r.uses) ? r.uses : [],
      });
    }
    return out;
  }

  /// Store a verified device receive box certificate (`PUT /passwords/boxes`) and rebox any pending
  /// `password_save` requests for its owner whose plaintext is still held in station RAM.
  putBox(lock: LockState, viewerWorkspace: string, viewerSub: string, viewerEmail: string, cert: PasswordBoxCert): string | null {
    if (lock.ws !== viewerWorkspace) return "lock workspace mismatch";
    const err = passwordBoxCertOk(lock, cert, viewerSub);
    if (err !== null) return err;
    const signer = cert.sig.key;
    const existing = this.#d.db
      .prepare("SELECT at, body FROM password_boxes WHERE ws = ? AND device = ? AND signer = ?")
      .get(cert.ws, cert.device, signer) as { at: number; body: string } | undefined;
    const encoded = JSON.stringify(cert);
    if (existing !== undefined && cert.at < existing.at) {
      // Stale certificate: ignore without downgrading.
      return null;
    }
    const ownerEmail = viewerEmail.trim().toLowerCase();
    if (existing === undefined || cert.at > existing.at || existing.body !== encoded) {
      this.#d.db
        .prepare(
          `INSERT INTO password_boxes (ws, device, signer, at, owner, sub, body)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(ws, device, signer) DO UPDATE SET at = excluded.at, owner = excluded.owner, sub = excluded.sub, body = excluded.body`,
        )
        .run(cert.ws, cert.device, signer, cert.at, ownerEmail, viewerSub, encoded);
    }
    this.#reboxPending(cert.ws, ownerEmail, cert);
    return null;
  }

  /// All valid `PasswordBoxCert`s currently belonging to `ownerEmail` in `lock` (revoked devices excluded).
  #boxCertsForOwner(lock: LockState, ws: string, ownerEmail: string): PasswordBoxCert[] {
    if (lock.ws !== ws) return [];
    const members = membersWithEmail(lock, ownerEmail);
    if (members.length === 0) return [];
    const subs = new Set(members.map((m) => m.sub));
    const deviceIds = new Set<string>();
    for (const m of members) {
      for (const dev of devicesFor(lock, m.sub)) deviceIds.add(dev);
    }
    if (deviceIds.size === 0) return [];
    const sortedIds = [...deviceIds].sort();
    const placeholders = sortedIds.map(() => "?").join(", ");
    const rows = this.#d.db
      .prepare(`SELECT body FROM password_boxes WHERE ws = ? AND device IN (${placeholders}) ORDER BY device, at DESC`)
      .all(ws, ...sortedIds) as { body: string }[];
    const byDevice = new Map<string, PasswordBoxCert>();
    for (const row of rows) {
      let cert: PasswordBoxCert;
      try {
        cert = JSON.parse(row.body) as PasswordBoxCert;
      } catch {
        continue;
      }
      if (!passwordBoxCertOwners(lock, cert).some((s) => subs.has(s))) continue;
      const prev = byDevice.get(cert.device);
      if (prev === undefined || cert.at > prev.at) byDevice.set(cert.device, cert);
    }
    return [...byDevice.values()];
  }

  /// Seal any pending in-memory `password_save` payloads of `(ws, owner)` to a newly registered `cert`.
  #reboxPending(ws: string, owner: string, cert: PasswordBoxCert): void {
    const nowSec = Math.floor(this.#d.now() / 1000);
    for (const [id, entry] of this.#keeper.unsavedFor(ws, owner)) {
      const req = this.#get(id);
      if (req === null || req.status !== "pending" || req.save === undefined || req.save.typed) {
        this.#keeper.dropUnsaved(id);
        continue;
      }
      if (nowSec - req.at > PENDING_SECS) continue;
      const current = Array.isArray(req.sealed) ? req.sealed : [];
      if (current.some((s) => s.device === cert.device && s.box === cert.box)) continue;
      const sealedEntry = sealPasswordSave(cert, ws, id, entry.payload);
      const nextSealed: PasswordSealed[] = [...current.filter((s) => s.device !== cert.device), sealedEntry];
      const updated: PasswordRequest = { ...req, sealed: nextSealed };
      this.#save(updated);
      this.#emit(updated);
    }
  }

  #recordUse(id: string, command: string, host?: string): void {
    const req = this.#get(id);
    if (req === null) return;
    const entry: PasswordUseEntry = {
      at: Math.floor(this.#d.now() / 1000),
      command: command.length > 500 ? command.slice(0, 500) : command,
      ...(host && host.trim() !== "" ? { host: host.trim() } : {}),
    };
    const next = [...(Array.isArray(req.uses) ? req.uses : []), entry].slice(-MAX_USES_PER_REQUEST);
    const updated: PasswordRequest = { ...req, uses: next };
    this.#save(updated);
    this.#emit(updated);
  }

  /// The person a request is for: `person` (an email) when named, someone who wrote in this chat from still.fail;
  /// else whoever started the chat (matches `station/src/vault/secrets.ts` `#personFor`).
  #personFor(session: string, person: string | undefined): string {
    const starter = (starterOf(this.#d.hub, session) ?? "").trim().toLowerCase();
    const named = (person ?? "").trim().toLowerCase();
    if (named === "" || (starter !== "" && named === starter)) {
      if (starter === "" || !starter.includes("@")) {
        throw new Error("cannot determine who should approve this request; pass person (their email)");
      }
      return starter;
    }
    const people = (this.#d.hub.store.participants?.(session).get(session) ?? [])
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p.includes("@") && !p.includes(":"));
    if (people.includes(named)) return named;
    const who =
      people.length > 0
        ? `the people who wrote in it from still.fail: ${people.join(", ")}`
        : "no one has written in it from still.fail yet: ask them to write in this chat in the still.fail app, then name them";
    throw new Error(`${person} has not written in this chat: name one of ${who}; or leave person out for whoever started it.`);
  }

  /// Create a new `password_use` request and post its approval card in the chat.
  async ask(session: string, p: AskPasswordParams): Promise<string> {
    const name = (p.name ?? "").trim();
    const uri = (p.uri ?? "").trim();
    const query = name || uri;
    if (query === "") throw new Error("give name or uri so the person's device can look up the item");
    const kindRaw = (p.kind ?? "").trim();
    if (kindRaw !== "" && !PASSWORD_KINDS.includes(kindRaw as PasswordKind)) {
      throw new Error(`unsupported kind "${kindRaw}": use token, login, or ssh_key`);
    }
    const kind = kindRaw !== "" ? (kindRaw as PasswordKind) : undefined;
    const reason = (p.reason ?? "").trim();
    if (reason === "") throw new Error("reason is required: explain why you need this credential");
    const hosts = (p.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (!hosts.every(validHostPattern)) throw new Error("hosts must be lowercase hostnames or *.domain patterns");
    const modeRaw = (p.mode ?? (hosts.length > 0 ? "proxy" : "env")).trim();
    if (!PASSWORD_MODES.includes(modeRaw as PasswordMode)) {
      throw new Error(`unsupported mode "${modeRaw}": use proxy, ssh, env, or file`);
    }
    const mode = modeRaw as PasswordMode;
    if (mode === "proxy" && hosts.length === 0) {
      throw new Error("mode proxy requires at least one host in hosts");
    }
    if (p.env !== undefined && p.env !== "" && !validEnvName(p.env)) {
      throw new Error(`invalid env variable name "${p.env}"`);
    }
    if (p.timeout !== undefined) {
      if (
        (p.timeout.kind !== "idle" && p.timeout.kind !== "fixed") ||
        !Number.isSafeInteger(p.timeout.seconds) ||
        p.timeout.seconds < 60 ||
        p.timeout.seconds > 30 * 86400
      ) {
        throw new Error("timeout must be {kind: 'idle'|'fixed', seconds: 60..2592000}");
      }
    }
    const ws = this.#d.hub.store.sessionWs?.(session) ?? this.#d.hub.store.getSession(session)?.workspace ?? this.#d.home();
    if (!ws) throw new Error("unknown workspace for this session");
    const owner = this.#personFor(session, p.person);
    const id = `p_${ulid(this.#d.now())}`;
    const box = this.#keeper.open(id);
    const at = Math.floor(this.#d.now() / 1000);
    const chat = this.#d.title?.(session) ?? session;
    const req: PasswordRequest = {
      id,
      ws,
      session,
      chat,
      owner,
      query,
      ...(uri ? { uri } : {}),
      ...(kind ? { kind } : {}),
      reason,
      ...(p.command ? { command: p.command } : {}),
      mode,
      hosts,
      ...(p.env ? { env: p.env } : {}),
      ...(p.timeout ? { timeout: p.timeout } : {}),
      box,
      at,
      status: "pending",
    };
    const latest = this.#d.hub.store.latestThread(session);
    if (latest !== null) {
      const card = {
        type: "password",
        assignee: owner,
        password: {
          request: id,
          ws,
          query,
          ...(uri ? { uri } : {}),
          ...(kind ? { kind } : {}),
          reason,
          ...(p.command ? { command: p.command } : {}),
          mode,
          hosts,
          ...(p.env ? { env: p.env } : {}),
          ...(p.timeout ? { timeout: p.timeout } : {}),
          owner,
          box,
        },
      };
      const label = uri && name ? `${name} (${uri})` : query;
      const posted = await postCard(this.#d.hub, session, latest, tr(stationLang(), "station.password.card.title", { label, reason }), card, null);
      if (posted !== null) {
        req.thread = latest.thread.id;
        req.cardTs = posted;
      }
    }
    this.#save(req);
    this.#emit(req);
    return JSON.stringify({
      request: id,
      status: "pending",
      owner,
      query,
      mode,
      hosts,
      note: "Approval card sent. End your turn with need_human and wait for approval; do not poll.",
    });
  }

  /// Post a `password_save` approval card and pre-seal the secret to the owner's registered devices.
  async save(session: string, p: SavePasswordParams): Promise<string> {
    const name = p.name.trim();
    const reason = p.reason.trim();
    if (!name) throw new Error("name is required");
    if (!reason) throw new Error("reason is required");
    if (!PASSWORD_SAVE_KINDS.includes(p.kind as PasswordSaveKind)) {
      throw new Error(`invalid kind "${p.kind}" (expected one of: ${PASSWORD_SAVE_KINDS.join(", ")})`);
    }
    const kind = p.kind as PasswordSaveKind;
    const sources = [
      p.value !== undefined ? "value" : null,
      p.command !== undefined && p.command.trim() !== "" ? "command" : null,
      p.path !== undefined && p.path.trim() !== "" ? "path" : null,
    ].filter((x): x is string => x !== null);
    if (sources.length > 1) {
      throw new Error(`specify at most one of value, command, or path (got: ${sources.join(", ")})`);
    }
    const username = p.username?.trim() || undefined;
    const uri = p.uri?.trim() || undefined;
    const publicKey = p.public_key?.trim() || undefined;
    const folder = p.folder?.trim() || undefined;
    const rawNotes = p.notes !== undefined ? p.notes : undefined;
    if (rawNotes !== undefined && kind !== "note" && rawNotes.length > SAVE_NOTES_MAX) {
      throw new Error(`notes must be at most ${SAVE_NOTES_MAX} characters`);
    }

    const customFields: PasswordSaveCustomField[] = [];
    if (p.fields !== undefined) {
      if (!Array.isArray(p.fields) || p.fields.length > SAVE_FIELDS_MAX) {
        throw new Error(`fields must be an array of at most ${SAVE_FIELDS_MAX} items`);
      }
      for (const f of p.fields) {
        const fname = typeof f?.name === "string" ? f.name.trim() : "";
        if (!fname) throw new Error("every custom field must have a non-empty name");
        const fval = typeof f.value === "string" ? f.value : "";
        if (Buffer.byteLength(fval, "utf8") > SAVE_MAX_BYTES) {
          throw new Error(`custom field "${fname}" exceeds ${SAVE_MAX_BYTES} bytes`);
        }
        customFields.push({ name: fname, value: fval, ...(f.hidden ? { hidden: true } : {}) });
      }
    }

    let grantSpec: PasswordSaveGrantSpec | undefined;
    if (p.grant !== undefined) {
      if (kind === "note") {
        throw new Error("immediate grant is not supported for secure notes");
      }
      const gHosts = (p.grant.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
      if (!gHosts.every(validHostPattern)) {
        throw new Error("grant.hosts must be lowercase hostnames or *.domain patterns");
      }
      const rawMode = p.grant.mode ?? (kind === "ssh_key" ? "ssh" : gHosts.length > 0 ? "proxy" : "env");
      if (!PASSWORD_MODES.includes(rawMode as PasswordMode)) {
        throw new Error(`invalid grant.mode "${rawMode}" (expected one of: ${PASSWORD_MODES.join(", ")})`);
      }
      const gMode = rawMode as PasswordMode;
      if (gMode === "proxy" && gHosts.length === 0) {
        throw new Error("grant.mode=proxy requires at least one host in grant.hosts");
      }
      if (p.grant.env !== undefined && p.grant.env !== "" && !validEnvName(p.grant.env)) {
        throw new Error(`invalid grant.env variable name "${p.grant.env}"`);
      }
      if (p.grant.timeout !== undefined) {
        if (
          (p.grant.timeout.kind !== "idle" && p.grant.timeout.kind !== "fixed") ||
          !Number.isSafeInteger(p.grant.timeout.seconds) ||
          p.grant.timeout.seconds < 60 ||
          p.grant.timeout.seconds > 30 * 86400
        ) {
          throw new Error("grant.timeout must be {kind: 'idle'|'fixed', seconds: 60..2592000}");
        }
      }
      grantSpec = {
        mode: gMode,
        hosts: gHosts,
        ...(p.grant.env ? { env: p.grant.env } : {}),
        ...(p.grant.command?.trim() ? { command: p.grant.command.trim() } : {}),
        ...(p.grant.timeout ? { timeout: p.grant.timeout } : {}),
      };
    }

    let secretValue: string | undefined;
    let source: "value" | "command" | "path" | "typed" = "typed";
    if (p.value !== undefined) {
      if (Buffer.byteLength(p.value, "utf8") > SAVE_MAX_BYTES) {
        throw new Error(`value exceeds ${SAVE_MAX_BYTES} bytes`);
      }
      secretValue = p.value;
      source = "value";
    } else if (p.command !== undefined && p.command.trim() !== "") {
      const cap = await capture(p.command, p.workspace, baseEnv(), CAPTURE_MS);
      if (cap.timedOut) throw new Error("command timed out");
      if (cap.tooLong) throw new Error(`command output exceeds ${SAVE_MAX_BYTES} bytes`);
      if (cap.code !== 0) {
        const why = cap.signal ?? (cap.code !== null ? `exit ${cap.code}` : "error");
        const detail = cap.err.trim() ? `: ${cap.err.trim()}` : "";
        throw new Error(`command failed (${why})${detail}`);
      }
      const capturedVal = kind === "ssh_key" || kind === "note" ? (cap.raw ?? cap.out) : cap.out;
      if (!capturedVal) throw new Error("command produced empty output");
      secretValue = capturedVal;
      source = "command";
    } else if (p.path !== undefined && p.path.trim() !== "") {
      const rawPath = p.path.trim();
      const expanded = rawPath.startsWith("~/") || rawPath.startsWith("~\\") ? resolve(homedir(), rawPath.slice(2)) : rawPath;
      const full = resolve(p.workspace, expanded);
      const st = statSync(full);
      if (!st.isFile()) throw new Error(`path is not a regular file: ${p.path}`);
      if (st.size > SAVE_MAX_BYTES) throw new Error(`file exceeds ${SAVE_MAX_BYTES} bytes`);
      const text = readFileSync(full, "utf8");
      secretValue = kind === "token" || kind === "login" ? text.replace(/\r?\n$/, "") : text;
      source = "path";
    } else if (kind === "note" && rawNotes !== undefined && rawNotes !== "") {
      if (Buffer.byteLength(rawNotes, "utf8") > SAVE_MAX_BYTES) {
        throw new Error(`note content exceeds ${SAVE_MAX_BYTES} bytes`);
      }
      secretValue = rawNotes;
      source = "value";
    }

    const typed = secretValue === undefined;
    const notesPreview = kind === "note" ? undefined : rawNotes?.trim() || undefined;
    const ws = this.#d.hub.store.sessionWs?.(session) ?? this.#d.hub.store.getSession(session)?.workspace ?? this.#d.home();
    if (!ws) throw new Error("unknown workspace for this session");
    const owner = this.#personFor(session, p.person);
    const id = `p_${ulid(this.#d.now())}`;
    const box = grantSpec !== undefined ? this.#keeper.open(id) : "";
    const at = Math.floor(this.#d.now() / 1000);
    const chat = this.#d.title?.(session) ?? session;

    const saveMeta: PasswordSaveMeta = {
      name,
      kind,
      source,
      ...(source === "path" && p.path?.trim() ? { path: p.path.trim() } : {}),
      ...(source === "command" && p.command?.trim() ? { command: p.command.trim() } : {}),
      ...(username ? { username } : {}),
      ...(uri ? { uri } : {}),
      ...(publicKey ? { publicKey } : {}),
      ...(notesPreview ? { notes: notesPreview } : {}),
      ...(folder ? { folder } : {}),
      ...(customFields.length > 0
        ? { customFields: customFields.map((f) => ({ name: f.name, ...(f.hidden ? { hidden: true } : {}) })) }
        : {}),
      ...(typed ? { typed: true as const } : {}),
      ...(grantSpec ? { grant: grantSpec } : {}),
    };

    let sealed: PasswordSealed[] | undefined;
    const hasSecretPayload = !typed || customFields.some((f) => f.value.length > 0);
    if (hasSecretPayload) {
      const payloadFields: Record<string, string> = {};
      if (secretValue !== undefined) {
        if (kind === "token") payloadFields.value = secretValue;
        else if (kind === "login") payloadFields.password = secretValue;
        else if (kind === "ssh_key") payloadFields.private_key = secretValue;
        else payloadFields.notes = secretValue;
      }
      if (username) payloadFields.username = username;
      if (uri) payloadFields.uri = uri;
      if (publicKey) payloadFields.public_key = publicKey;
      if (notesPreview) payloadFields.notes = notesPreview;
      const payload: PasswordSavePayload = {
        kind,
        fields: payloadFields,
        ...(customFields.length > 0 ? { customFields } : {}),
      };
      const lock = this.#d.lock?.(ws) ?? null;
      const certs = lock ? this.#boxCertsForOwner(lock, ws, owner) : [];
      sealed = certs.map((cert) => sealPasswordSave(cert, ws, id, payload));
      this.#keeper.holdUnsaved(id, { ws, session, owner, payload });
    }

    const req: PasswordRequest = {
      id,
      ws,
      session,
      chat,
      owner,
      query: name,
      ...(uri ? { uri } : {}),
      reason,
      ...(grantSpec?.command ? { command: grantSpec.command } : {}),
      mode: grantSpec?.mode ?? "env",
      hosts: grantSpec?.hosts ?? [],
      ...(grantSpec?.env ? { env: grantSpec.env } : {}),
      ...(grantSpec?.timeout ? { timeout: grantSpec.timeout } : {}),
      box,
      at,
      status: "pending",
      save: saveMeta,
      ...(sealed ? { sealed } : {}),
    };

    const latest = this.#d.hub.store.latestThread(session);
    if (latest !== null) {
      const card = {
        type: "password",
        assignee: owner,
        password: {
          request: id,
          ws,
          query: name,
          ...(uri ? { uri } : {}),
          reason,
          ...(grantSpec?.command ? { command: grantSpec.command } : {}),
          mode: req.mode,
          hosts: req.hosts,
          ...(grantSpec?.env ? { env: grantSpec.env } : {}),
          ...(grantSpec?.timeout ? { timeout: grantSpec.timeout } : {}),
          owner,
          box,
          save: saveMeta,
        },
      };
      const label = uri ? `${name} (${uri})` : name;
      const posted = await postCard(
        this.#d.hub,
        session,
        latest,
        tr(stationLang(), "station.password.save.card.title", { label, reason }),
        card,
        null,
      );
      if (posted !== null) {
        req.thread = latest.thread.id;
        req.cardTs = posted;
      }
    }
    this.#save(req);
    this.#emit(req);
    const sealedCount = sealed?.length ?? 0;
    const note =
      hasSecretPayload && sealedCount === 0
        ? "Approval card sent, but no registered password-manager receive device was found yet for this user. Do NOT delete any local source key file until the save is confirmed completed. End your turn with need_human and wait."
        : "Approval card sent. End your turn with need_human and wait for approval; do not poll.";
    return JSON.stringify({
      request: id,
      action: "save",
      status: "pending",
      owner,
      name,
      kind,
      typed,
      sealedDevices: sealedCount,
      note,
    });
  }

  /// Accept a signed save completion from the owner's device on `lock` (with optional immediate grant).
  completeSave(
    lock: LockState,
    viewerWorkspace: string,
    viewerSub: string,
    viewerEmail: string,
    complete: PasswordSaveComplete,
  ): string | null {
    const id = typeof complete?.request === "string" ? complete.request : "";
    const req = this.#get(id);
    if (req === null || req.ws !== viewerWorkspace) return "no such password request";
    if (req.save === undefined) return "not a password save request";
    if (req.owner !== viewerEmail.trim().toLowerCase()) return "only the requested person can complete this password save";
    const nowSec = Math.floor(this.#d.now() / 1000);
    if (req.status === "pending" && nowSec - req.at > PENDING_SECS) {
      const expired: PasswordRequest = { ...req, status: "expired", decidedAt: nowSec };
      delete expired.sealed;
      this.#closeCard(expired, true, () => this.#save(expired));
      this.#keeper.dropBox(req.id);
      this.#keeper.dropUnsaved(req.id);
      this.#emit(expired);
      return "the request is expired";
    }
    const err = this.#keeper.verifySaveComplete(lock, req, complete, viewerSub);
    if (err !== null) return err;

    let preparedGrant: (() => { error: string | null; held?: HeldPassword }) | null = null;
    if (complete.grant !== undefined) {
      if (req.save.grant === undefined || !req.box) {
        return "this save request did not ask for an immediate grant";
      }
      const prep = this.#keeper.prepareAccept(lock, req, complete.grant, viewerSub);
      if (typeof prep === "string") return prep;
      preparedGrant = prep;
    }

    let grantErr: string | null = null;
    let heldGrant: HeldPassword | undefined;
    let updated!: PasswordRequest;
    const savedInfo: PasswordSavedInfo = {
      provider: complete.provider,
      name: complete.name.trim(),
      kind: complete.kind,
      ...(complete.itemId ? { itemId: complete.itemId } : {}),
      ...(complete.folder ? { folder: complete.folder } : {}),
    };
    this.#keeper.rollbackOnError(req.id, () => {
      if (preparedGrant !== null) {
        const res = preparedGrant();
        if (res.error !== null || !res.held) {
          grantErr = res.error ?? "failed to hold grant";
          return;
        }
        heldGrant = res.held;
      }
      const base: PasswordRequest = heldGrant ? { ...heldGrant.request } : { ...req };
      delete base.sealed;
      updated = {
        ...base,
        status: "saved",
        decidedAt: nowSec,
        saved: savedInfo,
        ...(heldGrant
          ? {
              granted: true,
              matched: {
                provider: savedInfo.provider,
                name: savedInfo.name,
                kind: heldGrant.secret.kind,
              },
            }
          : {}),
      };
      this.#closeCard(updated, true, () => this.#save(updated));
    });
    if (grantErr !== null) return grantErr;
    this.#keeper.dropUnsaved(req.id);
    if (!heldGrant) this.#keeper.dropBox(req.id);
    this.#emit(updated);

    const lines = [
      `Password manager save ${updated.id} completed (${savedInfo.provider}: ${savedInfo.name}${savedInfo.itemId ? `, item ${savedInfo.itemId}` : ""}).`,
    ];
    if (heldGrant && complete.grant) {
      const account = passwordAccountOf(heldGrant.secret);
      lines.push(
        `Immediate grant also approved. Use password_run with grant="${updated.id}" (mode: ${complete.grant.mode}${complete.grant.hosts.length ? `, hosts: ${complete.grant.hosts.join(", ")}` : ""}).`,
      );
      if (complete.grant.mode === "proxy") {
        lines.push(`Placeholder in ${req.env ?? SECRET_VAR}: ${placeholder(updated.id)}`);
      }
      if (account !== null) {
        lines.push(`Username in ${ACCOUNT_VAR}: ${account}`);
      }
    }
    this.#d.hub.notify(updated.session, lines.join("\n"));
    return null;
  }

  /// Accept a signed grant from the owner's device on `lock`.
  grant(lock: LockState, viewerWorkspace: string, viewerSub: string, viewerEmail: string, grant: PasswordGrant): string | null {
    const id = typeof grant?.request === "string" ? grant.request : "";
    const req = this.#get(id);
    if (req === null || req.ws !== viewerWorkspace) return "no such password request";
    if (req.save !== undefined) return "use /passwords/saves/complete for a password save request";
    if (req.owner !== viewerEmail.trim().toLowerCase()) return "only the requested person can approve this password request";
    const nowSec = Math.floor(this.#d.now() / 1000);
    if (req.status === "pending" && nowSec - req.at > PENDING_SECS) {
      const expired: PasswordRequest = { ...req, status: "expired", decidedAt: nowSec };
      this.#closeCard(expired, true, () => this.#save(expired));
      this.#keeper.dropBox(req.id);
      this.#emit(expired);
      return "the request is expired";
    }
    const prepared = this.#keeper.prepareAccept(lock, req, grant, viewerSub);
    if (typeof prepared === "string") return prepared;
    let committed!: { error: string | null; held?: HeldPassword };
    let updated!: PasswordRequest;
    this.#keeper.rollbackOnError(req.id, () => {
      committed = prepared();
      if (committed.error !== null || !committed.held) return;
      updated = { ...committed.held.request, decidedAt: nowSec };
      this.#closeCard(updated, true, () => this.#save(updated));
    });
    if (committed.error !== null || !committed.held) return committed.error ?? "failed to hold grant";
    this.#emit(updated);
    const account = passwordAccountOf(committed.held.secret);
    const details = [
      `Password manager request ${updated.id} was approved (${updated.matched?.provider}: ${updated.matched?.name}).`,
      `Use password_run with grant="${updated.id}" (mode: ${grant.mode}${grant.hosts.length ? `, hosts: ${grant.hosts.join(", ")}` : ""}).`,
      ...(grant.mode === "proxy" ? [`Placeholder in ${req.env ?? SECRET_VAR}: ${placeholder(updated.id)}`] : []),
      ...(account !== null ? [`Username in ${ACCOUNT_VAR}: ${account}`] : []),
    ].join("\n");
    this.#d.hub.notify(updated.session, details);
    return null;
  }

  /// Record a signed denial from the owner's device on `lock`.
  deny(lock: LockState, viewerWorkspace: string, viewerSub: string, viewerEmail: string, deny: PasswordDeny): string | null {
    const id = typeof deny?.request === "string" ? deny.request : "";
    const req = this.#get(id);
    if (req === null || req.ws !== viewerWorkspace) return "no such password request";
    if (req.owner !== viewerEmail.trim().toLowerCase()) return "only the requested person can deny this password request";
    const err = this.#keeper.verifyDeny(lock, req, deny, viewerSub);
    if (err !== null) return err;
    const updated: PasswordRequest = { ...req, status: "denied", decidedAt: Math.floor(this.#d.now() / 1000) };
    delete updated.sealed;
    this.#closeCard(updated, true, () => this.#save(updated));
    this.#keeper.dropBox(req.id);
    this.#keeper.dropUnsaved(req.id);
    this.#emit(updated);
    const reason = typeof deny.reason === "string" && deny.reason.trim() ? `: ${deny.reason.trim()}` : "";
    const label = updated.save ? `Password manager save ${updated.id}` : `Password manager request ${updated.id}`;
    this.#d.hub.notify(updated.session, `${label} (${updated.query}) was denied${reason}.`);
    return null;
  }

  /// Withdraw an undecided request of `session`, closing its card.
  cancel(session: string, requestId: string): string {
    const req = this.#get(requestId);
    if (req === null || req.session !== session) throw new Error(`no such password request ${requestId} for this chat`);
    if (req.status !== "pending") throw new Error(`password request ${requestId} is already ${req.status}`);
    const updated: PasswordRequest = { ...req, status: "withdrawn", decidedAt: Math.floor(this.#d.now() / 1000) };
    delete updated.sealed;
    this.#closeCard(updated, true, () => this.#save(updated));
    this.#keeper.dropBox(req.id);
    this.#keeper.dropUnsaved(req.id);
    this.#emit(updated);
    return JSON.stringify({ request: req.id, status: "withdrawn" });
  }

  /// Run a shell command with an active password grant using the shared generic `runWithGrant` layer.
  async run(session: string, p: RunPasswordParams): Promise<string> {
    if (!p.grant || !p.command.trim()) throw new Error("grant and command are required");
    if (p.env !== undefined && p.env !== "" && !validEnvName(p.env)) throw new Error(`invalid env variable name "${p.env}"`);
    const cwd = resolveCwd(p.workspace, p.cwd);
    if (!this.#isDbGrantActive(p.grant, session)) {
      throw new Error(`no active password grant ${p.grant} for this chat (expired, already used, or station restarted); call password_use again`);
    }
    const held = this.#keeper.spend(session, p.grant);
    if (held === null) {
      throw new Error(`no active password grant ${p.grant} for this chat (expired, already used, or station restarted); call password_use again`);
    }
    const value = passwordValueOf(held.secret);
    if (value === null) throw new Error("the grant holds no usable secret value");
    const timeoutMs = p.timeout !== undefined && Number.isSafeInteger(p.timeout) ? Math.min(Math.max(1, p.timeout), 3600) * 1000 : RUN_MS;
    const envVar = p.env ?? held.request.env;
    const isOnce = held.grant.scope === "once";
    const deliveredValue = held.grant.mode === "file" ? Buffer.from(value, "utf8").toString("base64") : value;
    const ran = await runWithGrant(
      {
        id: held.request.id,
        mode: held.grant.mode,
        hosts: held.grant.hosts,
        value: deliveredValue,
        account: passwordAccountOf(held.secret),
      },
      { command: p.command, cwd, timeoutMs, ...(envVar ? { env: envVar } : {}) },
      this.proxy,
      baseEnv(),
      (host) => this.#recordUse(held.request.id, p.command, host),
      () => this.#keeper.active(session, held.request.id, isOnce) && this.#isDbGrantActive(held.request.id, session),
    );
    const status = ran.timedOut ? "timed out" : ran.signal ? `signal ${ran.signal}` : `exit ${ran.code ?? "error"}`;
    const body = ran.output.trimEnd();
    return body ? `[${status}]\n${body}` : `[${status}]`;
  }

  #isDbBoxPending(id: string): boolean {
    const row = this.#d.db
      .prepare("SELECT status, session FROM password_requests WHERE id = ?")
      .get(id) as { status: string; session: string } | undefined;
    if (row === undefined || row.status !== "pending") return false;
    const s = this.#d.hub.store.getSession(row.session);
    return s !== null && (s.archivedAt === null || s.archivedAt === undefined);
  }

  #isDbGrantActive(id: string, session: string): boolean {
    const row = this.#d.db
      .prepare(
        "SELECT status, session, json_extract(body, '$.revokedAt') AS revoked_at, json_extract(body, '$.granted') AS granted FROM password_requests WHERE id = ?",
      )
      .get(id) as { status: string; session: string; revoked_at: unknown; granted: unknown } | undefined;
    if (row === undefined) return false;
    if (row.session !== session) return false;
    const activeStatus = row.status === "granted" || (row.status === "saved" && (row.granted === 1 || row.granted === true));
    if (!activeStatus) return false;
    if (row.revoked_at !== null && row.revoked_at !== undefined) return false;
    const s = this.#d.hub.store.getSession(session);
    return s !== null && (s.archivedAt === null || s.archivedAt === undefined);
  }

  #closeCard(req: PasswordRequest, close: boolean, save?: () => void): void {
    if (req.thread === undefined || req.cardTs === undefined) {
      save?.();
      return;
    }
    const outcome: Record<string, unknown> = {
      status: req.status,
      ...(req.matched ? { matched: req.matched } : {}),
      ...(req.saved ? { saved: req.saved } : {}),
      ...(req.granted ? { granted: true } : {}),
    };
    if (this.#d.cardOutcomes) {
      this.#d.cardOutcomes.save({ thread: req.thread, ts: req.cardTs, agent: req.session, field: "password", close, outcome }, () => {
        save?.();
      });
    } else {
      save?.();
      if (close) this.#d.hub.store.withdrawCard(req.session, req.thread, req.cardTs);
    }
  }

  carried(): CarriedPasswords {
    return this.#keeper.carried();
  }

  carry(c: CarriedPasswords): void {
    const boxes = (c.boxes ?? []).filter(([id]) => typeof id === "string" && id !== "" && this.#isDbBoxPending(id));
    const held = (c.held ?? []).filter((item) => {
      const id = item?.request?.id;
      const sess = item?.request?.session;
      return typeof id === "string" && id !== "" && typeof sess === "string" && sess !== "" && this.#isDbGrantActive(id, sess);
    });
    const unsaved = (c.unsaved ?? []).filter(([id]) => typeof id === "string" && id !== "" && this.#isDbBoxPending(id));
    this.#keeper.carry({ boxes, held, unsaved });
  }

  async close(): Promise<void> {
    this.#keeper.close();
    if (this.#ownsProxy) this.proxy.close();
  }
}
