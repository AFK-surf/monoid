// What the station posts in Feishu (「发出去的样子」): an agent's words as rich-text messages (`post`, an
// `md` element: Feishu reads Markdown much as still.fail does, and other bots can read them back, as they cannot a
// card), and as message cards (JSON 2.0) a question's buttons or field, the answer it got, and the line saying what the
// agent is doing.
import { type Lang, tr } from "../ops/i18n.ts";
import { splitForSlack } from "../sessions/chat.ts";
import { inlineImages, percentDecode } from "../sessions/local-links.ts";

type Json = any;

export type UploadedFeishuFile = {
  path: string;
  name: string;
  msgType: string;
  keyField: "image_key" | "file_key";
  key: string;
};

function isExternalOrResolvedDest(dest: string): boolean {
  const trimmed = dest.trim();
  if (trimmed === "") return true;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("data:") || lower.startsWith("mailto:")) return true;
  if (trimmed.startsWith("img_")) return true;
  return false;
}

function stripFileUrlPrefix(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.startsWith("file://localhost/")) return raw.slice("file://localhost".length);
  if (lower.startsWith("file://")) return raw.slice("file://".length);
  return raw;
}

function normalizeFeishuPath(raw: string): string {
  const slash = raw.replace(/\\/g, "/");
  const abs = slash.startsWith("/");
  const stack: string[] = [];
  for (const seg of slash.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!abs) stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join("/");
  return abs ? `/${joined}` : joined;
}

function pathBasename(norm: string): string {
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

/// Replaces inline Markdown image references (`![alt](dest)`) outside code blocks/spans with uploaded Feishu
/// `image_key`s, downgrades references to non-image / oversized attachments to safe inline text (preventing
/// Feishu 230099 invalid image keys), and merges unreferenced uploaded images into the message body when text is
/// non-empty or a card is attached. Returns the resolved Markdown text and remaining trailing attachments.
export function resolveFeishuImages(text: string, uploaded: UploadedFeishuFile[], hasCard: boolean): { text: string; remaining: UploadedFeishuFile[] } {
  if (uploaded.length === 0) return { text, remaining: [] };
  const normPaths = uploaded.map((u) => normalizeFeishuPath(u.path));
  const nameCounts = new Map<string, number>();
  for (const u of uploaded) nameCounts.set(u.name, (nameCounts.get(u.name) ?? 0) + 1);

  const matchAttachment = (dest: string): number => {
    if (isExternalOrResolvedDest(dest)) return -1;
    const decoded = stripFileUrlPrefix(percentDecode(dest.trim()));
    if (decoded === "") return -1;
    const norm = normalizeFeishuPath(decoded);
    // Priority 1: exact normalized path match.
    for (let i = 0; i < normPaths.length; i++) {
      if (normPaths[i] === norm) return i;
    }
    // Priority 2: unambiguous basename / filename match.
    if (decoded.endsWith("/") || decoded.endsWith("\\")) return -1;
    const base = pathBasename(norm);
    if (base === "" || base === "." || base === "..") return -1;
    if (nameCounts.get(base) !== 1) return -1;
    return uploaded.findIndex((u) => u.name === base);
  };

  const embedded = new Set<number>();
  const images = inlineImages(text);
  let resolved = text;
  if (images.length > 0) {
    const parts: string[] = [];
    let cursor = 0;
    for (const img of images) {
      const idx = matchAttachment(img.destination);
      if (idx < 0) continue;
      const item = uploaded[idx]!;
      parts.push(text.slice(cursor, img.start));
      if (item.msgType === "image" && item.keyField === "image_key" && item.key !== "") {
        parts.push(`![${img.alt}](${item.key})`);
        embedded.add(idx);
      } else {
        const alt = img.alt.trim();
        parts.push(alt !== "" ? `${alt} (\`${item.name}\`)` : `\`${item.name}\``);
      }
      cursor = img.end;
    }
    if (cursor > 0) {
      parts.push(text.slice(cursor));
      resolved = parts.join("");
    }
  }

  // Merge unreferenced uploaded images into the message body when text is non-empty or a card is attached.
  if (resolved.trim() !== "" || hasCard) {
    const extra: string[] = [];
    for (let i = 0; i < uploaded.length; i++) {
      const item = uploaded[i]!;
      if (!embedded.has(i) && item.msgType === "image" && item.keyField === "image_key" && item.key !== "") {
        embedded.add(i);
        extra.push(`![](${item.key})`);
      }
    }
    if (extra.length > 0) {
      const block = extra.join("\n");
      resolved = resolved.trim() === "" ? block : `${resolved}\n\n${block}`;
    }
  }

  const remaining = uploaded.filter((_, i) => !embedded.has(i));
  return { text: resolved, remaining };
}

/// The most of an agent's text one message or card carries (a card is at most 30 KB of JSON; Chinese is three bytes a
/// character).
export const CARD_CHARS = 6000;

/// What a button or a form says back when pressed: the thread it answers in (`t`), and what was chosen (`l`).
export type Answer = { sf: "answer"; t: string; l?: string };

/// What a cap-queue action button says back when pressed.
export type CapActionValue = { sf: "cap_action"; a: "retry" | "reassign"; t: string; k: string; tid: string };

const card = (elements: Json[], summary?: string, header?: Json): Json => ({
  schema: "2.0",
  config: { update_multi: true, enable_forward: true, ...(summary ? { summary: { content: summary } } : {}) },
  ...(header ? { header } : {}),
  body: { elements },
});

const markdown = (content: string, id?: string): Json => ({ tag: "markdown", content, ...(id ? { element_id: id } : {}) });

/// A line in grey, under what it is about.
const note = (content: string): Json => markdown(`<font color='grey'>${content}</font>`);

/// An agent's message as rich-text messages' content: one, or several in order when it is long. A mention is written
/// as in a card (`<at id=ou_xxx></at>`), which `md` writes `<at user_id="ou_xxx"></at>`.
export function textPosts(text: string): string[] {
  return splitForSlack(text, CARD_CHARS)
    .filter((t) => t.trim() !== "")
    .map((t) => {
      const md = t.replace(/<at id=["']?([^"'\s>]+)["']?>/g, '<at user_id="$1">');
      return JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: md }]] } });
    });
}

