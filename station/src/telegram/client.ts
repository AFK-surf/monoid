// Telegram Bot API client (https://core.telegram.org/bots/api): JSON over HTTPS to one fixed origin, the bot's token in
// the URL path as the API wants it. So no error, log line or message ever carries a URL: an error says the method, the
// HTTP status and Telegram's own description, and anything a failed `fetch` says is scrubbed of the token.
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";

type Json = any;

export const API_ORIGIN = "https://api.telegram.org";
/// A long poll's own wait (`getUpdates` `timeout`), seconds; the request's deadline is this and ten more.
export const POLL_SECONDS = 50;
export const POLL_DEADLINE_MS = 60_000;
export const API_DEADLINE_MS = 30_000;
/// Telegram's limits for a bot: what it downloads, and what it uploads (photos by their own, smaller one).
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/// What a token looks like: the bot's id, a colon, a secret.
export const TOKEN_RE = /^\d{5,20}:[A-Za-z0-9_-]{30,64}$/;
/// What a file's `file_path` looks like: it is put in a URL, so nothing that climbs out of its directory.
const FILE_PATH_RE = /^[A-Za-z0-9_./-]+$/;

export type FetchLike = typeof fetch;

export const WORKING_EMOJI = "👀";

/// `setMessageReaction`'s parameters: the working 👀 on a message, or none.
export const reactionParams = (chat: number, message: number, on: boolean): Record<string, Json> => ({
  chat_id: chat,
  message_id: message,
  reaction: on ? [{ type: "emoji", emoji: WORKING_EMOJI }] : [],
});

export class TelegramApiError extends Error {
  readonly method: string;
  readonly status: number;
  readonly description: string;
  /// Seconds Telegram asks to wait (`parameters.retry_after`), as a 429 says it.
  readonly retryAfter: number | null;
  /// The supergroup a group became (`parameters.migrate_to_chat_id`), as a 400 says it.
  readonly migrateTo: string | null;
  constructor(method: string, status: number, description: string, retryAfter: number | null = null, migrateTo: string | null = null) {
    super(`Telegram ${method}: ${status} ${description}`);
    this.name = "TelegramApiError";
    this.method = method;
    this.status = status;
    this.description = description;
    this.retryAfter = retryAfter;
    this.migrateTo = migrateTo;
  }
}

/// The seconds a `Retry-After` header asks (a proxy's 429 may carry no JSON): plain digits only, so no date, sign, fraction or list.
export const retryAfterHeader = (v: string | null): number | null => {
  const t = (v ?? "").trim();
  return /^[0-9]{1,9}$/.test(t) ? Number(t) : null;
};

/// Whether a refused request means the token is no good: a Bot API method answered 401 or 404. A file's download is no
/// such method: its 404 is also a path gone.
export const tokenRefused = (method: string, status: number): boolean => method !== "download" && (status === 401 || status === 404);

/// The chat id Telegram says a group became: a whole number (or its digits as text), else none: anything else is no chat to send to.
const migrateOf = (v: unknown): string | null => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" && /^-?[0-9]+$/.test(v) ? v : null);

const deadline = (ms: number, external?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return external ? AbortSignal.any([external, timeout]) : timeout;
};

export type TelegramClientOptions = {
  token: string;
  fetch?: FetchLike;
  /// Told when a Bot API method other than `getUpdates` (whose caller decides for itself) is refused for its token.
  onTokenRefused?: (method: string) => void;
};

export class TelegramClient {
  private readonly token: string;
  private readonly doFetch: FetchLike;
  private readonly onTokenRefused: ((method: string) => void) | undefined;

  constructor(options: TelegramClientOptions) {
    this.token = options.token.trim();
    this.doFetch = options.fetch ?? fetch;
    this.onTokenRefused = options.onTokenRefused;
  }

  /// Text with this client's token taken out (a failed fetch may name its URL).
  private scrub(text: string): string {
    return this.token === "" ? text : text.replaceAll(this.token, "<token>");
  }

  private refusedBy(method: string, status: number) {
    if (method !== "getUpdates" && tokenRefused(method, status)) this.onTokenRefused?.(method);
  }

  private async send(method: string, init: RequestInit, signal: AbortSignal): Promise<Json> {
    let res: Response;
    try {
      res = await this.doFetch(`${API_ORIGIN}/bot${this.token}/${method}`, { method: "POST", redirect: "error", ...init, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      throw new TelegramApiError(method, 0, this.scrub((e as Error).message || "network error"));
    }
    const text = await res.text();
    let body: Json;
    try {
      body = JSON.parse(text);
    } catch {
      this.refusedBy(method, res.status);
      throw new TelegramApiError(method, res.status, "invalid response", res.status === 429 ? retryAfterHeader(res.headers.get("retry-after")) : null);
    }
    if (body?.ok !== true) {
      const p = body?.parameters ?? {};
      const code = typeof body?.error_code === "number" ? body.error_code : res.status;
      this.refusedBy(method, code);
      throw new TelegramApiError(
        method,
        code,
        typeof body?.description === "string" ? this.scrub(body.description) : "no description",
        typeof p.retry_after === "number" ? p.retry_after : code === 429 ? retryAfterHeader(res.headers.get("retry-after")) : null,
        migrateOf(p.migrate_to_chat_id),
      );
    }
    return body.result;
  }

  /// One Bot API method with JSON parameters.
  call<T = Json>(method: string, params: Record<string, Json> = {}, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    return this.send(method, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) }, deadline(opts.timeoutMs ?? API_DEADLINE_MS, opts.signal));
  }

