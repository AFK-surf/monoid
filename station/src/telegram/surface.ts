// Telegram (a bot made with @BotFather) as a ChatSurface & Connection: HTTPS long polling of `getUpdates` in an Effect
// fiber (no webhook: nothing listens), a bot token in config.json, and only the Telegram users paired to the connect
// speak to it. An update is taken only once the hub has kept it, and only then is its offset kept (state.ts), so what
// the station was killed in the middle of comes again, and the hub's `(thread, ts)` drops it. Telegram gives a bot's
// updates to one reader: another reader's request ends this one's (409), and the polling then stops until a person
// reconnects it, as it does for a refused token. An album's items (album.ts) are taken as one message: a batch that ends
// in an album not yet full keeps no offset past its first item and asks again after a short quiet time.
import { stat } from "node:fs/promises";
import { Clock, Duration, Effect, Exit, FiberSet, Result, Scope } from "effect";
import type { BotIdentity, Connection, SocketStatus } from "../connects/connections.ts";
import { channelKey, personKey } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { type CardEnd, endedWords } from "../connects/card-ends.ts";
import { liveClock } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import type { Attachment } from "../store/store.ts";
import { type ChatEvent, type ChatMessage, type Handler, type InboundFile, type ThreadRef, passedEvents } from "../sessions/chat.ts";
import { type FetchLike, MAX_DOWNLOAD_BYTES, MAX_UPLOAD_BYTES, TelegramApiError, TelegramClient, tokenRefused } from "./client.ts";
import { type AlbumWait, MAX_ALBUM_ITEMS, albumGroup, albumKey, albumStep, nextAlbumRun, forwardPrefix, mergeAlbum } from "./album.ts";
import { escapeV2, fallbackChunks, markdownChunks } from "./markdown.ts";
import { mediaGroupJson, postPlan } from "./plan.ts";
import { ThreadReactions } from "./reaction.ts";
import type { TailHow, TelegramState } from "./state.ts";

type Json = any;

const MAX_BACKOFF_MS = 60_000;
const MAX_RETRY_AFTER_MS = 300_000;
const MAX_SEND_WAIT_S = 30;

/// A send Telegram refused for good: the bot was blocked or kicked (403), or the chat or topic is gone or closed. It is
/// worded for people as it is thrown. Nothing sent there will ever go, so a notice that fails so is no reason to keep an
/// update (`TelegramSurface.undeliverable`).
export class TelegramUndeliverable extends Error {}
const UNDELIVERABLE_RE = /chat not found|bot was kicked|TOPIC_CLOSED|message thread not found|not enough rights/i;

/// Failures in a row before the status says so (the first ones are what a connection does).
const QUIET_FAILURES = 3;
const MAX_LABEL = 64;
/// The most options a multi-select card gets buttons for (`sessions/args.ts` `MAX_OPTIONS`); a card with more is sent as
/// numbered words.
const MAX_PICKS = 6;
const BOX_OFF = "☐ ";
const BOX_ON = "☑ ";
const STAR = " ⭐";
const MAX_ANSWERED = 500;
const notModified = (e: unknown): boolean => e instanceof TelegramApiError && e.status === 400 && /message is not modified/i.test(e.description);
const MAX_MISSES = 5;
export const MAX_USERS = 20;
const FILE_SCHEME = "tg-file:";

export type TelegramUser = { id: string; name: string; by?: string; at?: number };

/// A channel (`tg_<chat id>`) and its thread (the chat itself, or one of a forum's topics: `tg_<chat id>.t<topic>`).
export const channelOf = (chat: number | string) => `tg_${chat}`;
export const threadOf = (chat: number | string, topic: number | null) => (topic === null ? channelOf(chat) : `${channelOf(chat)}.t${topic}`);

/// A channel's Telegram chat id and a thread's topic (null: none, or not a Telegram address).
export function addressOf(channel: string, threadTs: string): { chat: number; topic: number | null } | null {
  if (!/^tg_-?[0-9]{1,20}$/.test(channel)) return null;
  const chat = Number(channel.slice(3));
  if (threadTs === channel) return { chat, topic: null };
  const rest = threadTs.startsWith(`${channel}.t`) ? threadTs.slice(channel.length + 2) : "";
  return /^[0-9]{1,12}$/.test(rest) ? { chat, topic: Number(rest) } : null;
}

/// What the polling does with a failed request: stop (a person's to put right), wait as Telegram asks, or back off.
export type PollAction = { kind: "halt"; why: "badToken" | "conflict" | "webhook" } | { kind: "wait"; ms: number } | { kind: "backoff" };

export function pollAction(error: unknown): PollAction {
  if (!(error instanceof TelegramApiError)) return { kind: "backoff" };
  if (error.status === 401 || error.status === 404) return { kind: "halt", why: "badToken" };
  if (error.status === 409) return { kind: "halt", why: /webhook/i.test(error.description) ? "webhook" : "conflict" };
  if (error.status === 429) return { kind: "wait", ms: Math.min(Math.max(error.retryAfter ?? 1, 1) * 1000, MAX_RETRY_AFTER_MS) };
  return { kind: "backoff" };
}

export { PASS_AFTER_FAILURES, PASS_AFTER_MS, passDue, updateFailureTransient } from "../sessions/telegram-pass.ts";

const nameOf = (from: Json): string => {
  const full = [from?.first_name, from?.last_name].filter((s) => typeof s === "string" && s !== "").join(" ");
  return full !== "" ? full : typeof from?.username === "string" && from.username !== "" ? `@${from.username}` : String(from?.id ?? "");
};

/// A user's Telegram username as `@name`, or "" when they have none.
const handleOf = (from: Json): string => (typeof from?.username === "string" && from.username !== "" ? `@${from.username}` : "");

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// Whether a group message is for the bot: it names it (@, or a command to it), or answers one of its messages.
function addressedTo(msg: Json, text: string, bot: { id: string; username: string }): boolean {
  const at = `@${bot.username}`.toLowerCase();
  for (const e of msg.entities ?? msg.caption_entities ?? []) {
    const said = text.slice(e.offset, e.offset + e.length).toLowerCase();
    if (e.type === "mention" && said === at) return true;
    if (e.type === "text_mention" && String(e.user?.id) === bot.id) return true;
    if (e.type === "bot_command" && said.endsWith(at)) return true;
  }
  return String(msg.reply_to_message?.from?.id) === bot.id;
}

function filesOf(msg: Json): InboundFile[] {
  const id = msg.message_id;
  const file = (f: Json, name: string, extra: Partial<InboundFile> = {}): InboundFile => {
    const size = typeof f.file_size === "number" ? f.file_size : 0;
    return { id: String(f.file_unique_id ?? f.file_id), name, size, url: size > MAX_DOWNLOAD_BYTES ? null : `${FILE_SCHEME}${f.file_id}`, ...extra };
  };
  const out: InboundFile[] = [];
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const best = msg.photo.reduce((a: Json, b: Json) => ((b.width ?? 0) * (b.height ?? 0) >= (a.width ?? 0) * (a.height ?? 0) ? b : a));
    out.push(file(best, `photo-${id}.jpg`, best.width && best.height ? { width: best.width, height: best.height } : {}));
  }
  // (a GIF comes as an animation and, for compatibility, as the same file in `document`: the first one named stays)
  if (msg.animation) out.push(file(msg.animation, msg.animation.file_name || `animation-${id}.${msg.animation.mime_type === "image/gif" ? "gif" : "mp4"}`));
  if (msg.document) out.push(file(msg.document, msg.document.file_name || `file-${id}`));
  if (msg.video) out.push(file(msg.video, msg.video.file_name || `video-${id}.mp4`));
  if (msg.video_note) out.push(file(msg.video_note, `video-note-${id}.mp4`));
  if (msg.audio) out.push(file(msg.audio, msg.audio.file_name || `audio-${id}.mp3`));
  if (msg.voice) out.push(file(msg.voice, `voice-${id}.ogg`));
  // (a sticker is its own file, never its thumbnail: WebP, an animated one's TGS, a video one's WebM; its emoji is
  // the words of a message that has none: `stickerEmoji`)
  const s = msg.sticker;
  if (s && typeof s.file_id === "string" && s.file_id !== "") {
    const ext = s.is_video === true ? "webm" : s.is_animated === true ? "tgs" : "webp";
    const sized = Number.isSafeInteger(s.width) && s.width > 0 && Number.isSafeInteger(s.height) && s.height > 0;
    out.push(file(s, `sticker-${id}.${ext}`, sized ? { width: s.width, height: s.height } : {}));
  }
  return out.filter((f, i) => out.findIndex((g) => g.id === f.id) === i);
}