/// Words as plain text (a button's label, a field's hint).
const plain = (content: string): Json => ({ tag: "plain_text", content });

/// A question's card: its text, then a button for each option (the recommended one last, as still.fail shows them, and
/// filled); or, for one to write, the text under an orange header marking it as a question and a line saying to reply
/// (with its hint), with no field, as a reply in the chat answers it. `thread`: where the answer goes.
export function questionCard(text: string, question: Json, thread: string, lang: Lang): Json {
  const elements: Json[] = [];
  if (text.trim() !== "") elements.push(markdown(text));
  if (question?.type === "options") {
    const options: Json[] = Array.isArray(question.options) ? question.options : [];
    if (question.multiple === true) {
      const recTag = tr(lang, "station.card.recommended");
      const lines = options.map((o, i) => {
        const label = String(o?.label ?? "");
        const rec = o?.recommended === true ? ` (${recTag})` : "";
        const detail = typeof o?.detail === "string" ? o.detail.trim() : "";
        return `${i + 1}. **${label}**${rec}${detail !== "" ? ` — ${detail}` : ""}`;
      });
      if (lines.length > 0) elements.push(markdown(lines.join("\n")));
      elements.push(note(tr(lang, "station.feishu.replyMultiHint")));
    } else {
      const ordered = [...options.filter((o) => o?.recommended !== true), ...options.filter((o) => o?.recommended === true)];
      for (const o of ordered) {
        const label = String(o?.label ?? "");
        const value: Answer = { sf: "answer", t: thread, l: label };
        elements.push({ tag: "button", text: plain(label), type: o?.recommended === true ? "primary_filled" : "default", width: "fill", behaviors: [{ type: "callback", value }] });
        if (typeof o?.detail === "string" && o.detail.trim() !== "") elements.push(note(o.detail));
      }
    }
  } else if (question?.type === "text") {
    const hint = typeof question.placeholder === "string" && question.placeholder.trim() !== "" ? ` · ${question.placeholder.trim()}` : "";
    elements.push(note(`${tr(lang, "station.feishu.replyHint")}${hint}`));
    return card(elements, undefined, { title: plain(tr(lang, "station.card.asking")), template: "orange" });
  }
  return card(elements);
}