  getMe(signal?: AbortSignal) {
    return this.call("getMe", {}, { signal });
  }

  getWebhookInfo(signal?: AbortSignal) {
    return this.call("getWebhookInfo", {}, { signal });
  }

  deleteWebhook(dropPending = false, signal?: AbortSignal) {
    return this.call("deleteWebhook", { drop_pending_updates: dropPending }, { signal });
  }

  /// Updates from `offset` on (all pending when null): at most 100, waiting up to `POLL_SECONDS` for one.
  getUpdates(offset: number | null, signal?: AbortSignal): Promise<Json[]> {
    return this.call("getUpdates", { ...(offset === null ? {} : { offset }), limit: 100, timeout: POLL_SECONDS, allowed_updates: ["message", "edited_message", "callback_query"] }, { signal, timeoutMs: POLL_DEADLINE_MS });
  }

  sendMessage(params: Record<string, Json>, signal?: AbortSignal) {
    return this.call("sendMessage", params, { signal });
  }

  answerCallbackQuery(id: string, text?: string, signal?: AbortSignal) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text === undefined || text === "" ? {} : { text }) }, { signal });
  }

  editMessageReplyMarkup(chat: number, message: number, markup: Json, signal?: AbortSignal) {
    return this.call("editMessageReplyMarkup", { chat_id: chat, message_id: message, reply_markup: markup }, { signal });
  }

  editMessageText(params: Record<string, Json>, signal?: AbortSignal) {
    return this.call("editMessageText", params, { signal });
  }

  sendChatAction(chat: number, thread: number | null, signal?: AbortSignal) {
    return this.call("sendChatAction", { chat_id: chat, action: "typing", ...(thread === null ? {} : { message_thread_id: thread }) }, { signal });
  }

  /// A 👀 on a message (`on`), or none.
  setMessageReaction(chat: number, message: number, on: boolean, signal?: AbortSignal) {
    return this.call("setMessageReaction", reactionParams(chat, message, on), { signal });
  }

  /// A file as a photo or a document (multipart); the Bot API takes up to `MAX_UPLOAD_BYTES`. `extra` are the form's other
  /// fields (a caption and how it is read, where it is shown, what it answers): a value that is not a string is sent as JSON.
  async sendFile(kind: "photo" | "document", chat: number, thread: number | null, file: { path: string; name: string }, signal?: AbortSignal, extra: Record<string, Json> = {}): Promise<Json> {
    const form = new FormData();
    form.set("chat_id", String(chat));
    if (thread !== null) form.set("message_thread_id", String(thread));
    for (const [k, v] of Object.entries(extra)) form.set(k, typeof v === "string" ? v : JSON.stringify(v));
    form.set(kind, new Blob([await readFile(file.path)]), basename(file.name) || "file");
    // (a stop given while the file was read asks Telegram nothing)
    signal?.throwIfAborted();
    return this.send(kind === "photo" ? "sendPhoto" : "sendDocument", { body: form }, deadline(API_DEADLINE_MS * 4, signal));
  }

  /// Photos as one album (multipart): `media` names each as `attach://photo<i>`, in `files`' order (`mediaGroupJson`).
  /// Gives the messages sent. An album takes no keyboard.
  async sendMediaGroup(chat: number, thread: number | null, files: { path: string; name: string }[], media: string, extra: Record<string, Json> = {}, signal?: AbortSignal): Promise<Json> {
    const form = new FormData();
    form.set("chat_id", String(chat));
    if (thread !== null) form.set("message_thread_id", String(thread));
    for (const [k, v] of Object.entries(extra)) form.set(k, typeof v === "string" ? v : JSON.stringify(v));
    form.set("media", media);
    for (const [i, f] of files.entries()) form.set(`photo${i}`, new Blob([await readFile(f.path)]), basename(f.name) || "file");
    signal?.throwIfAborted();
    return this.send("sendMediaGroup", { body: form }, deadline(API_DEADLINE_MS * 4, signal));
  }

  /// A file's bytes by its `file_id` (`getFile`, then its download), read as a stream and given up on at `maxBytes`.
  async download(fileId: string, maxBytes = MAX_DOWNLOAD_BYTES, signal?: AbortSignal): Promise<Uint8Array> {
    const info = await this.call("getFile", { file_id: fileId }, { signal });
    const path = typeof info?.file_path === "string" ? info.file_path : "";
    if (!FILE_PATH_RE.test(path) || path.split("/").includes("..")) throw new TelegramApiError("getFile", 0, "no usable file path");
    const guard = deadline(API_DEADLINE_MS * 4, signal);
    let res: Response;
    try {
      res = await this.doFetch(`${API_ORIGIN}/file/bot${this.token}/${path}`, { method: "GET", redirect: "error", signal: guard });
    } catch (e) {
      if (guard.aborted) throw e;
      throw new TelegramApiError("download", 0, this.scrub((e as Error).message || "network error"));
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new TelegramApiError("download", res.status, "download refused");
    }
    const length = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(length) && length > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new TelegramApiError("download", 413, "file exceeds size limit");
    }
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) throw new TelegramApiError("download", 413, "file exceeds size limit");
      return buf;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new TelegramApiError("download", 413, "file exceeds size limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  }
}

/// A file's size, as `stat` says; throws where it cannot be read.
export const sizeOf = async (path: string): Promise<number> => (await stat(path)).size;

/// Whether a file goes as a photo (Telegram draws those inline).
export const isPhoto = (name: string, size: number): boolean => /\.(jpe?g|png|webp)$/i.test(name) && size <= MAX_PHOTO_BYTES;