/// A sticker's emoji, the words of a message that has none of its own ("" when it has none).
const stickerEmoji = (msg: Json): string => (typeof msg?.sticker?.emoji === "string" ? msg.sticker.emoji.trim() : "");

/// Who a forwarded message came from (`forward_origin`), as a line of words; "" when it names no one (or is of a kind not
/// known), and the message is then taken as none forwarded.
export function forwardName(origin: Json): string {
  const handle = (u: unknown) => (typeof u === "string" && u !== "" ? ` (@${u})` : "");
  const signed = (s: unknown) => (typeof s === "string" && s.trim() !== "" ? ` · ${s.trim()}` : "");
  const title = (c: Json) => (typeof c?.title === "string" ? c.title.trim() : "");
  switch (origin?.type) {
    case "user": {
      const name = nameOf(origin.sender_user);
      const username = origin.sender_user?.username;
      return name.trim() === "" ? "" : `${name}${name === `@${username}` ? "" : handle(username)}`;
    }
    case "hidden_user":
      return typeof origin.sender_user_name === "string" ? origin.sender_user_name.trim() : "";
    case "chat":
      return title(origin.sender_chat) === "" ? "" : `${title(origin.sender_chat)}${handle(origin.sender_chat?.username)}${signed(origin.author_signature)}`;
    case "channel":
      return title(origin.chat) === "" ? "" : `${title(origin.chat)}${handle(origin.chat?.username)}${signed(origin.author_signature)}`;
    default:
      return "";
  }
}

/// The message a reply answers (`reply_to_message`), as the hub's quoted block takes it: a part the person picked
/// (`quote`) before the whole text or caption (a sticker's emoji where it has no words), and the files of a person's
/// message (a bot's are the agent's own uploads). null where it has neither words nor files.
export function repliedOf(msg: Json, bot: { id: string }): ChatMessage | null {
  const r = msg?.reply_to_message;
  if (!r) return null;
  const fromBot = r.from?.is_bot === true || String(r.from?.id) === bot.id;
  const picked = typeof msg.quote?.text === "string" ? msg.quote.text.trim() : "";
  const said = (typeof r.text === "string" ? r.text : typeof r.caption === "string" ? r.caption : "").trim();
  const text = picked !== "" ? picked : said !== "" ? said : stickerEmoji(r);
  const files = fromBot ? [] : filesOf(r);
  if (text === "" && files.length === 0) return null;
  return { ts: String(r.message_id), user: String(r.from?.id ?? ""), text, fromBot, ...(files.length > 0 ? { files } : {}) };
}

/// The entities of a card's message to keep when it is edited: all but a custom emoji (it needs a sticker the bot has not
/// got) and one whose place is not one.
export function keptEntities(entities: unknown): Json[] {
  if (!Array.isArray(entities)) return [];
  return entities.filter((e: Json) => e && typeof e.type === "string" && e.type !== "custom_emoji" && Number.isInteger(e.offset) && e.offset >= 0 && Number.isInteger(e.length) && e.length > 0);
}

/// A card's message with its answer under it in italics (the words, then the entities of the words and of the answer's
/// line), offsets and lengths in UTF-16 units as Telegram counts.
export function answeredEdit(text: string, entities: Json[], line: string): { text: string; entities: Json[] } {
  return { text: `${text}\n\n${line}`, entities: [...entities, { type: "italic", offset: text.length + 2, length: line.length }] };
}

/// What one update comes to. `ignore`: nothing (it is passed over, and its offset kept as any); `pair`: a person not
/// bound trying a pairing code (`code` null: none given); `event`: for the hub; `callback`: a card's button pressed.
export type Parsed =
  | { type: "ignore" }
  | { type: "pair"; code: string | null; user: { id: string; name: string }; chat: number }
  | { type: "event"; event: ChatEvent; user: { id: string; name: string }; title: string | null }
  | { type: "callback"; id: string; user: { id: string; name: string }; admitted: boolean; chat: number; message: number; channel: string; threadTs: string; data: string; label: string | null; text: string; entities?: Json[]; multi?: Picks };

export function parseUpdate(update: Json, bot: { id: string; username: string }, users: ReadonlySet<string>, forwardedFrom = "Forwarded from {name}"): Parsed {
  if (update?.callback_query) return parseCallback(update.callback_query, users);
  const edited = update?.message === undefined && update?.edited_message !== undefined;
  const msg = update?.message ?? update?.edited_message;
  const from = msg?.from;
  if (!msg || !from || from.is_bot === true || !msg.chat || msg.chat.type === "channel") return { type: "ignore" };
  const user = { id: String(from.id), name: nameOf(from) };
  const raw: string = typeof msg.text === "string" ? msg.text : typeof msg.caption === "string" ? msg.caption : "";
  const bound = users.has(user.id);
  const isPrivate = msg.chat.type === "private";
  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/i.exec(raw);
  if (isPrivate && !edited && !bound) {
    // (a forwarded message is no one's own words: not a pairing code, whatever it says)
    if (msg.forward_origin !== undefined) return { type: "ignore" };
    // Only a pairing code is heard from a person not bound: `/start CODE` (a deep link), or the code alone.
    if (start) return { type: "pair", code: start[1]?.toUpperCase() ?? null, user, chat: msg.chat.id };
    if (/^[2-9A-HJ-NP-Za-hj-np-z]{8}$/.test(raw.trim())) return { type: "pair", code: raw.trim().toUpperCase(), user, chat: msg.chat.id };
    return { type: "ignore" };
  }
  if (!bound) return { type: "ignore" };
  if (isPrivate && start) return { type: "ignore" };
  const channel = channelOf(msg.chat.id);
  const topic = msg.is_topic_message === true && typeof msg.message_thread_id === "number" ? msg.message_thread_id : null;
  const threadTs = threadOf(msg.chat.id, topic);
  const addressed = isPrivate || addressedTo(msg, raw, bot);
  const text = raw.replace(new RegExp(`@${escapeRe(bot.username)}(?![A-Za-z0-9_])`, "gi"), "").trim();
  const title = !isPrivate && typeof msg.chat.title === "string" && msg.chat.title !== "" ? msg.chat.title : null;
  const ts = String(msg.message_id);
  if (edited) {
    if (text === "") return { type: "ignore" };
    return { type: "event", event: { type: "changed", channel, threadTs, ts, text }, user, title };
  }
  const files = filesOf(msg);
  const words = text !== "" ? text : stickerEmoji(msg);
  if (words === "" && files.length === 0) return { type: "ignore" };
  const replied = msg.reply_to_message;
  const quoted = replied && !replied.forum_topic_created && replied.message_id !== topic ? String(replied.message_id) : undefined;
  // (said last, after what is taken from the words: a forwarded message's own `@bot` and entities speak of its text alone)
  const origin = forwardName(msg.forward_origin);
  const prefix = forwardPrefix(forwardedFrom, origin);
  const said = origin === "" ? words : `${prefix}${words !== "" ? `\n${words}` : ""}`;
  return {
    type: "event",
    event: { type: "message", message: { channel, threadTs, ts, user: user.id, text: said, addressed, ...(files.length > 0 ? { files } : {}), ...(quoted !== undefined ? { quoted } : {}) } },
    user,
    title,
  };
}

