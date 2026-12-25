// Agent tool `mcp_servers`: lets an agent inspect this station's managed third-party MCP servers (`list`)
// and propose changes (`upsert`, `remove`, `reload`) that take effect only after a workspace owner/admin
// explicitly confirms on the options card in the still.fail app (`parts.cardChoice("mcpServer", …)`).
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import { join } from "node:path";
import { managesStation } from "../mesh/credential.ts";
import { maskValue } from "../ops/agent-env.ts";
import { PrivateFile } from "../ops/files.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { CodedRefusal, code } from "../ops/notice-code.ts";
import type { ConfigFile } from "../ops/config.ts";
import type { ManagedMcp } from "./managed-mcp.ts";
import { checkServerEntry, checkServerName, managedMcpConfig, mergeManagedMcpPatch } from "./managed-mcp-config.ts";
import type { Tool } from "./mcp.ts";
import { choiceConfirms } from "../store/card-choice.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type CardAt = { thread: number; n: number; ts: string | null };

export type ManagedMcpAsksDeps = {
  managedMcp: ManagedMcp;
  config: ConfigFile;
  data?: string;
  wsOf(session: string): string | null;
  cards: {
    post(session: string, text: string, card: unknown): Promise<{ thread: number; ts: string } | null>;
    isPending?(thread: number, ts: string, askId: string): boolean;
    withdraw?(session: string, thread: number, ts: string): void;
  };
  notify(session: string, text: string): void;
};

type McpAskAction = "upsert" | "remove" | "reload";

type McpAsk = {
  id: string;
  session: string;
  ws: string;
  action: McpAskAction;
  name: string | null;
  patch?: Record<string, unknown>;
  confirmLabel: string;
  state: "asked" | "confirmed" | "declined";
  thread: number | null;
  ts: string | null;
  by: string | null;
};

const MAX_PENDING_ASKS = 32;
const MAX_MCP_ASKS_BYTES = 1024 * 1024;
const MAX_INT32 = 2_147_483_647;
const ASK_ACTIONS = new Set<string>(["upsert", "remove", "reload"]);
const ASK_STATES = new Set<string>(["asked", "confirmed", "declined"]);

