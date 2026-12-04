// The local guest API's requests (guest/server.ts takes them on 127.0.0.1 and checks where they come from and whose
// token they bear first): a program on this machine (another agent, a script) reads the station and talks in chats of
// its own as a guest, never as a member. Who it is comes from its token alone (`guest:<token id>`): any field naming a
// person in what it sends is refused, it writes, stops and archives only chats it started, and with the `guest` scope
// it reads only those too. `POST /v1/guest/mcp` serves the same as MCP tools, apart from the agents' own endpoint
// (tools/mcp.ts). Mirrors pion/station-main `station_api/src/guest_api.pion`.
import { type GuestScope, type GuestToken, guestActor } from "./tokens.ts";

/// What a request may carry at most.
export const GUEST_BODY_MOST = 1024 * 1024;
/// Chats a list gives at most, and by default; messages likewise; chats one event stream follows.
export const GUEST_CHATS_MOST = 100;
export const GUEST_CHATS_DEFAULT = 30;
export const GUEST_MESSAGES_MOST = 200;
export const GUEST_MESSAGES_DEFAULT = 50;
export const GUEST_FOLLOW_MOST = 16;
/// A chat's title and a message's words at most.
const TITLE_MOST = 120;
const KEY_MOST = 128;

/// Fields that would say who is asking: a guest is who its token is, so none is taken.
export const GUEST_IDENTITY_FIELDS = ["from", "email", "user", "createdBy", "createdBySub", "starter", "author", "sub", "role", "viewer"];
export const GUEST_IDENTITY_REFUSED = "guest API does not accept caller-supplied user identity";

export type GuestTurnState = "working" | "idle" | "all_done" | "need_human" | "waiting" | "failed";

export type GuestChat = {
  session: string; thread: number | null; title: string | null; runtime: string; model: string | null; state: GuestTurnState;
  running: boolean; archived: boolean; createdBy: string | null; updatedAt: number; need: string | null; done: string | null;
};
export type GuestMessage = { seq: number; kind: string; author: string; text: string | null; at: number; card?: unknown };
export type GuestInfo = {
  version: string; enrolled: boolean; mode: "whole" | "rig" | "unenrolled" | "removed";
  station: { id: string; name: string }; workspace: { id: string; name: string } | null;
  agents: { busy: number; warm: number; total: number }; runtimes: string[]; models: string[];
};
/// What changed, as the station tells it: a session's state, or messages in a chat.
export type GuestChange = { type: "session"; key: string } | { type: "message"; key: string; thread: number; messages: GuestMessage[] };

/// What the API needs of the station (sessions/agents.ts makes it; tests fake it).
export type GuestHost = {
  info(): Omit<GuestInfo, "guest">;
  /// The station's home workspace now; null: in none, or removed (no token counts then).
  home(): string | null;
  /// Hears the home workspace change (a token made for another one stops counting at once).
  onHomeChange(listener: () => void): () => void;
  /// Why chats cannot be made or written here now (a rig, not enrolled, removed); null: they can.
  writesRefused(): string | null;
  /// Workspace `ws`'s chats (the token's: the home it was made for), newest first: only those `by` started, or all (null).
  chats(ws: string, by: string | null, archived: boolean, limit: number): GuestChat[];
  /// A chat of workspace `ws`; null: none there.
  chat(ws: string, key: string): GuestChat | null;
  messages(ws: string, key: string, after: number | null, before: number | null, limit: number): GuestMessage[];
  /// A chat made in workspace `ws`.
  create(asked: { actor: string; title: string | null; runtime: string | null; model: string | null; key: string | null; ws: string }):
    Promise<{ session: string; thread: number; created: boolean }>;
  say(key: string, actor: string, text: string): number;
  stop(key: string): Promise<void>;
  archive(key: string, archived: boolean): Promise<void>;
  subscribe(listener: (change: GuestChange) => void): () => void;
};

export type GuestAnswer = { status: number; body: unknown };
/// What an event stream follows: the chats named (null: all it may read) of whom (null: anyone's in the home workspace).
export type GuestFollow = { keys: Set<string> | null; by: string | null };

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const refuse = (status: number, message: string): never => {
  throw new Refusal(status, message);
};
const answer = (status: number, body: unknown): GuestAnswer => ({ status, body });

const writes = (scope: GuestScope) => scope !== "read";
const readsAll = (scope: GuestScope) => scope !== "guest";

/// The text of an optional string field; refused when it is something else.
function str(o: Record<string, unknown>, k: string, most = TITLE_MOST): string | null {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return refuse(400, `${k} must be a string`);
  const t = v.trim();
  if ([...t].length > most) refuse(400, `${k} is at most ${most} characters`);
  return t === "" ? null : t;
}