function parseCallback(q: Json, users: ReadonlySet<string>): Parsed {
  const msg = q.message;
  const user = { id: String(q.from?.id), name: nameOf(q.from) };
  const data = typeof q.data === "string" ? q.data : "";
  if (!msg?.chat || typeof msg.message_id !== "number" || msg.date === 0) return { type: "ignore" };
  const topic = msg.is_topic_message === true && typeof msg.message_thread_id === "number" ? msg.message_thread_id : null;
  // The button's words are read from the card as it stands in the chat, so a card from before a restart answers too.
  const m = /^sf:(\d+)$/.exec(data);
  let label: string | null = null;
  for (const row of msg.reply_markup?.inline_keyboard ?? []) for (const b of row) if (b?.callback_data === data && typeof b.text === "string") label = b.text;
  if (label !== null && m) label = wholeLabel(String(msg.text ?? ""), Number(m[1]), label, false);
  const multi = m ? null : picksOf(data, msg);
  const entities = keptEntities(msg.entities);
  return {
    type: "callback",
    id: String(q.id),
    user,
    admitted: users.has(user.id),
    chat: msg.chat.id,
    message: msg.message_id,
    channel: channelOf(msg.chat.id),
    threadTs: threadOf(msg.chat.id, topic),
    data,
    label: m ? label : null,
    text: typeof msg.text === "string" ? msg.text : "",
    ...(entities.length > 0 ? { entities } : {}),
    ...(multi !== null ? { multi } : {}),
  };
}

/// An option's whole label: `shown` is what its button says (without our box and star), cut to 64 points where it is
/// longer; the whole is on its numbered line (`<i+1>. label[ ⭐][ — detail]`) of the card's `text`. A label with ` — ` in
/// its first 63 points is not found and stays cut.
function wholeLabel(text: string, index: number, shown: string, star: boolean): string {
  if (Array.from(shown).length < MAX_LABEL || !shown.endsWith("…")) return shown;
  const line = text.split("\n").map((l) => new RegExp(`^${index + 1}\\. (.*?)(?: — .*)?$`).exec(l)?.[1]).find((l) => l !== undefined);
  const words = line !== undefined && star && line.endsWith(STAR) ? line.slice(0, -STAR.length) : line;
  return words !== undefined && words.startsWith(shown.slice(0, -1)) ? words : shown;
}

/// What a press on a multi-select card knows: the button pressed (`toggle`: an option, set to `on`; null: Submit), the
/// options as the keyboard shows them checked (`mask`, bit `i` for option `i`), and every option's whole label.
export type Picks = { toggle: { index: number; on: boolean } | null; mask: number; options: { label: string; recommended: boolean }[] };

const PICK_DATA = /^sf:([mr]):([0-9]):([01])$/;

/// The press of a multi-select card's button read from the card as it stands in the chat (null where `data` is not of one,
/// or its keyboard is not a well-formed one: a press that is not understood delivers nothing).
export function picksOf(data: string, msg: Json): Picks | null {
  const pressed = PICK_DATA.exec(data);
  if (!pressed && data !== "sf:ok") return null;
  const options: { label: string; recommended: boolean }[] = [];
  const seen = new Set<number>();
  let mask = 0;
  let submits = 0;
  for (const row of msg?.reply_markup?.inline_keyboard ?? []) {
    for (const b of Array.isArray(row) ? row : []) {
      const d = typeof b?.callback_data === "string" ? PICK_DATA.exec(b.callback_data) : null;
      if (d) {
        const i = Number(d[2]);
        if (seen.has(i) || typeof b.text !== "string" || !(b.text.startsWith(BOX_OFF) || b.text.startsWith(BOX_ON))) return null;
        let rest = b.text.slice(BOX_OFF.length);
        if (d[1] === "r") {
          if (!rest.endsWith(STAR)) return null;
          rest = rest.slice(0, -STAR.length);
        }
        seen.add(i);
        options[i] = { label: wholeLabel(String(msg.text ?? ""), i, rest, d[1] === "r"), recommended: d[1] === "r" };
        if (d[3] === "1") mask |= 1 << i;
      } else if (b?.callback_data === "sf:ok") submits += 1;
    }
  }
  const n = seen.size;
  if (n < 1 || n > MAX_PICKS || submits !== 1 || options.length !== n) return null;
  if (pressed && Number(pressed[2]) >= n) return null;
  return { toggle: pressed ? { index: Number(pressed[2]), on: pressed[3] === "0" } : null, mask, options };
}

/// A multi-select card's buttons: a row for each option in the card's order (its box checked as `mask` says, a star on a
/// recommended one; `sf:<m|r>:<i>:<checked>`), then Submit (`sf:ok`). The state is in the data, so a press needs no store.
export function pickKeyboard(options: readonly { label: string; recommended: boolean }[], mask: number, confirm: string): Json {
  const rows = options.map((o, i) => {
    const on = (mask & (1 << i)) !== 0;
    return [{ text: `${on ? BOX_ON : BOX_OFF}${clip(o.label)}${o.recommended ? STAR : ""}`, callback_data: `sf:${o.recommended ? "r" : "m"}:${i}:${on ? 1 : 0}` }];
  });
  return { inline_keyboard: [...rows, [{ text: confirm, callback_data: "sf:ok" }]] };
}

/// The words a picked set of options is sent as, in the card's order: one option is its label, more are `- ` lines (as
/// Slack and the app say them).
export const pickedAnswer = (options: readonly { label: string }[], mask: number): string => {
  const labels = options.filter((_, i) => (mask & (1 << i)) !== 0).map((o) => o.label);
  return labels.length === 1 ? labels[0]! : labels.map((l) => `- ${l}`).join("\n");
};

/// What a press comes to: the keyboard to show (`mask`), nothing picked yet to send (`empty`), or the answer to send.
/// `latest`: the mask this process last set for the card, which stands where it is a valid one, as a press that came
/// before the last edit showed has an older keyboard.
export type PickStep = { kind: "keyboard"; mask: number } | { kind: "empty" } | { kind: "answer"; mask: number; text: string };

export function pickStep(p: Picks, latest: number | null): PickStep {
  const base = latest !== null && latest >= 0 && latest < 1 << p.options.length ? latest : p.mask;
  if (p.toggle) {
    const bit = 1 << p.toggle.index;
    return { kind: "keyboard", mask: p.toggle.on ? base | bit : base & ~bit };
  }
  if (base === 0) return { kind: "empty" };
  return { kind: "answer", mask: base, text: pickedAnswer(p.options, base) };
}

const clip = (label: string) => {
  const chars = Array.from(label);
  return chars.length <= MAX_LABEL ? label : `${chars.slice(0, MAX_LABEL - 1).join("")}…`;
};

const optionsOf = (card: Json): Json[] => (Array.isArray(card?.options) ? card.options : []);

/// A card as the message and the keyboard it goes as. An options card: its words, a button for each option (the
/// recommended one last, as everywhere), `sf:<i>` its answer, and a numbered line for an option with a detail or a label
/// the button cuts. A multi-select card: a checkbox button for each option in the card's order, Submit under them (as
/// `pickKeyboard`), and the same numbered lines; with more options than buttons are made for, numbered words and how to
/// reply. A text card: its words and what to do (a reply answers it). A login card: its page and code.
export function formatCard(message: string, card: Json | null | undefined, lang: Lang): { text: string; keyboard: Json | null } {
  const body = message.trim();
  const join = (...parts: string[]) => parts.filter((p) => p !== "").join("\n\n");
  if (card?.type === "options" && optionsOf(card).length > 0) {
    if (card.multiple === true) {
      if (optionsOf(card).length > MAX_PICKS) return { text: join(body, numberedOptions(card).map((o) => o.line).join("\n"), tr(lang, "station.telegram.replyMultiHint")), keyboard: null };
      const picks = optionsOf(card).map((o) => ({ label: String(o?.label ?? ""), recommended: o?.recommended === true }));
      return { text: join(body, printedLines(card)), keyboard: pickKeyboard(picks, 0, tr(lang, "station.slack.confirm")) };
    }
    const options = optionsOf(card).map((o, i) => ({ i, label: String(o?.label ?? ""), detail: typeof o?.detail === "string" ? o.detail.trim() : "", recommended: o?.recommended === true }));
    const lines = printedLines(card);
    const ordered = [...options.filter((o) => !o.recommended), ...options.filter((o) => o.recommended)];
    return { text: join(body, lines), keyboard: { inline_keyboard: ordered.map((o) => [{ text: clip(o.label), callback_data: `sf:${o.i}` }]) } };
  }
  if (card?.type === "text") {
    const placeholder = typeof card.placeholder === "string" ? card.placeholder.trim() : "";
    return { text: join(body, `${tr(lang, "station.telegram.replyHint")}${placeholder !== "" ? ` · ${placeholder}` : ""}`), keyboard: null };
  }
  if (card?.type === "login") {
    // (only what the station attached: a page an agent wrote into its card is never shown)
    const page = card.page && typeof card.page === "object" ? card.page : null;
    const pick = (a: unknown) => (typeof a === "string" ? a.trim() : "");
    const url = pick(page?.url);
    const code = pick(page?.code);
    const lines = [...(url !== "" ? [tr(lang, "station.telegram.loginOpen", { url })] : []), ...(code !== "" ? [tr(lang, "station.telegram.loginCode", { code })] : [])];
    return { text: join(body, lines.length > 0 ? lines.join("\n") : tr(lang, "station.telegram.loginInApp")), keyboard: null };
  }
  return { text: body, keyboard: null };
}