function safeErrorCode(error: unknown): string {
  const c = (error as NodeJS.ErrnoException)?.code;
  return typeof c === "string" && /^[A-Z0-9_]{1,32}$/.test(c) ? c : "unknown";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validAskThread(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_INT32 ? v : null;
}

function validAskPatch(action: McpAskAction, name: string | null, rawPatch: unknown): Record<string, unknown> | null {
  if (action === "reload") return null;
  if (name === null || name === "" || !isPlainObject(rawPatch)) return null;
  const keys = Object.keys(rawPatch);
  if (keys.length !== 1 || keys[0] !== name) return null;
  if (action === "remove") {
    try {
      checkServerName(name);
    } catch {
      return null;
    }
    return rawPatch[name] === null ? { [name]: null } : null;
  }
  try {
    checkServerEntry(name, rawPatch[name]);
  } catch {
    return null;
  }
  return { [name]: rawPatch[name] };
}

function optString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asksByteLength(asks: McpAsk[]): number {
  return Buffer.byteLength(JSON.stringify(asks), "utf8");
}

function fitAsks(asks: McpAsk[], dropAskedOnLoad: boolean): { asks: McpAsk[]; changed: boolean } | null {
  const out = [...asks];
  let changed = false;
  while (out.length > MAX_PENDING_ASKS || asksByteLength(out) > MAX_MCP_ASKS_BYTES) {
    const idx = out.findIndex((x) => x.state !== "asked");
    if (idx >= 0) {
      out.splice(idx, 1);
      changed = true;
      continue;
    }
    if (!dropAskedOnLoad || out.length === 0) return null;
    out.shift();
    changed = true;
  }
  return { asks: out, changed };
}

function parseMcpAsks(raw: string): { asks: McpAsk[]; changed: boolean } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let changed = false;
  const byId = new Map<string, number>();
  const out: McpAsk[] = [];
  for (const item of parsed) {
    if (!isPlainObject(item)) {
      changed = true;
      continue;
    }
    const r = item;
    if (
      typeof r.id !== "string" || r.id === "" ||
      typeof r.session !== "string" || r.session === "" ||
      typeof r.ws !== "string" || r.ws === "" ||
      typeof r.confirmLabel !== "string" || r.confirmLabel === "" ||
      typeof r.action !== "string" || !ASK_ACTIONS.has(r.action) ||
      typeof r.state !== "string" || !ASK_STATES.has(r.state)
    ) {
      changed = true;
      continue;
    }
    const action = r.action as McpAskAction;
    const state = r.state as McpAsk["state"];
    const name = optString(r.name);
    if (r.name !== undefined && r.name !== null && name === null) {
      changed = true;
      continue;
    }
    if (action !== "reload" && (name === null || name === "")) {
      changed = true;
      continue;
    }
    const rawThread = r.thread;
    const thread = validAskThread(rawThread);
    if (rawThread !== undefined && rawThread !== null && thread === null) changed = true;
    const ts = optString(r.ts);
    const by = optString(r.by);
    const ask: McpAsk = {
      id: r.id,
      session: r.session,
      ws: r.ws,
      action,
      name: name === "" ? null : name,
      confirmLabel: r.confirmLabel,
      state,
      thread,
      ts: ts === "" ? null : ts,
      by,
    };
    if (state === "asked") {
      if (thread === null || ask.ts === null) {
        changed = true;
        continue;
      }
      if (action === "reload") {
        if (r.patch !== undefined) changed = true;
      } else {
        const patch = validAskPatch(action, ask.name, r.patch);
        if (patch === null) {
          changed = true;
          continue;
        }
        ask.patch = patch;
      }
    } else if (r.patch !== undefined) {
      changed = true;
    }
    const prevIdx = byId.get(ask.id);
    if (prevIdx !== undefined) {
      out.splice(prevIdx, 1);
      changed = true;
      for (const [k, v] of byId) {
        if (v > prevIdx) byId.set(k, v - 1);
      }
    }
    byId.set(ask.id, out.length);
    out.push(ask);
  }
  const fitted = fitAsks(out, true);
  if (fitted === null) return null;
  return { asks: fitted.asks, changed: changed || fitted.changed };
}

type ReadAsksOutcome =
  | { kind: "missing" }
  | { kind: "ok"; raw: string }
  | { kind: "tooLarge" }
  | { kind: "blocked"; reason: string; errorCode: string };

async function readAsksFileAsync(path: string): Promise<ReadAsksOutcome> {
  let handle;
  try {
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
    handle = await open(path, flags);
  } catch (error) {
    const c = safeErrorCode(error);
    if (c === "ENOENT") return { kind: "missing" };
    return { kind: "blocked", reason: "open_failed", errorCode: c };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: "blocked", reason: "non_regular", errorCode: "EINVAL" };
    if (st.size > MAX_MCP_ASKS_BYTES) return { kind: "tooLarge" };
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, MAX_MCP_ASKS_BYTES + 1 - total), null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_MCP_ASKS_BYTES) return { kind: "tooLarge" };
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { kind: "ok", raw: Buffer.concat(chunks, total).toString("utf8") };
  } catch (error) {
    return { kind: "blocked", reason: "read_failed", errorCode: safeErrorCode(error) };
  } finally {
    await handle.close().catch(() => {});
  }
}