/// The body as an object, any identity field refused.
export function guestInput(body: Buffer | string): Record<string, unknown> {
  const text = body.toString();
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return refuse(400, "invalid JSON");
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return refuse(400, "the body must be a JSON object");
  refuseIdentity(v as Record<string, unknown>);
  return v as Record<string, unknown>;
}

export function refuseIdentity(o: Record<string, unknown>): void {
  if (GUEST_IDENTITY_FIELDS.some((k) => Object.prototype.hasOwnProperty.call(o, k))) refuse(400, GUEST_IDENTITY_REFUSED);
}

const int = (v: string | null, fallback: number, most: number): number => {
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) return refuse(400, "limit must be a positive integer");
  return Math.min(n, most);
};
const seq = (v: string | null, k: string): number | null => {
  if (v === null) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : refuse(400, `${k} must be a non-negative integer`);
};

export class GuestApi {
  readonly host: GuestHost;
  constructor(host: GuestHost) {
    this.host = host;
  }

  /// The chat `key`, if this token may read it.
  #readable(token: GuestToken, key: string): GuestChat {
    const chat = this.host.chat(token.workspace, key);
    if (chat === null) return refuse(404, `unknown chat ${key}`);
    if (!readsAll(token.scope) && chat.createdBy !== guestActor(token.id)) refuse(403, "this token reads only the chats it started");
    return chat;
  }

  /// The chat `key`, if this token may write in it: only one it started, whatever its scope.
  #own(token: GuestToken, key: string): GuestChat {
    if (!writes(token.scope)) refuse(403, "this token only reads");
    const why = this.host.writesRefused();
    if (why !== null) refuse(403, why);
    const chat = this.host.chat(token.workspace, key);
    if (chat === null) return refuse(404, `unknown chat ${key}`);
    if (chat.createdBy !== guestActor(token.id)) refuse(403, "a guest writes, stops and archives only the chats it started");
    return chat;
  }

  info(token: GuestToken): GuestInfo & { guest: { id: string; label: string; scope: GuestScope } } {
    return { ...this.host.info(), guest: { id: token.id, label: token.label, scope: token.scope } };
  }

  list(token: GuestToken, q: { limit: string | null; archived: string | null }) {
    const limit = int(q.limit, GUEST_CHATS_DEFAULT, GUEST_CHATS_MOST);
    if (q.archived !== null && q.archived !== "0" && q.archived !== "1") refuse(400, "archived is 0 or 1");
    return { chats: this.host.chats(token.workspace, readsAll(token.scope) ? null : guestActor(token.id), q.archived === "1", limit) };
  }

  get(token: GuestToken, key: string) {
    return this.#readable(token, key);
  }

  messages(token: GuestToken, key: string, q: { limit: string | null; after: string | null; before: string | null }) {
    const chat = this.#readable(token, key);
    const limit = int(q.limit, GUEST_MESSAGES_DEFAULT, GUEST_MESSAGES_MOST);
    return { session: chat.session, thread: chat.thread, messages: this.host.messages(token.workspace, key, seq(q.after, "after"), seq(q.before, "before"), limit) };
  }

  async create(token: GuestToken, i: Record<string, unknown>, idempotency: string | null): Promise<GuestAnswer> {
    refuseIdentity(i);
    if (!writes(token.scope)) refuse(403, "this token only reads");
    const why = this.host.writesRefused();
    if (why !== null) refuse(403, why);
    const text = i.text === undefined || i.text === null ? "" : typeof i.text === "string" ? i.text : refuse(400, "text must be a string");
    // (a chat's effort and preset are not a guest's to choose yet: the Pion station makes no chat with them)
    for (const k of ["effort", "preset"]) if (i[k] !== undefined && i[k] !== null) refuse(400, `${k} is not offered to guest chats: leave it out`);
    const key = str(i, "key", KEY_MOST) ?? (idempotency === null ? null : idempotency.trim() === "" ? null : idempotency.trim().slice(0, KEY_MOST));
    const actor = guestActor(token.id);
    let made;
    try {
      made = await this.host.create({
        actor, title: str(i, "title"), runtime: str(i, "runtime", 40), model: str(i, "model", 200),
        key: key === null ? null : `${actor}:${key}`, ws: token.workspace,
      });
    } catch (e) {
      if (e instanceof Refusal) throw e;
      return refuse(400, (e as Error).message);
    }
    if (made.created && text.trim() !== "") {
      try {
        this.host.say(made.session, actor, text);
      } catch (e) {
        // (the chat is there: its session told, so the guest says its first message again rather than making another)
        return answer(502, { error: `the chat was made but its first message was not said (${(e as Error).message}): send it with POST /v1/guest/chats/:key/messages`, session: made.session });
      }
    }
    const chat = this.host.chat(token.workspace, made.session);
    return answer(made.created ? 201 : 200, { session: made.session, thread: made.thread, title: chat?.title ?? null, state: chat?.state ?? "idle", createdBy: actor });
  }

  send(token: GuestToken, key: string, i: Record<string, unknown>) {
    refuseIdentity(i);
    this.#own(token, key);
    if (typeof i.text !== "string" || i.text.trim() === "") return refuse(400, "text must be a non-empty string");
    try {
      return { seq: this.host.say(key, guestActor(token.id), i.text) };
    } catch (e) {
      return refuse(409, (e as Error).message);
    }
  }

  async stop(token: GuestToken, key: string, i: Record<string, unknown>) {
    refuseIdentity(i);
    this.#own(token, key);
    await this.host.stop(key);
    return { ok: true };
  }

  async archive(token: GuestToken, key: string, i: Record<string, unknown>) {
    refuseIdentity(i);
    this.#own(token, key);
    const archived = i.archived === undefined ? true : typeof i.archived === "boolean" ? i.archived : refuse(400, "archived must be a boolean");
    await this.host.archive(key, archived);
    return { ok: true, archived };
  }

  /// What an event stream of this token follows (`chat` named again for each, at most `GUEST_FOLLOW_MOST`).
  follow(token: GuestToken, chats: string[]): GuestFollow {
    if (chats.length > GUEST_FOLLOW_MOST) refuse(400, `an event stream follows at most ${GUEST_FOLLOW_MOST} chats`);
    for (const key of chats) this.#readable(token, key);
    return { keys: chats.length === 0 ? null : new Set(chats), by: readsAll(token.scope) ? null : guestActor(token.id) };
  }

  /// A change as this stream is told it (`event`, `data`), or nothing when it is not this stream's. `chat`: the change's
  /// chat as `host.chat` reads it in the stream's workspace, read once for every stream as the change is told.
  told(follow: GuestFollow, change: GuestChange, chat: GuestChat | null): { event: string; data: unknown } | null {
    if (follow.keys !== null && !follow.keys.has(change.key)) return null;
    if (chat === null || (follow.by !== null && chat.createdBy !== follow.by)) return null;
    // (a message of another chat the session is in, or was: only its own chat's are a guest's)
    if (change.type === "message" && change.thread !== chat.thread) return null;
    return change.type === "session"
      ? { event: "session", data: chat }
      : { event: "message", data: { session: chat.session, thread: change.thread, messages: change.messages } };
  }

  /// A REST request after its token was taken; `path` without its query. Event streams and MCP are the server's.
  async handle(token: GuestToken, method: string, path: string, query: URLSearchParams, body: Buffer, headers: Record<string, string | string[] | undefined>): Promise<GuestAnswer> {
    try {
      const chat = /^\/v1\/guest\/chats\/([^/]+)(\/messages|\/stop|\/archive)?$/.exec(path);
      const key = chat === null ? null : decodeURIComponent(chat[1]!);
      const q = (k: string) => query.get(k);
      if (path === "/v1/guest/info" && method === "GET") return answer(200, this.info(token));
      if (path === "/v1/guest/chats" && method === "GET") return answer(200, this.list(token, { limit: q("limit"), archived: q("archived") }));
      if (path === "/v1/guest/chats" && method === "POST") {
        const idem = headers["idempotency-key"];
        return await this.create(token, guestInput(body), typeof idem === "string" ? idem : null);
      }
      if (key !== null && chat![2] === undefined && method === "GET") return answer(200, this.get(token, key));
      if (key !== null && chat![2] === "/messages" && method === "GET") return answer(200, this.messages(token, key, { limit: q("limit"), after: q("after"), before: q("before") }));
      if (key !== null && chat![2] === "/messages" && method === "POST") return answer(200, this.send(token, key, guestInput(body)));
      if (key !== null && chat![2] === "/stop" && method === "POST") return answer(200, await this.stop(token, key, guestInput(body)));
      if (key !== null && chat![2] === "/archive" && method === "POST") return answer(200, await this.archive(token, key, guestInput(body)));
      return answer(404, { error: `no route ${method} ${path}` });
    } catch (e) {
      if (e instanceof Refusal) return answer(e.status, { error: e.message });
      if (e instanceof URIError) return answer(400, { error: "bad chat key" });
      throw e;
    }
  }

  // ── MCP ──

  /// The tools a token is offered: the reading ones always, the writing ones where it writes.
  tools(token: GuestToken) {
    return GUEST_TOOLS.filter((t) => writes(token.scope) || !t.writes).map(({ writes: _w, ...t }) => t);
  }

  /// One JSON-RPC 2.0 request of `POST /v1/guest/mcp`; null: a notification (answered 202).
  async mcp(token: GuestToken, body: Buffer): Promise<GuestAnswer> {
    let m: any;
    try {
      m = JSON.parse(body.toString());
    } catch {
      return answer(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    if (m === null || typeof m !== "object" || Array.isArray(m)) return answer(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
    if (!("id" in m)) return answer(202, undefined);
    const reply = (rest: Record<string, unknown>) => answer(200, { jsonrpc: "2.0", id: m.id, ...rest });
    const params = m.params !== null && typeof m.params === "object" ? m.params : {};
    switch (m.method) {
      case "initialize":
        return reply({ result: { protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "still.fail-guest", version: "1" } } });
      case "ping":
        return reply({ result: {} });
      case "tools/list":
        return reply({ result: { tools: this.tools(token) } });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = params.arguments !== null && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
        const tool = GUEST_TOOLS.find((t) => t.name === name);
        if (tool === undefined) return reply({ error: { code: -32602, message: `unknown tool ${name}` } });
        const text = (v: unknown) => reply({ result: { content: [{ type: "text", text: JSON.stringify(v) }] } });
        try {
          refuseIdentity(args);
          if (tool.writes && !writes(token.scope)) refuse(403, "this token only reads");
          const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : args[k] === undefined || args[k] === null ? null : String(args[k]));
          const need = (k: string) => s(k) ?? refuse(400, `${k} is required`);
          switch (name) {
            case "guest_info": return text(this.info(token));
            case "guest_chat_list": return text(this.list(token, { limit: s("limit"), archived: args.archived === true ? "1" : "0" }));
            case "guest_chat_get": return text(this.get(token, need("chat")));
            case "guest_chat_messages": return text(this.messages(token, need("chat"), { limit: s("limit"), after: s("after"), before: s("before") }));
            case "guest_chat_create": {
              const { key, ...rest } = args;
              const made = await this.create(token, { ...rest, ...(key !== undefined ? { key } : {}) }, null);
              // (a chat made whose first message was not said is an error that still names its session)
              return made.status >= 400 ? reply({ result: { content: [{ type: "text", text: JSON.stringify(made.body) }], isError: true } }) : text(made.body);
            }
            case "guest_chat_send": return text(this.send(token, need("chat"), { text: args.text }));
            case "guest_chat_stop": return text(await this.stop(token, need("chat"), {}));
            default: return text(await this.archive(token, need("chat"), args.archived === undefined ? {} : { archived: args.archived }));
          }
        } catch (e) {
          const message = e instanceof Refusal ? e.message : (e as Error).message;
          return reply({ result: { content: [{ type: "text", text: message }], isError: true } });
        }
      }
      default:
        return reply({ error: { code: -32601, message: `method not found: ${m.method}` } });
    }
  }
}