/// A cap-queue notice card: its text plus Retry (and Switch account when `switch` is true) callback buttons.
export function capChoiceCard(text: string, c: Json, thread: string, lang: Lang): Json {
  const elements: Json[] = [];
  if (text.trim() !== "") elements.push(markdown(text));
  const session = typeof c?.session === "string" ? c.session : "";
  const turn = typeof c?.turn === "string" ? c.turn : "";
  const canSwitch = c?.switch === true;
  const retryVal: CapActionValue = { sf: "cap_action", a: "retry", t: thread, k: session, tid: turn };
  elements.push({
    tag: "button",
    text: plain(tr(lang, "station.cap.retry")),
    type: canSwitch ? "default" : "primary_filled",
    width: "fill",
    behaviors: [{ type: "callback", value: retryVal }],
  });
  if (canSwitch) {
    const switchVal: CapActionValue = { sf: "cap_action", a: "reassign", t: thread, k: session, tid: turn };
    elements.push({
      tag: "button",
      text: plain(tr(lang, "station.cap.switchAccount")),
      type: "primary_filled",
      width: "fill",
      behaviors: [{ type: "callback", value: switchVal }],
    });
  }
  return card(elements);
}

/// A cap-queue card once an action was accepted: its text, who chose what, green header, no buttons.
export function capActedCard(text: string, who: string, actionLabel: string, lang: Lang): Json {
  const elements: Json[] = [];
  if (text.trim() !== "") elements.push(markdown(text));
  const line = who.trim() !== "" ? tr(lang, "station.cap.acted", { name: who, action: actionLabel }) : actionLabel;
  elements.push(note(line));
  return card(elements, undefined, { title: plain(actionLabel), template: "green" });
}

/// A question's card once answered: its text, and who answered what; nothing to press any more.
export function answeredCard(text: string, who: string, said: string, lang: Lang): Json {
  const elements: Json[] = [];
  if (text.trim() !== "") elements.push(markdown(text));
  elements.push(note(tr(lang, "station.feishu.answered", { name: who, answer: said })));
  return card(elements, undefined, { title: plain(tr(lang, "station.feishu.sent")), template: "green" });
}

/// A question's card that stopped waiting other than by its buttons (connects/card-ends.ts): its text, and why it is
/// closed; nothing to press any more.
export function endedCard(text: string, words: string, template: "grey" | "green" = "grey"): Json {
  const elements: Json[] = [];
  if (text.trim() !== "") elements.push(markdown(text));
  elements.push(note(words));
  return card(elements, undefined, { title: plain(words), template });
}

/// How long a turn took, in words.
export function took(ms: number, lang: Lang): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return tr(lang, "station.feishu.seconds", { s });
  const m = Math.floor(s / 60);
  return tr(lang, "station.feishu.minutes", { m, s: s % 60 });
}

/// What the agent is doing, while it works.
export const workingCard = (status: string): Json => card([note(status)], status);

/// The turn over: how long it took, and where its steps can be read.
export function doneCard(ms: number, page: string | null, lang: Lang): Json {
  const line = tr(lang, "station.feishu.done", { time: took(ms, lang) });
  const history = page !== null ? ` · [${tr(lang, "station.feishu.history")}](${page})` : "";
  return card([note(`${line}${history}`)], line);
}

/// A card's JSON as a message's content: inline, or the CardKit entity it shows.
export const inline = (c: Json): string => JSON.stringify(c);
export const entity = (cardId: string): string => JSON.stringify({ type: "card", data: { card_id: cardId } });