function formatServerSummary(name: string, raw: Record<string, unknown>, isUpdate: boolean, reason: string): string {
  const lang = stationLang();
  const say = (key: string, args: Record<string, unknown> = {}) => tr(lang, `station.mcp.summary.${key}`, args);
  const transport = raw.type === "http" ? "HTTP" : raw.type === "sse" ? "SSE" : "stdio";
  const lines: string[] = [say(isUpdate ? "update" : "register", { name, transport })];
  if (transport === "stdio") {
    const cmd = typeof raw.command === "string" ? raw.command : "";
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string").join(" ") : "";
    lines.push(say("command", { command: args ? `${cmd} ${args}` : cmd }));
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      const keys = Object.entries(raw.env as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => `${k}=${maskValue(v as string)}`);
      if (keys.length > 0) lines.push(say("env", { keys: keys.map((k) => `\`${k}\``).join(", ") }));
    }
  } else {
    const url = typeof raw.url === "string" ? raw.url : "";
    lines.push(say("url", { url }));
    if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
      const keys = Object.entries(raw.headers as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => `${k}: ${maskValue(v as string)}`);
      if (keys.length > 0) lines.push(say("headers", { keys: keys.map((k) => `\`${k}\``).join(", ") }));
    }
  }
  lines.push(say("flags", { enabled: say(raw.enabled === false ? "no" : "yes"), shared: say(raw.shared === true ? "yes" : "no") }));
  if (reason) lines.push(say("note", { reason }));
  lines.push("", say("approve"));
  return lines.join("\n");
}

/// What a remove or reload card says: its title, the reason, and that an owner or admin must confirm.
function formatChange(title: string, reason: string): string {
  const lang = stationLang();
  const lines = [title];
  if (reason) lines.push(tr(lang, "station.mcp.summary.note", { reason }));
  lines.push("", tr(lang, "station.mcp.summary.approve"));
  return lines.join("\n");
}

export class ManagedMcpAsks {
  readonly #d: ManagedMcpAsksDeps;
  readonly #file: PrivateFile | null;
  readonly #uncommitted = new Set<string>();
  #asks: McpAsk[] = [];
  #loaded: boolean;
  #loading: Promise<void> | null = null;
  #storageBlocked = false;
  #dirty = false;
  #mutationSeq = 0;
  #persistedSeq = 0;
  #needsReconcile = false;

  constructor(d: ManagedMcpAsksDeps) {
    this.#d = d;
    this.#file = d.data !== undefined ? new PrivateFile(join(d.data, "mcp-asks.json")) : null;
    this.#loaded = this.#file === null;
  }