const chatParam = { chat: { type: "string", description: "The chat's session key." } };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

/// The guest MCP tools: never the agents' own (tools/mcp.ts), never declared to an agent, so not weighed with theirs.
const guestTool = (name: string, description: string, inputSchema: unknown, writes: boolean) => ({ name, description, inputSchema, writes });
export const GUEST_TOOLS: { name: string; description: string; inputSchema: unknown; writes: boolean }[] = [
  guestTool("guest_info", "This station as a guest sees it: version, workspace, agents, runtimes and models.", obj({}), false),
  guestTool("guest_chat_list", "Chats this token may read, newest first.", obj({ limit: { type: "integer" }, archived: { type: "boolean" } }), false),
  guestTool("guest_chat_get", "One chat and its turn state.", obj(chatParam, ["chat"]), false),
  guestTool("guest_chat_messages", "A chat's messages, oldest first.", obj({ ...chatParam, limit: { type: "integer" }, after: { type: "integer" }, before: { type: "integer" } }, ["chat"]), false),
  guestTool("guest_chat_create", "Start a guest chat, optionally with its first message; the same key returns the same chat.", obj({ text: { type: "string" }, title: { type: "string" }, runtime: { type: "string" }, model: { type: "string" }, key: { type: "string" } }), true),
  guestTool("guest_chat_send", "Write in a guest chat this token started.", obj({ ...chatParam, text: { type: "string" } }, ["chat", "text"]), true),
  guestTool("guest_chat_stop", "Stop the turn of a guest chat this token started.", obj(chatParam, ["chat"]), true),
  guestTool("guest_chat_archive", "Archive (or restore) a guest chat this token started.", obj({ ...chatParam, archived: { type: "boolean" } }, ["chat"]), true),
];
