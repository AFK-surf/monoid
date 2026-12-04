// The local guest API's listener: 127.0.0.1 only, never another address (AGENTS.md: no way into a station from
// outside), on while config.json says `guestApi.enabled`, its port told in `<data>/run/guest.json`. Only programs on
// this machine reach it: a request with any `Origin` (a web page) or with a `Host` other than a loopback name at its
// port (DNS rebinding) is refused before its token is looked at, and no CORS header is ever sent. Changes reach a
// guest as a stream (`GET /v1/guest/events`), never by its polling.
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { type FSWatcher, watch } from "node:fs";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { notFromHere } from "../tools/http.ts";
import type { ConfigFile } from "../ops/config.ts";
import { GUEST_BODY_MOST, type GuestApi } from "./api.ts";
import { guestApiOf, type GuestApiConfig } from "./config.ts";
import { GUEST_TOKENS_BUSY, GUEST_TOKENS_DB, GuestTokensBusy, type GuestToken, type GuestTokenCache } from "./tokens.ts";
import type { GuestChange, GuestFollow } from "./api.ts";

export const guestRunFile = (data: string) => join(data, "run", "guest.json");
/// How often an event stream says it is there, and looks at whether its token still counts.
export const GUEST_KEEPALIVE_MS = 25_000;
/// Event streams open at once, all guests together and of one token: one more is refused (429).
export const GUEST_STREAMS_MOST = 32;
export const GUEST_STREAMS_A_TOKEN = 8;
/// What a stream's reader may leave unread, queued here and in its socket, before it is cut off (a reader that does not
/// keep up holds no more).
export const GUEST_STREAM_BACKLOG_MOST = 256 * 1024;

/// An event stream: of its token, in the home workspace that token was made for, with what is told it and not yet
/// written (`pending`, `queued` bytes).
type Stream = { token: string; workspace: string; follow: GuestFollow; res: ServerResponse; end: () => void; pending: string[]; queued: number };

const NEEDED = "a guest token is needed: Authorization: Bearer sfg_… (stillfail guest token create)";

const JSON_HEAD = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

/// The words a refused request is told: where it may come from.
export const GUEST_NOT_FROM_HERE = "only programs on this machine reach the guest API, by http://127.0.0.1:<port>/v1/guest/… with no Origin header";

/// Why a request is not taken by where it comes from (null: it is): not a web page, and by a loopback name at `port`.
export const guestNotFromHere = (headers: IncomingMessage["headers"], port: number) => (notFromHere(headers, [port]) === null ? null : GUEST_NOT_FROM_HERE);

function bodyOf(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= GUEST_BODY_MOST) parts.push(chunk);
    });
    req.on("end", () => resolve(size > GUEST_BODY_MOST ? null : Buffer.concat(parts)));
    req.on("error", reject);
  });
}

export class GuestServer {
  #server: Server | null = null;
  #port = 0;
  #at: GuestApiConfig = { enabled: false, port: 0 };
  #streams = new Set<Stream>();
  /// The one subscription to the station's changes while any stream is open, and what else ends streams then: the
  /// token file changing (a token revoked by the pages or `stillfail guest`) and the home workspace changing.
  #unsubscribe: (() => void) | null = null;
  #watcher: FSWatcher | null = null;
  #unhome: (() => void) | null = null;
  #queue: Promise<void> = Promise.resolve();
  /// Whether streams' pending frames are being written (one at a time, after one look at the tokens).
  #flushing = false;
  #unlisten: (() => void) | null = null;
  #closed = false;

  readonly data: string;
  readonly config: ConfigFile;
  readonly api: GuestApi;
  readonly tokens: GuestTokenCache;
  /// The process before this one gone (a handover): a fixed port it still held is asked for again once, then.
  readonly previous: Promise<unknown>;
  constructor(data: string, config: ConfigFile, api: GuestApi, tokens: GuestTokenCache, previous: Promise<unknown> = Promise.resolve()) {
    this.data = data;
    this.config = config;
    this.api = api;
    this.tokens = tokens;
    this.previous = previous;
  }

  /// Where it listens now; 0: it does not.
  port(): number {
    return this.#server === null ? 0 : this.#port;
  }

  /// Opens it as config.json says, and follows config.json from here.
  start(): Promise<void> {
    this.#unlisten ??= this.config.listen(() => void this.apply());
    return this.apply();
  }

  /// Opens, moves or closes it as config.json says now (one change at a time).
  apply(): Promise<void> {
    const run = this.#queue.then(() => this.#apply());
    this.#queue = run.catch(() => {});
    return run;
  }