  async #setAsideAsync(reason: "oversized" | "invalid_json"): Promise<void> {
    this.#asks = [];
    if (this.#file === null) return;
    try {
      await rename(this.#file.path, `${this.#file.path}.corrupt`);
      this.#storageBlocked = false;
      this.#dirty = false;
      this.#persistedSeq = this.#mutationSeq;
      this.#needsReconcile = false;
      log.warn("mcp", "set aside unreadable MCP confirmation cards", { reason });
    } catch (error) {
      this.#storageBlocked = true;
      log.warn("mcp", "failed to set aside unreadable MCP confirmation cards", { reason, code: safeErrorCode(error) });
    }
  }

  #reconcileEntries(thread: number | undefined): boolean {
    if (!this.#d.cards.isPending) return false;
    let changed = false;
    let hadUnknown = false;
    for (const a of this.#asks) {
      if (a.state !== "asked" || this.#uncommitted.has(a.id)) continue;
      if (thread !== undefined && a.thread !== thread) continue;
      if (a.thread === null || a.ts === null) {
        a.state = "declined";
        delete a.patch;
        changed = true;
        continue;
      }
      let alive: boolean;
      try {
        alive = this.#d.cards.isPending(a.thread, a.ts, a.id);
      } catch (error) {
        hadUnknown = true;
        log.warn("mcp", "failed to check pending MCP confirmation card", { reason: "store_check_failed", code: safeErrorCode(error) });
        continue;
      }
      if (!alive) {
        a.state = "declined";
        delete a.patch;
        changed = true;
      }
    }
    if (hadUnknown) {
      this.#needsReconcile = true;
    } else if (thread === undefined) {
      this.#needsReconcile = false;
    }
    return changed;
  }

  #markDirty(): void {
    this.#mutationSeq += 1;
    this.#dirty = true;
  }

  /// Reconcile live pending asks for `thread` (or all threads when omitted or after a prior store error)
  /// against SQLite, scrubbing secrets from confirmed-ended cards and retrying dirty writes.
  pruneEnded(thread?: number): void {
    if (!this.#loaded || this.#storageBlocked) return;
    const scope = this.#needsReconcile ? undefined : thread;
    if (scope !== undefined && !this.#asks.some((x) => x.state === "asked" && !this.#uncommitted.has(x.id) && x.thread === scope)) {
      if (this.#dirty && !this.#file?.writing()) this.#saveSoon();
      return;
    }
    if (this.#reconcileEntries(scope)) {
      this.#markDirty();
      this.#saveSoon();
    } else if (this.#dirty && !this.#file?.writing()) {
      this.#saveSoon();
    }
  }

  /// Reload persisted asks from disk after handover completes (before doors open). Serializes concurrent calls.
  async load(): Promise<void> {
    if (this.#file === null) return;
    if (this.#loading !== null) return this.#loading;
    this.#loading = this.#loadOnce().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }

  async #loadOnce(): Promise<void> {
    if (this.#file === null) return;
    await this.#file.written();
    const outcome = await readAsksFileAsync(this.#file.path);
    if (outcome.kind === "missing") {
      this.#asks = [];
      this.#storageBlocked = false;
      this.#dirty = false;
      this.#persistedSeq = this.#mutationSeq;
      this.#needsReconcile = false;
      this.#loaded = true;
      return;
    }
    if (outcome.kind === "blocked") {
      this.#asks = [];
      this.#storageBlocked = true;
      this.#loaded = true;
      log.warn("mcp", "failed to load MCP confirmation cards", { reason: outcome.reason, code: outcome.errorCode });
      return;
    }
    if (outcome.kind === "tooLarge") {
      await this.#setAsideAsync("oversized");
      this.#loaded = true;
      return;
    }
    const parsed = parseMcpAsks(outcome.raw);
    if (parsed === null) {
      await this.#setAsideAsync("invalid_json");
      this.#loaded = true;
      return;
    }
    this.#asks = parsed.asks;
    this.#storageBlocked = false;
    this.#loaded = true;
    this.#needsReconcile = false;
    const reconciled = this.#reconcileEntries(undefined);
    if (parsed.changed || reconciled) {
      this.#markDirty();
      await this.#saveBestEffort();
    } else {
      this.#dirty = false;
      this.#persistedSeq = this.#mutationSeq;
    }
  }

  /// Resolves once pending writes finish, retrying any pending reconcile or dirty scrub (handover drain).
  async written(): Promise<void> {
    if (this.#file === null) return;
    await this.#file.written();
    if (this.#loaded && !this.#storageBlocked && this.#needsReconcile) {
      if (this.#reconcileEntries(undefined)) this.#markDirty();
    }
    if (this.#loaded && !this.#storageBlocked && this.#dirty) {
      await this.#saveBestEffort();
      await this.#file.written();
    }
  }

  async #saveStrict(): Promise<void> {
    if (this.#file === null) return;
    const fitted = fitAsks(this.#asks, false);
    if (fitted === null) {
      throw new Error("MCP confirmation card store exceeded size limit");
    }
    this.#asks = fitted.asks;
    const snapSeq = this.#mutationSeq;
    const serialized = JSON.stringify(this.#asks);
    if (Buffer.byteLength(serialized, "utf8") > MAX_MCP_ASKS_BYTES) {
      throw new Error("MCP confirmation card store exceeded size limit");
    }
    await this.#file.write(serialized);
    if (snapSeq > this.#persistedSeq) this.#persistedSeq = snapSeq;
    this.#dirty = this.#persistedSeq < this.#mutationSeq;
  }

  async #saveBestEffort(): Promise<void> {
    if (this.#file === null || !this.#loaded || this.#storageBlocked) return;
    try {
      await this.#saveStrict();
    } catch (error) {
      this.#dirty = true;
      log.warn("mcp", "failed to save MCP confirmation cards", { reason: "write_failed", code: safeErrorCode(error) });
    }
  }

  #saveSoon(): void {
    void this.#saveBestEffort();
  }

  async tool(session: string, rawArgs: Json): Promise<Json> {
    const nested = rawArgs?.args && typeof rawArgs.args === "object" && !Array.isArray(rawArgs.args)
      ? (rawArgs.args as Record<string, unknown>)
      : null;
    const args: Record<string, unknown> = nested !== null
      ? { ...rawArgs, ...nested, args: nested.args }
      : { ...rawArgs };
    const action = typeof args?.action === "string" ? args.action.trim() : "";
    if (action === "list") {
      if (this.#loaded && !this.#storageBlocked && this.#dirty && !this.#file?.writing()) this.#saveSoon();
      return { servers: this.#d.managedMcp.view() };
    }
    const ws = this.#d.wsOf(session);
    if (ws === null) throw new Error("this chat is of no workspace here");
    const reason = typeof args?.reason === "string" ? args.reason.trim().slice(0, 400) : "";

    if (action === "upsert") {
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      if (name === "") throw new Error("name is required for upsert");
      const entry = this.#buildEntry(args);
      const current = managedMcpConfig(this.#d.config.raw());
      const isUpdate = Object.prototype.hasOwnProperty.call(current, name);
      const patch: Record<string, unknown> = { [name]: entry };
      // Validate up front so invalid configs fail immediately without posting an approval card.
      mergeManagedMcpPatch(current, patch);
      const text = formatServerSummary(name, entry, isUpdate, reason);
      return await this.#postAsk(session, ws, "upsert", name, patch, text);
    }

    if (action === "remove") {
      const name = typeof args?.name === "string" ? args.name.trim() : "";
      if (name === "") throw new Error("name is required for remove");
      const current = managedMcpConfig(this.#d.config.raw());
      if (!Object.prototype.hasOwnProperty.call(current, name)) {
        throw new Error(`no managed MCP server named "${name}" on this station`);
      }
      const patch: Record<string, unknown> = { [name]: null };
      return await this.#postAsk(session, ws, "remove", name, patch, formatChange(tr(stationLang(), "station.mcp.summary.remove", { name }), reason));
    }

    if (action === "reload") {
      const name = typeof args?.name === "string" && args.name.trim() !== "" ? args.name.trim() : null;
      if (name !== null) {
        const current = managedMcpConfig(this.#d.config.raw());
        if (!Object.prototype.hasOwnProperty.call(current, name)) {
          throw new Error(`no managed MCP server named "${name}" on this station`);
        }
      }
      return await this.#postAsk(session, ws, "reload", name, undefined, formatChange(name ? tr(stationLang(), "station.mcp.summary.reloadOne", { name }) : tr(stationLang(), "station.mcp.summary.reloadAll"), reason));
    }

    throw new Error("action must be one of list, upsert, remove, reload");
  }

  #buildEntry(args: Json): Record<string, unknown> {
    const raw = args?.server && typeof args.server === "object" && !Array.isArray(args.server)
      ? (args.server as Record<string, unknown>)
      : (args as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    if (raw.type === "http" || raw.type === "sse") {
      out.type = raw.type;
      if (typeof raw.url === "string") out.url = raw.url;
      if (raw.headers !== undefined) out.headers = raw.headers;
    } else {
      if (typeof raw.command === "string") out.command = raw.command;
      if (raw.args !== undefined) out.args = raw.args;
      if (raw.env !== undefined) out.env = raw.env;
    }
    if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
    if (typeof raw.shared === "boolean") out.shared = raw.shared;
    return out;
  }

  async #postAsk(
    session: string,
    ws: string,
    action: McpAskAction,
    name: string | null,
    patch: Record<string, unknown> | undefined,
    text: string,
  ): Promise<Json> {
    if (!this.#loaded || this.#storageBlocked) {
      await this.load();
      if (this.#storageBlocked) {
        throw new Error("cannot persist MCP confirmation cards: storage is unavailable");
      }
    }
    if (this.#needsReconcile && this.#reconcileEntries(undefined)) {
      this.#markDirty();
    }
    const lang = stationLang();
    const confirmLabel = tr(lang, "station.mcp.card.confirm");
    const a: McpAsk = {
      id: `mcp_${randomBytes(6).toString("hex")}`,
      session,
      ws,
      action,
      name,
      ...(patch !== undefined ? { patch } : {}),
      // The label as this card words it: a decision is compared to it (`chosen`), whatever language the station speaks now.
      confirmLabel,
      state: "asked",
      thread: null,
      ts: null,
      by: null,
    };
    const probe: McpAsk = { ...a, thread: MAX_INT32, ts: "9999999999999.999999" };
    if (fitAsks([...this.#asks, probe], false) === null) {
      throw new Error("MCP confirmation card store is full; decide existing pending cards first");
    }
    const card = {
      type: "options",
      options: [
        { id: "confirm", label: confirmLabel, detail: tr(lang, "station.mcp.card.confirmDetail"), action: "close", recommended: true },
        { id: "decline", label: tr(lang, "station.mcp.card.decline"), detail: tr(lang, "station.mcp.card.declineDetail"), action: "close" },
      ],
      mcpServer: { ask: a.id, action, name },
    };
    const posted = await this.#d.cards.post(session, text, card);
    if (posted === null) throw new Error("cannot post confirmation card");
    if (validAskThread(posted.thread) === null || typeof posted.ts !== "string" || posted.ts === "") {
      try { this.#d.cards.withdraw?.(session, posted.thread, posted.ts); } catch {}
      throw new Error("cannot persist MCP confirmation card: invalid posted card location");
    }
    a.thread = posted.thread;
    a.ts = posted.ts;
    const replaced = this.#asks.filter((x) => x.session === session && x.thread === a.thread && x.state === "asked");
    const next = fitAsks([...this.#asks.filter((x) => !(x.session === session && x.thread === a.thread && x.state === "asked")), a], false);
    if (next === null) {
      try { this.#d.cards.withdraw?.(session, posted.thread, posted.ts); } catch {}
      throw new Error("MCP confirmation card store is full; decide existing pending cards first");
    }
    this.#uncommitted.add(a.id);
    this.#asks = next.asks;
    this.#markDirty();
    try {
      await this.#saveStrict();
      this.#uncommitted.delete(a.id);
      if (this.#reconcileEntries(a.thread)) {
        this.#markDirty();
        this.#saveSoon();
      }
    } catch (error) {
      this.#uncommitted.delete(a.id);
      const still = this.#asks.filter((x) => x.id !== a.id);
      if (!still.some((x) => x.session === session && x.thread === a.thread && x.state === "asked")) {
        const seen = new Set(still.map((x) => x.id));
        for (const old of replaced) {
          if (!seen.has(old.id)) {
            still.push(old);
            seen.add(old.id);
          }
        }
      }
      this.#asks = still;
      this.#markDirty();
      try { this.#d.cards.withdraw?.(session, posted.thread, posted.ts); } catch {}
      log.warn("mcp", "failed to save MCP confirmation cards", { reason: "write_failed", code: safeErrorCode(error) });
      throw new Error("cannot persist MCP confirmation card");
    }
    return {
      ask: a.id,
      card: "posted",
      say: `A confirmation card is in this chat: a workspace owner or admin must approve it (${confirmLabel}) before the MCP change takes effect. End your turn with need_human or wait for their decision.`,
    };
  }

  #askAt(card: Json, at: CardAt): McpAsk | null {
    const id = card?.mcpServer?.ask;
    if (typeof id !== "string" || this.#uncommitted.has(id)) return null;
    const a = this.#asks.find((x) => x.id === id);
    return a === undefined || a.thread !== at.thread || a.ts !== at.ts ? null : a;
  }

  may(viewer: { role: string; workspace: string | null; email: string }, card: Json, at: CardAt): CodedRefusal | null {
    const a = this.#askAt(card, at);
    if (a === null || a.state !== "asked") return new CodedRefusal("This MCP confirmation card is no longer pending.", { errorCode: code("station.refused.mcp.askGone") });
    if (!managesStation(viewer) || viewer.workspace !== a.ws) return new CodedRefusal("Only workspace owners or admins can approve MCP server changes.", { errorCode: code("station.refused.mcp.approveManagersOnly") });
    return null;
  }

  /// Confirmed by the option's id when the card gives one (cards from before ids: by the label it was posted with).
  chosen(viewer: { email: string }, card: Json, option: string, at: CardAt, optionId?: string): void {
    const a = this.#askAt(card, at);
    if (a === null || a.state !== "asked") return;
    a.by = viewer.email;
    const confirmed = choiceConfirms(option, a.confirmLabel, optionId);
    if (!confirmed) {
      a.state = "declined";
      delete a.patch;
      this.#markDirty();
      this.#saveSoon();
      this.#d.notify(a.session, `${viewer.email} declined the MCP server change (${a.action}${a.name ? ` ${a.name}` : ""}): nothing was changed.`);
      return;
    }
    const patch = a.patch;
    a.state = "confirmed";
    delete a.patch;
    this.#markDirty();
    this.#saveSoon();
    if (a.action === "reload") {
      void this.#d.managedMcp.reload(a.name ?? undefined).then(
        () => this.#d.notify(a.session, `${viewer.email} approved reloading MCP server${a.name ? ` "${a.name}"` : "s"}: reload triggered.`),
        (e) => this.#d.notify(a.session, `${viewer.email} approved reloading MCP server${a.name ? ` "${a.name}"` : "s"}, but it failed: ${(e as Error).message}`),
      );
      return;
    }
    if (patch === undefined) {
      log.warn("mcp", "approved MCP confirmation card missing patch", { reason: "missing_patch" });
      this.#d.notify(a.session, `${viewer.email} approved MCP server change (${a.action}${a.name ? ` "${a.name}"` : ""}), but applying it failed: saved patch is missing`);
      return;
    }
    const before = managedMcpConfig(this.#d.config.raw());
    let next;
    try {
      next = mergeManagedMcpPatch(before, patch);
    } catch (e) {
      this.#d.notify(a.session, `${viewer.email} approved MCP server change (${a.action}${a.name ? ` "${a.name}"` : ""}), but applying it failed: ${(e as Error).message}`);
      return;
    }
    void this.#d.config.updateSoon((raw) => {
      if (Object.keys(next).length > 0) raw.mcpServers = next;
      else delete raw.mcpServers;
    }).then(
      () => this.#d.notify(a.session, `${viewer.email} approved MCP server change (${a.action}${a.name ? ` "${a.name}"` : ""}): applied.`),
      (e) => this.#d.notify(a.session, `${viewer.email} approved MCP server change (${a.action}${a.name ? ` "${a.name}"` : ""}), but applying it failed: ${(e as Error).message}`),
    );
  }
}

export const MCP_SERVERS_TOOL = {
  name: "mcp_servers",
  description: "Manage station MCP servers (list/upsert/remove/reload; stdio/http/sse, shared). Writes need card.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "upsert", "remove", "reload"] },
      args: { type: "object" },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

export function mcpServerTools(asks: ManagedMcpAsks): Tool[] {
  return [{
    ...MCP_SERVERS_TOOL,
    run: async (session, args) => JSON.stringify(await asks.tool(session, args), null, 2),
  }];
}