/// The numbered lines of the options a card's text prints beside its keyboard (the ones with a detail or a label too long
/// for its button), and of all of them, for where Telegram refuses the keyboard.
const optionLine = (card: Json, i: number): string => {
  const o = optionsOf(card)[i];
  const detail = typeof o?.detail === "string" ? o.detail.trim() : "";
  const star = card.multiple === true && o?.recommended === true ? STAR : "";
  return `${i + 1}. ${String(o?.label ?? "")}${star}${detail !== "" ? ` — ${detail}` : ""}`;
};
const isPrinted = (o: Json): boolean => (typeof o?.detail === "string" && o.detail.trim() !== "") || Array.from(String(o?.label ?? "")).length > MAX_LABEL;
const printedLines = (card: Json): string =>
  optionsOf(card)
    .map((o, i) => (isPrinted(o) ? optionLine(card, i) : ""))
    .filter((l) => l !== "")
    .join("\n");
const numberedOptions = (card: Json): { line: string; printed: boolean }[] => optionsOf(card).map((o, i) => ({ line: optionLine(card, i), printed: isPrinted(o) }));

/// How to answer a multi-select card without its buttons ("" for any other card).
const multiHint = (card: Json, lang: Lang): string => (card?.multiple === true ? tr(lang, "station.telegram.replyMultiHint") : "");

export type TelegramSurfaceOptions = {
  connect: string;
  stateKey: string;
  token: string;
  botId: string;
  username: string;
  botName?: string | null;
  state: TelegramState;
  /// The Telegram users the connect admits, read afresh for each message (config.json's); none when it cannot be read.
  users: () => ReadonlySet<string>;
  /// A pairing code tried by `user`: whether it paired them. `live`: whether the connect has a code that is not expired.
  pairing?: { live(): boolean; redeem(code: string, user: { id: string; name: string }): Promise<boolean> };
  /// The station's name, as a pairing tells it.
  station?: () => string;
  book?: NameBook | null;
  client?: TelegramClient;
  fetch?: FetchLike;
  backoffMs?: number;
  clock?: Clock.Clock;
};

export class TelegramSurface implements Connection {
  readonly connect: string;
  readonly stateKey: string;
  readonly client: TelegramClient;
  private readonly botIdValue: string;
  private username: string;
  private botNameValue: string;
  private readonly state: TelegramState;
  private readonly users: () => ReadonlySet<string>;
  private readonly pairing: TelegramSurfaceOptions["pairing"];
  private readonly station: () => string;
  private readonly book: NameBook | null;
  private readonly backoffMs: number;
  private readonly clock: Clock.Clock;

  private me: BotIdentity;
  private status: SocketStatus = { connected: false, lastError: null };
  private listeners = new Set<() => void>();
  private scope: Scope.Closeable;
  private run: (effect: Effect.Effect<void, never>) => Promise<void>;
  private stopped = false;
  private polling = false;
  private handler: Handler | null = null;
  private pollAbort: AbortController | null = null;
  private outboundAbort = new AbortController();
  /// Each working thread's 👀 (reaction.ts).
  private readonly reactions = new ThreadReactions((chat, message, on, signal) => this.client.setMessageReaction(chat, message, on, signal), () => this.outboundAbort.signal);
  /// Cards answered (`<chat>:<message>`), the oldest let go once there are many.
  private answered = new Set<string>();
  /// The options each multi-select card (`<chat>:<message>`) was last set to and by whom, so presses quicker than Telegram's edits
  /// build on each other; the keyboard is the state where this has none (a restart, or the other station). Dropped as the
  /// card is answered, the oldest let go once there are many.
  private picks = new Map<string, { mask: number; user: string }>();
  /// Counts the starts, halts and stops of the connect: an edit that was on its way across one writes nothing to `picks`.
  private picksGen = 0;
  /// Wrong pairing codes by Telegram user, while the connect has a code to guess.
  private misses = new Map<string, number>();
  /// What each person is called, as they last wrote, kept for the connection's lifetime (connects/surface.ts `names`):
  /// a message's sender is named to its agent before the names book has it written.
  private names = new Map<string, string>();
  /// Each person's `@username` as they last wrote it; a person who has none is dropped, so a removed username goes too.
  private handles = new Map<string, string>();
  /// The messages replies quote (`<channel>:<ts>`), as the update that carried the reply gave them (the Bot API has no way
  /// to fetch a message): what `quoted` reads, the oldest let go once there are many.
  private replied = new Map<string, ChatMessage>();