  async #apply(): Promise<void> {
    const want = this.#closed ? { enabled: false, port: 0 } : guestApiOf(this.config.raw());
    const same = want.enabled === this.#at.enabled && (!want.enabled || want.port === this.#at.port);
    if (same && (this.#server !== null) === want.enabled) return;
    await this.#shut();
    this.#at = want;
    if (!want.enabled) return;
    try {
      try {
        await this.#open(want.port);
      } catch (error) {
        // A fixed port the process before still holds while it hands over: asked for once more after it is gone.
        if (want.port === 0 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
        log.info("guest", "the guest API's port is still held; trying again once the process before is gone", { port: want.port });
        await this.previous;
        await this.#open(want.port);
      }
      log.info("guest", "the local guest API is open", { port: this.#port });
    } catch (error) {
      log.warn("guest", "the local guest API could not open", { port: want.port, error: (error as Error).message });
      this.#at = { enabled: false, port: 0 };
    }
  }

  async #open(port: number): Promise<void> {
    const server = createServer((req, res) => void this.#serve(req, res).catch((error) => {
      log.warn("guest", "a guest request failed", { error: (error as Error).message });
      if (!res.headersSent) res.writeHead(500, JSON_HEAD).end(JSON.stringify({ error: "the station failed this request" }));
      else res.destroy();
    }));
    server.headersTimeout = 30_000;
    server.requestTimeout = 60_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => log.warn("guest", "the local guest API failed", { error: e.message }));
    this.#server = server;
    this.#port = (server.address() as AddressInfo).port;
    await writePrivateSoon(guestRunFile(this.data), JSON.stringify({ port: this.#port, url: `http://127.0.0.1:${this.#port}` }) + "\n");
  }

  async #shut(): Promise<void> {
    const server = this.#server;
    if (server === null) return;
    this.#server = null;
    this.#port = 0;
    for (const s of [...this.#streams]) s.end();
    await rm(guestRunFile(this.data), { force: true }).catch(() => {});
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  /// Closes it for good (the station stopping or handing over).
  async close(): Promise<void> {
    this.#closed = true;
    this.#unlisten?.();
    this.#unlisten = null;
    await this.apply();
    this.tokens.db.close();
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: unknown) => {
      if (body === undefined) res.writeHead(status, { "cache-control": "no-store" }).end();
      else res.writeHead(status, JSON_HEAD).end(JSON.stringify(body));
    };
    const why = guestNotFromHere(req.headers, this.#port);
    if (why !== null) return void (req.resume(), send(403, { error: why }));
    const url = new URL(req.url ?? "/", "http://guest");
    if (!url.pathname.startsWith("/v1/guest/")) return void (req.resume(), send(404, { error: "the guest API is /v1/guest/…" }));
    const asked = req.headers.authorization;
    const token = await this.#counts(() => this.tokens.match(asked, this.api.host.home()));
    if (token === "busy") return void (req.resume(), send(503, { error: GUEST_TOKENS_BUSY }));
    if (token === null) return void (req.resume(), send(401, { error: NEEDED }));
    const method = req.method ?? "GET";
    if (url.pathname === "/v1/guest/events" && method === "GET") {
      req.resume();
      return this.#events(res, token.id, url.searchParams.getAll("chat"));
    }
    const body = await bodyOf(req);
    if (body === null) return send(413, { error: `a request carries at most ${GUEST_BODY_MOST} bytes` });
    // (its token looked at again once its body is in: revoked, or the home moved on meanwhile, it does nothing)
    const still = await this.#counts(() => this.tokens.current(token.id, this.api.host.home()));
    if (still === "busy") return send(503, { error: GUEST_TOKENS_BUSY });
    if (still === null || still.workspace !== token.workspace) return send(401, { error: NEEDED });
    if (url.pathname === "/v1/guest/mcp") {
      if (method !== "POST") return send(405, { error: "MCP is POST" });
      const a = await this.api.mcp(token, body);
      return send(a.status, a.body);
    }
    const a = await this.api.handle(token, method, url.pathname, url.searchParams, body, req.headers);
    send(a.status, a.body);
  }

  /// An event stream: `session` and `message` events of what this token may read, and a keepalive comment line. It ends
  /// as soon as its token no longer counts (revoked, or made for a home workspace that is not the station's now).
  async #events(res: ServerResponse, id: string, chats: string[]): Promise<void> {
    const token = await this.#counts(() => this.tokens.current(id, this.api.host.home()));
    if (token === "busy") return void res.writeHead(503, JSON_HEAD).end(JSON.stringify({ error: GUEST_TOKENS_BUSY }));
    if (token === null) return void res.writeHead(401, JSON_HEAD).end(JSON.stringify({ error: "token revoked" }));
    const mine = [...this.#streams].filter((x) => x.token === id).length;
    if (this.#streams.size >= GUEST_STREAMS_MOST || mine >= GUEST_STREAMS_A_TOKEN) {
      const most = mine >= GUEST_STREAMS_A_TOKEN ? `${GUEST_STREAMS_A_TOKEN} of one token's` : `${GUEST_STREAMS_MOST}`;
      return void res.writeHead(429, JSON_HEAD).end(JSON.stringify({ error: `at most ${most} guest event streams are open at once: close one first` }));
    }
    let follow: GuestFollow;
    try {
      follow = this.api.follow(token, chats);
    } catch (e) {
      const status = (e as { status?: number }).status ?? 400;
      return void res.writeHead(status, JSON_HEAD).end(JSON.stringify({ error: (e as Error).message }));
    }
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
    // (the moment a revoked token's stream ends, too)
    const beat = wall.every(GUEST_KEEPALIVE_MS, () => { // timer: a heartbeat on a guest's event stream
      this.#tell(stream, ": keepalive\n\n");
      this.#flush();
    });
    const stream: Stream = {
      token: id,
      workspace: token.workspace,
      pending: [],
      queued: 0,
      follow,
      res,
      end: () => {
        // (what was queued for it is never written once it ends)
        stream.pending.length = 0;
        stream.queued = 0;
        if (!this.#streams.delete(stream)) return;
        beat();
        if (!res.writableEnded) res.end();
        if (this.#streams.size === 0) this.#quiet();
      },
    };
    this.#streams.add(stream);
    res.once("close", stream.end);
    this.#listen();
    this.#tell(stream, ": open\n\n");
    this.#flush();
  }

  /// What a token check says: the token, none, or `busy` (another process writing the tokens now). Tokens that cannot
  /// be read for any other reason count for no one.
  async #counts(look: () => Promise<GuestToken | null>): Promise<GuestToken | null | "busy"> {
    try {
      return await look();
    } catch (error) {
      if (error instanceof GuestTokensBusy) return "busy";
      log.warn("guest", "the guest tokens were not read: no token counts", { error: (error as Error).message });
      return null;
    }
  }

  /// Queues a frame for a stream, cutting off one whose reader left too much unread (queued here and in its socket).
  #tell(stream: Stream, text: string): void {
    if (!this.#streams.has(stream) || stream.res.writableEnded) return;
    const bytes = Buffer.byteLength(text);
    if (stream.queued + stream.res.writableLength + bytes > GUEST_STREAM_BACKLOG_MOST) {
      stream.res.destroy();
      stream.end();
      return;
    }
    stream.pending.push(text);
    stream.queued += bytes;
  }

  /// Writes every stream's queued frames, in the order they were told, once per batch after one look at whether each
  /// stream's token still counts: nothing told after a revoke or a move of the home is written.
  #flush(): void {
    if (this.#flushing) return;
    this.#flushing = true;
    void (async () => {
      try {
        while ([...this.#streams].some((s) => s.pending.length > 0)) {
          await this.#recheck();
          for (const s of this.#streams) {
            const out = s.pending.splice(0);
            s.queued = 0;
            for (const text of out) if (!s.res.writableEnded) s.res.write(text);
          }
        }
      } catch (error) {
        log.warn("guest", "a guest's event stream was not written", { error: (error as Error).message });
      } finally {
        this.#flushing = false;
      }
    })();
  }

  /// Ends every stream whose token is not known to count now: revoked, not of the home now, or not read (another
  /// process writing the tokens, a database that fails): a stream is told nothing it is not known to be owed. It never
  /// throws.
  async #recheck(): Promise<void> {
    const home = this.api.host.home();
    for (const s of [...this.#streams]) {
      if (s.workspace !== home) {
        s.end();
        continue;
      }
      const t = await this.#counts(() => this.tokens.current(s.token, home));
      if (t === null || t === "busy") s.end();
    }
  }

  /// While streams are open: the station's changes, each read once for all of them; the token file; the home workspace.
  #listen(): void {
    if (this.#unsubscribe !== null) return;
    this.#unsubscribe = this.api.host.subscribe((change) => this.#told(change));
    this.#unhome = this.api.host.onHomeChange(() => void this.#recheck());
    try {
      this.#watcher = watch(this.data, (_event, name) => {
        // (SQLite's journal goes as a write to the tokens is committed)
        if (name === GUEST_TOKENS_DB || name === `${GUEST_TOKENS_DB}-journal`) void this.#recheck();
      });
      this.#watcher.on("error", () => {});
    } catch (error) {
      log.warn("guest", "the guest tokens' file is not watched: a revoked token's streams end at their next event", { error: (error as Error).message });
    }
  }

  #quiet(): void {
    this.#unsubscribe?.();
    this.#unhome?.();
    this.#watcher?.close();
    this.#unsubscribe = this.#unhome = null;
    this.#watcher = null;
  }

  /// A change told as the store tells it: its chat read then, once for the home workspace, and queued for each
  /// stream of that workspace in the order the changes come (written after the tokens are looked at: `#flush`).
  #told(change: GuestChange): void {
    const home = this.api.host.home();
    if (home === null) return;
    const chat = this.api.host.chat(home, change.key);
    for (const s of [...this.#streams]) {
      if (s.workspace !== home) continue;
      const told = this.api.told(s.follow, change, chat);
      if (told !== null) this.#tell(s, `event: ${told.event}\ndata: ${JSON.stringify(told.data)}\n\n`);
    }
    this.#flush();
  }
}