  constructor(options: TelegramSurfaceOptions) {
    if (options.token.trim() === "" || options.botId.trim() === "") throw new Error("telegram.botToken and telegram.botId are required");
    this.connect = options.connect;
    this.stateKey = options.stateKey;
    this.botIdValue = options.botId.trim();
    this.username = options.username.trim();
    this.botNameValue = options.botName?.trim() || `@${this.username}`;
    this.state = options.state;
    this.users = options.users;
    this.pairing = options.pairing;
    this.station = options.station ?? (() => "");
    this.book = options.book ?? null;
    this.backoffMs = options.backoffMs ?? 1_000;
    this.clock = options.clock ?? liveClock;
    // (a refused token ends the polling at once, whichever call found it out; an injected client has no such hook)
    this.client = options.client ?? new TelegramClient({ token: options.token, fetch: options.fetch, onTokenRefused: () => { if (!this.stopped && this.status.halted !== true) this.halt("badToken"); } });
    this.me = this.identityOf();
    this.scope = Effect.runSync(Scope.make());
    const runtime = Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope);
    this.run = Effect.runSync(runtime.pipe(Effect.provideService(Clock.Clock, this.clock)));
  }

  readonly cards = true;

  private identityOf(): BotIdentity {
    return { team: "", teamId: "", url: `https://t.me/${this.username}`, botUserId: this.botIdValue, botName: this.botNameValue, botImage: null, botId: this.botIdValue };
  }

  platform(): string {
    return "telegram";
  }

  botUserId(): string {
    return this.botIdValue;
  }

  botId(): string {
    return this.botIdValue;
  }

  botName(): string {
    return this.botNameValue;
  }

  workspace(): string | null {
    return this.botIdValue;
  }

  identity(): BotIdentity | null {
    return this.me;
  }

  socket(): SocketStatus {
    return { ...this.status };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        log.warn("telegram", "telegram listener failed", { connect: this.connect, error: (e as Error).message });
      }
    }
  }

  private setStatus(connected: boolean, lastError: string | null, halted = false) {
    if (this.status.connected === connected && this.status.lastError === lastError && (this.status.halted ?? false) === halted) return;
    this.status = { connected, lastError, ...(halted ? { halted } : {}) };
    this.changed();
  }

  /// Reads again who the bot is; polling stopped for a conflict or a token is started again if the bot answers now.
  async refreshIdentity(): Promise<void> {
    let me: Json;
    try {
      me = await this.client.getMe(this.outboundAbort.signal);
    } catch (e) {
      if (e instanceof TelegramApiError && (e.status === 401 || e.status === 404)) this.halt("badToken");
      throw e;
    }
    if (typeof me?.username === "string" && me.username !== "") this.username = me.username;
    if (typeof me?.first_name === "string" && me.first_name !== "") this.botNameValue = me.first_name;
    this.me = this.identityOf();
    if (this.status.halted === true && !this.stopped) {
      this.picks.clear();
      this.picksGen++;
      this.setStatus(false, null);
      this.poll();
    }
    this.changed();
  }

  sessionLink(url: string, label: string): string | null {
    return `[${label}](${url})`;
  }

  mention(user: string): string {
    const name = (this.knownPerson(user)?.name ?? user).replace(/([\\[\]])/g, "\\$1");
    return `[${name}](tg://user?id=${user})`;
  }

  knownPerson(user: string) {
    return this.book?.cachedPerson(personKey(this.connect, user)) ?? null;
  }

  /// Their display name, or null if unknown (connects/surface.ts `userName`): as they last wrote, else as the names book
  /// keeps it. What names a person to their agent (`from="<name> (<id>)"`) and so in the chat a member reads.
  async userName(user: string): Promise<string | null> {
    return this.names.get(user) || this.knownPerson(user)?.name || null;
  }

  /// Their `@username` as they last wrote, or null if they have none or none was seen yet (the numeric id then names them).
  async userHandle(user: string): Promise<string | null> {
    return this.handles.get(user) ?? null;
  }

  private noteHandle(id: string, from: Json) {
    const handle = handleOf(from);
    if (handle !== "") this.handles.set(id, handle);
    else this.handles.delete(id);
  }

  knownChannel(channel: string): string | null {
    return this.book?.cachedChannel(channelKey(this.connect, channel)) ?? null;
  }

  async start(handler: Handler): Promise<void> {
    this.stopped = false;
    this.picks.clear();
    this.picksGen++;
    this.handler = handler;
    this.outboundAbort = new AbortController();
    this.poll();
  }

  private poll() {
    if (this.polling || this.handler === null) return;
    this.polling = true;
    void this.run(this.pollLoop(this.handler))
      .catch(() => {})
      .finally(() => {
        this.polling = false;
        // (a loop ends only for a stop or a halt; one that a reconnect found still ending is started again here)
        if (!this.stopped && this.status.halted !== true) this.poll();
      });
  }

  /// The wake-ups of the poll loop's waits, so a stop or a halt ends a wait at once and the loop leaves.
  private readonly naps = new Set<() => void>();

  private nap(ms: number): Effect.Effect<void, never> {
    const naps = this.naps;
    return Effect.raceFirst(
      Effect.sleep(ms), // timer: the poll's waits (Telegram's retry_after, a failure's backoff), ended early by a stop or a halt
      Effect.callback<void>((resume) => {
        const wake = () => resume(Effect.void);
        naps.add(wake);
        return Effect.sync(() => void naps.delete(wake));
      }),
    );
  }

  private wakeNaps() {
    for (const wake of [...this.naps]) wake();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.picks.clear();
    this.picksGen++;
    this.wakeNaps();
    this.pollAbort?.abort();
    this.pollAbort = null;
    this.outboundAbort.abort(new Error("Telegram connect stopped"));
    this.setStatus(false, null);
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
  }

  private halt(why: "badToken" | "conflict" | "webhook", url = "") {
    const text = tr(stationLang(), `station.telegram.${why === "webhook" ? "webhookSet" : why}`, { url });
    log.warn("telegram", "polling stopped", { connect: this.connect, why });
    this.picks.clear();
    this.picksGen++;
    this.setStatus(false, text, true);
    this.pollAbort?.abort();
    this.wakeNaps();
  }

  private pollLoop(handler: Handler): Effect.Effect<void, never> {
    const self = this;
    // Telegram has no push to an outbound client: the long poll is the request/answer of an external system without push.
    return Effect.gen(function* () {
      let waitMs = self.backoffMs;
      let failures = 0;
      let batchFailures = 0;
      let albumWait: AlbumWait | null = null;
      // (a halt may come from any send while the loop waits: nothing after an await says a status before this is asked)
      const over = () => self.stopped || self.status.halted === true;
      while (!over()) {
        const ac = new AbortController();
        self.pollAbort = ac;
        const res = yield* Effect.result(Effect.tryPromise({ try: () => self.client.getUpdates(self.state.offset(self.stateKey), ac.signal), catch: (e) => e }));
        if (self.pollAbort === ac) self.pollAbort = null;
        // (an answer that comes after `stop` or a halt is nothing: a 409 for the reader that took over included)
        if (over()) return;
        if (Result.isFailure(res)) {
          const err = res.failure;
          const action = pollAction(err);
          if (action.kind === "halt") {
            let url = "";
            if (action.why === "webhook") url = (yield* Effect.promise(() => self.client.getWebhookInfo(self.outboundAbort.signal).then((i) => String(i?.url ?? ""), () => "")));
            if (over()) return;
            self.halt(action.why, url);
            return;
          }
          if (action.kind === "wait") {
            self.setStatus(false, tr(stationLang(), "station.telegram.rateLimited", { seconds: Math.ceil(action.ms / 1000) }));
            // timer: wait as Telegram's retry_after says; its Bot API has no push to an outbound client
            yield* self.nap(action.ms);
            continue;
          }
          failures++;
          const message = err instanceof Error ? err.message : String(err);
          log.warn("telegram", "getUpdates failed; retrying", { connect: self.connect, error: message, waitMs });
          self.setStatus(false, failures >= QUIET_FAILURES ? message : null);
          // timer: retry after a failure; Telegram's Bot API has no push to an outbound client
          yield* self.nap(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        failures = 0;
        if (batchFailures < QUIET_FAILURES && !self.state.unwritable()) self.setStatus(true, null);
        let batchFailed = false;
        let holdMs = 0;
        const updates: Json[] = res.success;
        let i = 0;
        while (i < updates.length) {
          if (over()) return;
          // (cut as it goes: an item before this one may have paired or unbound a person, or the language may have changed)
          const users = self.users();
          const forwarded = self.forwardedFrom();
          // (each update of the run is parsed once, as its key is asked)
          const looked = new Map<number, { parsed: Parsed; key: string | null }>();
          const keyAt = (at: number): string | null => {
            const group = albumGroup(updates[at]);
            if (group === "") return null;
            const parsed = parseUpdate(updates[at], { id: self.botIdValue, username: self.username }, users, forwarded);
            const key = albumKey(group, parsed);
            looked.set(at, { parsed, key });
            return key;
          };
          const run = nextAlbumRun(updates.length, i, keyAt);
          const j = run.to;
          const parsedOf: Parsed[] = [];
          if (run.album) for (let at = i; at < j; at++) parsedOf.push(looked.get(at)!.parsed);
          if (run.album && !run.closed) {
            // (the batch ends in an album not full: no offset is kept past its first item, so Telegram keeps it all)
            const open = { key: looked.get(i)!.key!, first: Number(updates[i].update_id), count: j - i };
            const step = albumStep(albumWait, open, yield* Clock.currentTimeMillis);
            albumWait = step.wait;
            if (step.ms > 0) {
              holdMs = step.ms;
              break;
            }
          }
          const members = updates.slice(i, j);
          const delivered = yield* Effect.result(
            Effect.tryPromise({
              try: () => (run.album ? self.handleAlbum(members, parsedOf, forwarded, handler) : self.handleUpdate(members[0], handler)),
              catch: (e) => e as Error,
            }),
          );
          if (Result.isFailure(delivered)) {
            log.warn("telegram", "update not delivered; keeping its offset for retry", { connect: self.connect, error: (delivered.failure as Error).message, waitMs });
            batchFailed = true;
            break;
          }
          const lastId = Number(members[members.length - 1].update_id);
          if (Number.isSafeInteger(lastId)) self.state.setOffset(self.stateKey, lastId + 1);
          i = j;
        }
        if (over()) return;
        if (batchFailed) {
          // (the station cannot take its messages: said once it keeps failing, and until a batch is taken)
          batchFailures++;
          if (batchFailures >= QUIET_FAILURES) self.setStatus(false, tr(stationLang(), "station.telegram.notKept"));
          // timer: retry after a failure; Telegram's Bot API has no push to an outbound client
          yield* self.nap(waitMs);
          waitMs = Math.min(waitMs * 2, MAX_BACKOFF_MS);
          continue;
        }
        batchFailures = 0;
        // (a state file that cannot be kept is said as the connect's error until a write is kept again)
        yield* Effect.promise(() => self.state.written());
        if (over()) return;
        if (self.state.unwritable()) self.setStatus(false, tr(stationLang(), "station.telegram.stateUnwritable"));
        else self.setStatus(true, null);
        waitMs = self.backoffMs;
        if (holdMs > 0) {
          // timer: burst debouncing: an album's later items come as updates of their own, and Telegram marks no end of one
          yield* self.nap(holdMs);
        }
      }
    });
  }

  private forwardedFrom = () => tr(stationLang(), "station.telegram.forwardedFrom", { name: "{name}" });

  private parse(update: Json): Parsed {
    return parseUpdate(update, { id: this.botIdValue, username: this.username }, this.users(), this.forwardedFrom());
  }

  /// An album's items (in the order they came, as raw updates and as parsed) as the one message they are.
  private async handleAlbum(updates: Json[], parsed: Parsed[], forwarded: string, handler: Handler): Promise<void> {
    const members = updates.map((u, i) => ({ parsed: parsed[i]!, origin: forwardName(u.message?.forward_origin) }));
    const merged = mergeAlbum(members, forwarded);
    // (the notes are of the first item's sender; what an item quotes is read from the first that quotes one)
    const said = (i: number) => {
      const p = parsed[i]!;
      return p.type === "event" && p.event.type === "message" ? p.event.message : null;
    };
    const firstOf = updates.find((_, i) => said(i) !== null);
    const quoting = updates.find((_, i) => said(i)?.quoted !== undefined);
    return this.handleParsed(firstOf ?? updates[0], merged, handler, quoting?.message);
  }

  private async handleUpdate(update: Json, handler: Handler): Promise<void> {
    return this.handleParsed(update, this.parse(update), handler, update?.message);
  }

  /// `update` is what the notes of the sender are taken from, `quotedIn` the message whose reply is kept for `quoted`.
  private async handleParsed(update: Json, parsed: Parsed, handler: Handler, quotedIn: Json): Promise<void> {
    if (parsed.type === "ignore") return;
    if (parsed.type === "pair") return this.paired(parsed);
    if (parsed.type === "callback") {
      if (parsed.admitted) this.noteHandle(parsed.user.id, update.callback_query.from);
      return this.pressed(parsed, handler);
    }
    const { user, title, event } = parsed;
    if (user.name !== "") this.names.set(user.id, user.name);
    this.noteHandle(user.id, update?.message?.from ?? update?.edited_message?.from);
    this.book?.person(personKey(this.connect, user.id), async () => ({ name: user.name, email: "" }), (known) => known.name !== user.name);
    if (title !== null && event.type === "message") this.book?.channel(channelKey(this.connect, event.message.channel), async () => title);
    if (event.type === "message" && event.message.quoted !== undefined) {
      const quoted = repliedOf(quotedIn, { id: this.botIdValue });
      const key = `${event.message.channel}:${event.message.quoted}`;
      this.replied.delete(key);
      if (quoted !== null) this.replied.set(key, quoted);
      if (this.replied.size > MAX_ANSWERED) this.replied.delete(this.replied.keys().next().value!);
    }
    await handler(event);
  }

  /// The message a reply quotes, as its reply carried it (null once it is let go, or where it had no words or files).
  async quoted(thread: ThreadRef, ts: string): Promise<ChatMessage | null> {
    return this.replied.get(`${thread.channel}:${ts}`) ?? null;
  }

  /// A person not bound tries a code: told when it is wrong only while the connect has a code to guess, and not at all
  /// after too many wrong ones.
  private async paired(p: Extract<Parsed, { type: "pair" }>): Promise<void> {
    if (this.pairing === undefined || !this.pairing.live()) {
      this.misses.clear();
      return;
    }
    if ((this.misses.get(p.user.id) ?? 0) >= MAX_MISSES) return;
    const ok = p.code !== null && (await this.pairing.redeem(p.code, p.user));
    const lang = stationLang();
    if (ok) this.misses.delete(p.user.id);
    else this.misses.set(p.user.id, (this.misses.get(p.user.id) ?? 0) + 1);
    const text = ok ? tr(lang, "station.telegram.paired", { station: this.station() }) : tr(lang, "station.telegram.pairInvalid");
    await this.client.sendMessage({ chat_id: p.chat, text }, this.outboundAbort.signal).catch((e) => log.warn("telegram", "pairing answer not sent", { connect: this.connect, error: (e as Error).message }));
  }

  /// A card's button: said in its thread as the person's message, and the card shows the answer.
  private async pressed(p: Extract<Parsed, { type: "callback" }>, handler: Handler): Promise<void> {
    const lang = stationLang();
    const answer = (text?: string) => this.client.answerCallbackQuery(p.id, text, this.outboundAbort.signal).catch(() => {});
    if (!p.admitted) return answer();
    const key = `${p.chat}:${p.message}`;
    let said = p.label;
    if (p.multi !== undefined) {
      if (this.answered.has(key)) return answer(tr(lang, "station.telegram.answeredBefore"));
      // (a press builds only on what its own presser last set: what another person ticked is not on the keyboard they see,
      // and is no choice of theirs, a toggle's or a Submit's)
      const seen = this.picks.get(key);
      const step = pickStep(p.multi, seen !== undefined && seen.user === p.user.id ? seen.mask : null);
      if (step.kind === "keyboard") return this.toggled(p, p.multi, key, step.mask, lang);
      if (step.kind === "empty") return answer(tr(lang, "station.slack.chooseFirst"));
      said = step.text;
    }
    if (said === null) return answer();
    if (this.answered.has(key)) return answer(tr(lang, "station.telegram.answeredBefore"));
    if (p.user.name !== "") this.names.set(p.user.id, p.user.name);
    const press: ChatEvent = { type: "message", message: { channel: p.channel, threadTs: p.threadTs, ts: `cb-${p.id}`, user: p.user.id, text: said, addressed: true } };
    await handler(press);
    // (a press that was passed after it kept failing was not taken: its card is not marked answered, and keeps its keyboard)
    if (passedEvents.has(press)) return answer();
    // (the card ended, or another Submit took it, while the message was on its way: its words are no more to change)
    if (this.answered.has(key)) return answer(tr(lang, "station.telegram.answeredBefore"));
    this.wasAnswered(key);
    this.book?.person(personKey(this.connect, p.user.id), async () => ({ name: p.user.name, email: "" }));
    await answer(tr(lang, "station.telegram.sent"));
    const who = this.knownPerson(p.user.id)?.name || p.user.name;
    await this.client.editMessageReplyMarkup(p.chat, p.message, { inline_keyboard: [] }, this.outboundAbort.signal).catch(() => {});
    if (this.outboundAbort.signal.aborted) return;
    const line = tr(lang, "station.telegram.answeredBy", { name: who, answer: said });
    // The words keep their formatting by their entities (Telegram gives no markup), the answer's line in italics, no parse
    // mode to read it by. A refusal other than "not modified" is tried once more as plain words.
    const edit = answeredEdit(p.text, p.entities ?? [], line);
    try {
      await this.client.editMessageText({ chat_id: p.chat, message_id: p.message, text: edit.text, entities: edit.entities }, this.outboundAbort.signal);
    } catch (e) {
      if (!(e instanceof TelegramApiError) || e.status !== 400 || notModified(e) || this.outboundAbort.signal.aborted) return;
      await this.client.editMessageText({ chat_id: p.chat, message_id: p.message, text: `${p.text}\n\n${line}` }, this.outboundAbort.signal).catch(() => {});
    }
  }

  /// A press on a multi-select card's option: the keyboard shown again with its box set (never an answer, and never thrown:
  /// the update's offset moves on whatever Telegram says). "Not modified" counts as done, a rate limit is told, and any
  /// other refusal is no one's to hear (the person presses again).
  private async toggled(p: Extract<Parsed, { type: "callback" }>, multi: Picks, key: string, mask: number, lang: Lang): Promise<void> {
    const signal = this.outboundAbort.signal;
    const gen = this.picksGen;
    let kept = false;
    let toast: string | undefined;
    try {
      await this.client.editMessageReplyMarkup(p.chat, p.message, pickKeyboard(multi.options, mask, tr(lang, "station.slack.confirm")), signal);
      kept = true;
    } catch (e) {
      if (notModified(e)) kept = true;
      else if (e instanceof TelegramApiError && e.status === 429) toast = tr(lang, "station.telegram.rateLimited", { seconds: Math.max(e.retryAfter ?? 1, 1) });
    }
    if (this.answered.has(key)) {
      // (the card ended while the edit was on its way: the keyboard it put back is taken off again)
      await this.client.editMessageReplyMarkup(p.chat, p.message, { inline_keyboard: [] }, signal).catch(() => {});
    } else if (gen !== this.picksGen) {
      // (the connect started, halted or stopped while the edit was on its way: what it set is old news)
    } else if (kept) {
      this.picks.delete(key);
      this.picks.set(key, { mask, user: p.user.id });
      if (this.picks.size > MAX_ANSWERED) this.picks.delete(this.picks.keys().next().value!);
    } else if (toast === undefined) {
      // (the edit's outcome is not known, as Telegram may have made it and the answer been lost: what was kept may be old,
      // so the keyboard alone is the state from here)
      this.picks.delete(key);
    }
    await this.client.answerCallbackQuery(p.id, toast, signal).catch(() => {});
  }

  private wasAnswered(key: string) {
    this.picks.delete(key);
    this.answered.add(key);
    if (this.answered.size > MAX_ANSWERED) this.answered.delete(this.answered.keys().next().value!);
  }

  private assertActive() {
    if (this.stopped || this.outboundAbort.signal.aborted) throw new Error("Telegram connect stopped; cannot send");
  }

  /// Waits `seconds` on the surface's clock, or until the connect stops (its outbound abort), whichever comes first.
  private async sleepUnlessStopped(seconds: number): Promise<void> {
    const signal = this.outboundAbort.signal;
    if (signal.aborted) return;
    let onAbort = () => {};
    const stopped = Effect.callback<void>((resume) => {
      onAbort = () => resume(Effect.void);
      signal.addEventListener("abort", onAbort, { once: true });
      return Effect.sync(() => signal.removeEventListener("abort", onAbort));
    });
    await Effect.runPromise(Effect.raceFirst(this.clock.sleep(Duration.seconds(seconds)), stopped));
  }

  /// A send, as people are told of its refusals: a blocked bot, a limit that asks too long a wait; a short wait Telegram
  /// asks is waited once.
  private async sending<T>(f: () => Promise<T>, waited = false): Promise<T> {
    this.assertActive();
    try {
      return await f();
    } catch (e) {
      // (an answer that comes after a stop is nothing: no refusal, no second request, never undeliverable)
      this.assertActive();
      if (!(e instanceof TelegramApiError)) throw e;
      if (!waited && e.status === 429 && e.retryAfter !== null && e.retryAfter <= MAX_SEND_WAIT_S) {
        // timer: Telegram's retry_after
        await this.sleepUnlessStopped(e.retryAfter);
        this.assertActive();
        return this.sending(f, true);
      }
      throw this.refused(e);
    }
  }

  /// Whether a failed post is one Telegram can never take (a 403, or a 400 that says the chat or topic is gone): the hub
  /// then passes the update its notice was for, so a dead chat never holds the bot's other chats back.
  undeliverable(e: unknown): boolean {
    if (e instanceof TelegramUndeliverable) return true;
    return e instanceof TelegramApiError && e.status === 400 && UNDELIVERABLE_RE.test(e.description);
  }

  private refused(e: TelegramApiError): Error {
    const lang = stationLang();
    if (e.status === 403) return new TelegramUndeliverable(tr(lang, "station.telegram.blocked", { error: e.description }));
    if (e.status === 429) return new Error(tr(lang, "station.telegram.rateLimited", { seconds: e.retryAfter ?? 0 }));
    // (a Bot API method answers 401 or 404 only for a token that is no good; the connect has halted, and says what to do)
    if (tokenRefused(e.method, e.status)) return new Error(tr(lang, "station.telegram.badToken"));
    return e;
  }

  /// The chat a refusal says a group became, where a request may still go there: once for a post (`moved`: it went to one
  /// already), and never to the chat it was sent to.
  private movedTo(e: TelegramApiError, chat: number | string, moved: boolean): string | null {
    return !moved && e.migrateTo !== null && String(chat) !== e.migrateTo ? e.migrateTo : null;
  }

  /// One text: as MarkdownV2, as plain words when Telegram cannot read its markup, as numbered words when it refuses its
  /// keyboard; to the supergroup a group became when Telegram says so. It answers under `replyTo` only where that is a
  /// message id: a button's answer is kept as `cb-<id>`, which Telegram refuses, and is posted plainly in the thread.
  private async sendText(address: { chat: number; topic: number | null }, chunk: { md: string; v2: string }, keyboard: Json | null, fallback: { md: string; v2: string }[] | null, replyTo: string | undefined, migrated: boolean): Promise<{ id: string; chat: number; how: TailHow | null }> {
    const base: Json = { chat_id: address.chat, ...(address.topic !== null ? { message_thread_id: address.topic } : {}), ...(replyTo !== undefined && /^[1-9][0-9]*$/.test(replyTo) ? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } } : {}) };
    // (`words` are the ones `params.text` says, as markup and as plain: what a failed parse falls back to)
    // (how the message that went was sent, for a card that ends on it later: as plain words, as numbered words, or both)
    let numbered = false;
    const attempt = async (params: Json, words: { md: string; v2: string }, moved: boolean): Promise<{ id: string; chat: number; how: TailHow | null }> => {
      try {
        const sent = await this.sending(() => this.client.sendMessage(params, this.outboundAbort.signal));
        const plain = params.parse_mode === undefined;
        return { id: String(sent.message_id), chat: params.chat_id, how: numbered ? (plain ? "fallback-plain" : "fallback") : plain ? "plain" : null };
      } catch (e) {
        this.assertActive();
        if (!(e instanceof TelegramApiError)) throw e;
        if (e.status === 400 && /can't parse entities/i.test(e.description) && params.parse_mode !== undefined) {
          const { parse_mode: _, ...plain } = params;
          return attempt({ ...plain, text: words.md }, words, moved);
        }
        if (e.status === 400 && keyboard !== null && fallback !== null && fallback.length > 0 && params.reply_markup !== undefined && /button|reply markup|keyboard/i.test(e.description)) {
          // the numbered words, every message of them in order (the options are at their end), the last one's id
          const { reply_markup: _, ...bare } = params;
          numbered = true;
          let sent: { id: string; chat: number; how: TailHow | null } = { id: "", chat: params.chat_id as number, how: null };
          for (const part of fallback) sent = await attempt({ ...bare, chat_id: sent.chat, text: params.parse_mode !== undefined ? part.v2 : part.md }, part, moved || sent.chat !== address.chat);
          return sent;
        }
        if (this.movedTo(e, params.chat_id, moved) !== null) {
          log.warn("telegram", "a group became a supergroup; sent there once", { connect: this.connect, to: e.migrateTo });
          return attempt({ ...params, chat_id: Number(e.migrateTo) }, words, true);
        }
        throw e;
      }
    };
    return attempt({ ...base, text: chunk.v2, parse_mode: "MarkdownV2", ...(keyboard !== null ? { reply_markup: keyboard } : {}) }, chunk, migrated);
  }

  /// Photos as one message (one file) or one album (more), `caption` (a chunk) the words of the first: as MarkdownV2 shown
  /// above the photos, as plain words when Telegram cannot read its markup; to the supergroup a group became when Telegram
  /// says so (once: `migrated` says the post went there already); an album Telegram refuses for a reason of its own (a bad
  /// photo) as its photos one by one, the caption on the first, as it stood (plain or not). Only where there is a caption
  /// does it answer under `replyTo`. Gives the first message's id and where the last went.
  private async sendPhotos(address: { chat: number; topic: number | null }, files: { name: string; path: string }[], caption: { md: string; v2: string } | null, replyTo: string | undefined, migrated: boolean): Promise<{ id: string; chat: number }> {
    const signal = this.outboundAbort.signal;
    const reply = caption !== null && replyTo !== undefined && /^[1-9][0-9]*$/.test(replyTo) ? { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } } : {};
    const single = async (chat: number, file: { name: string; path: string }, words: { md: string; v2: string } | null, plain: boolean, moved: boolean): Promise<{ id: string; chat: number }> => {
      const extra = words === null ? {} : { caption: plain ? words.md : words.v2, ...(plain ? {} : { parse_mode: "MarkdownV2" }), show_caption_above_media: true, ...reply };
      try {
        const sent = await this.sending(() => this.client.sendFile("photo", chat, address.topic, file, signal, extra));
        return { id: String(sent.message_id), chat };
      } catch (e) {
        this.assertActive();
        if (!(e instanceof TelegramApiError)) throw e;
        if (words !== null && !plain && e.status === 400 && /can't parse entities/i.test(e.description)) return single(chat, file, words, true, moved);
        if (this.movedTo(e, chat, moved) !== null) {
          log.warn("telegram", "a group became a supergroup; sent there once", { connect: this.connect, to: e.migrateTo });
          return single(Number(e.migrateTo), file, words, plain, true);
        }
        throw e;
      }
    };
    if (files.length === 1) return single(address.chat, files[0]!, caption, false, migrated);
    const album = async (chat: number, plain: boolean, moved: boolean): Promise<{ id: string; chat: number }> => {
      const media = mediaGroupJson(files.length, caption === null ? null : plain ? caption.md : caption.v2, plain, true);
      try {
        const sent = await this.sending(() => this.client.sendMediaGroup(chat, address.topic, files, media, reply, signal));
        const id = Array.isArray(sent) ? sent[0]?.message_id : sent?.message_id;
        return { id: id != null ? String(id) : "", chat };
      } catch (e) {
        this.assertActive();
        if (!(e instanceof TelegramApiError)) throw e;
        if (caption !== null && !plain && e.status === 400 && /can't parse entities/i.test(e.description)) return album(chat, true, moved);
        if (this.movedTo(e, chat, moved) !== null) {
          log.warn("telegram", "a group became a supergroup; sent there once", { connect: this.connect, to: e.migrateTo });
          return album(Number(e.migrateTo), plain, true);
        }
        // (a chat or topic that is gone, or a move already made, is no album's own fault: its photos one by one would fail the same)
        if (e.status !== 400 || e.migrateTo !== null || this.undeliverable(e)) throw e;
        // (an album is taken whole or not at all: nothing of it is sent twice)
        log.warn("telegram", "an album was refused; its photos go one by one", { connect: this.connect, error: e.description });
        let firstId: string | null = null;
        let at = chat;
        for (const [i, f] of files.entries()) {
          this.assertActive();
          const sent = await single(at, f, i === 0 ? caption : null, plain, moved || at !== chat);
          firstId ??= sent.id;
          at = sent.chat;
        }
        return { id: firstId!, chat: at };
      }
    };
    return album(address.chat, false, migrated);
  }

  /// A file as a document, to the supergroup a group became where Telegram says so (once, as a post's other sends).
  private async sendDocument(address: { chat: number; topic: number | null }, file: { name: string; path: string }, migrated: boolean): Promise<{ id: string; chat: number }> {
    try {
      const sent = await this.sending(() => this.client.sendFile("document", address.chat, address.topic, file, this.outboundAbort.signal));
      return { id: String(sent.message_id), chat: address.chat };
    } catch (e) {
      this.assertActive();
      if (e instanceof TelegramApiError && this.movedTo(e, address.chat, migrated) !== null) {
        log.warn("telegram", "a group became a supergroup; sent there once", { connect: this.connect, to: e.migrateTo });
        return this.sendDocument({ ...address, chat: Number(e.migrateTo) }, file, true);
      }
      throw e;
    }
  }

  /// The agent's words (a question's with its keyboard), then its files: photos as albums (the words their caption where
  /// they are short, one message and no question), the rest each as a document. Files are checked before anything is sent,
  /// so one that cannot go leaves no words posted alone. A question gives the id of the message that has its buttons (where
  /// it is changed when it ends), anything else its first message's.
  async post(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<string> {
    this.assertActive();
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null) throw new Error(`not a Telegram thread: ${thread.channel}/${thread.threadTs}`);
    const lang = stationLang();
    const sizes: number[] = [];
    for (const f of files) {
      const size = (await stat(f.path)).size;
      if (size > MAX_UPLOAD_BYTES) throw new Error(tr(lang, "station.telegram.fileTooBig", { name: f.name, size: `${(size / 1048576).toFixed(1)} MB` }));
      sizes.push(size);
    }
    const { text, keyboard } = formatCard(message, card, lang);
    const chunks = markdownChunks(text);
    if (chunks.length === 0 && files.length === 0) throw new Error("nothing to post");
    const fallback = keyboard !== null ? fallbackChunks(chunks, numberedOptions(card), multiHint(card, lang)) : null;
    const question = keyboard !== null || card?.type === "text" || card?.type === "options";
    let first: string | null = null;
    let asked: string | null = null;
    let chat = address.chat;
    for (const step of postPlan(chunks, files.map((f, i) => ({ name: f.name, size: sizes[i]! })), question, keyboard !== null)) {
      this.assertActive();
      if (step.step === "text") {
        const last = step.chunk === chunks.length - 1;
        const sent = await this.sendText({ ...address, chat }, chunks[step.chunk]!, step.keyboard ? keyboard : null, last ? fallback : null, thread.replyTo, chat !== address.chat);
        chat = sent.chat;
        first ??= sent.id;
        // (a text card has no keyboard, and is ended on this message too: its last)
        if (last && question) {
          asked = sent.id;
          if (sent.how !== null) this.state.addTail(this.connect, `${sent.chat}:${sent.id}`, sent.how);
        }
      } else if (step.step === "document") {
        const sent = await this.sendDocument({ ...address, chat }, files[step.file]!, chat !== address.chat);
        chat = sent.chat;
        first ??= sent.id;
      } else {
        const group = step.step === "photo" ? [step.file] : step.files;
        const sent = await this.sendPhotos({ ...address, chat }, group.map((i) => files[i]!), step.caption ? chunks[0]! : null, thread.replyTo, chat !== address.chat);
        chat = sent.chat;
        first ??= sent.id;
      }
    }
    return asked ?? first!;
  }

  async download(file: InboundFile): Promise<Uint8Array> {
    if (file.url === null || !file.url.startsWith(FILE_SCHEME)) throw new Error(tr(stationLang(), "station.telegram.fileTooBigIn", { name: file.name }));
    return this.client.download(file.url.slice(FILE_SCHEME.length), MAX_DOWNLOAD_BYTES, this.outboundAbort.signal);
  }

  /// "typing" as the agent works, and a 👀 on the message it works on until it stops (reaction.ts); best effort.
  working(thread: ThreadRef, messageTs: string | null, status: string): void {
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null) return;
    if (status.trim() !== "") this.client.sendChatAction(address.chat, address.topic, this.outboundAbort.signal).catch(() => {});
    this.reactions.want(`${thread.channel}/${thread.threadTs}`, address.chat, messageTs, status);
  }

  /// A question that stopped waiting other than by its buttons: its buttons taken away, and why said under its words.
  async cardEnded(thread: ThreadRef, ts: string, text: string, card: Json, end: CardEnd): Promise<void> {
    if (card?.type !== "options" && card?.type !== "text") return;
    if (end.why === "message" && end.byTs.startsWith("cb-")) return;
    const address = addressOf(thread.channel, thread.threadTs);
    if (address === null) return;
    const message = Number(ts);
    if (this.answered.has(`${address.chat}:${message}`)) return;
    this.wasAnswered(`${address.chat}:${message}`);
    const lang = stationLang();
    const who = end.why === "message" ? this.knownPerson(end.by)?.name || null : null;
    // How its message was sent, which only the station knows (Telegram gives no message's text): as plain words where the
    // markup could not be read, as numbered words where the keyboard was refused (none is there to take off then).
    const how = this.state.tail(this.connect, `${address.chat}:${message}`);
    const plain = how === "plain" || how === "fallback-plain";
    const numbered = how === "fallback" || how === "fallback-plain";
    // (only an options card has a keyboard: Telegram refuses to change what has none, "message is not modified")
    const formatted = formatCard(text, card, lang);
    if (card.type === "options" && !numbered && formatted.keyboard !== null) await this.client.editMessageReplyMarkup(address.chat, message, { inline_keyboard: [] }, this.outboundAbort.signal).catch(() => {});
    if (this.outboundAbort.signal.aborted) return;
    const chunks = markdownChunks(formatted.text);
    const shown = (numbered && card.type === "options" ? fallbackChunks(chunks, numberedOptions(card), multiHint(card, lang)) : chunks).at(-1);
    if (shown === undefined) return;
    const ended = endedWords(card, end, who, lang);
    await this.client
      .editMessageText(plain ? { chat_id: address.chat, message_id: message, text: `${shown.md}\n\n${ended}` } : { chat_id: address.chat, message_id: message, text: `${shown.v2}\n\n_${escapeV2(ended)}_`, parse_mode: "MarkdownV2" }, this.outboundAbort.signal)
      .catch(() => {});
  }
}
