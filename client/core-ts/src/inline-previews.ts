// A station can keep the text of a small preview beside its immutable upload. The attachment shown anywhere
// is still only metadata. Only the chat page joins the original to the files its agent's words actually place.
import { jsonLength } from "./delta.ts";
import type { Sql } from "./host.ts";
import { get, hex, isObject, sha256, utf8 } from "./util.ts";

const originals = new WeakMap<object, unknown[]>();

export function messageFiles(files: unknown, agent = false): unknown {
  if (!Array.isArray(files)) return files;
  let shown: unknown[] | undefined;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!isObject(f) || !("inlinePreview" in f)) continue;
    const { inlinePreview: _, ...metadata } = f;
    (shown ??= files.slice())[i] = metadata;
  }
  if (agent && shown) originals.set(shown, files);
  return shown ?? files;
}

export function publicEntry(entry: unknown): unknown {
  if (!isObject(entry)) return entry;
  const attachments = messageFiles(entry.attachments);
  return attachments === entry.attachments ? entry : { ...entry, attachments };
}

type Message = { seq: number; placed?: string[]; quotes?: { file?: string }[] };
export type PreviewRow = { index: number; files: unknown[] };

export function previewFiles(files: object): unknown[] | undefined {
  return originals.get(files);
}

// TextEncoder replaces a lone surrogate. Its output could still happen to have the declared size.
const invalid = (s: string) => /[\0\ud800-\udfff]/u.test(s);

const previewName = (name: unknown) => typeof name === "string" && /\.(?:mbui|html?)$/i.test(name);
function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length <= 1022 && !invalid(path) && !!path.trim() &&
    path !== "__proto__" && path !== "constructor" && path !== "prototype";
}

// Only the station's strings can produce a local marker. The edit's own n follows its attachments
// through merge. The digest makes a replacement visible even at the same n, path and length.
export function splitEntry(value: unknown, n: number): [unknown, string | undefined] | undefined {
  if (!isObject(value) || !Array.isArray(value.attachments)) return;
  const files = value.attachments;
  let marked: unknown[] | undefined;
  let texts: Record<number, string> | undefined;
  let left = 16384;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!isObject(file) || !("inlinePreview" in file)) continue;
    const { inlinePreview: text, ...meta } = file;
    (marked ??= files.slice())[i] = meta;
    if (value.kind !== "edit" && (value.kind !== "message" || value.authorKind !== "agent")) continue;
    const { name, path, size } = meta;
    if (!previewName(name) || !validPath(path) || jsonLength(path) > 1024 || typeof size !== "number" || size <= 0 || size > left ||
      typeof text !== "string" || text.length > size || invalid(text)) continue;
    const bytes = utf8(text);
    if (bytes.length !== size) continue;
    left -= size;
    (texts ??= {})[i] = text;
    marked[i] = { ...meta, inlinePreview: [n, hex(sha256(bytes))] };
  }
  if (marked) return [{ ...value, attachments: marked }, texts && JSON.stringify(texts)];
}

type Wanted = { path: string; size: number; text?: string; marker?: object; n?: number; index: number };
type Saved = { station: string; thread: number; text: string };
const saved = new WeakMap<Sql, WeakMap<object, Saved>>();
export type PreviewChat = { station: string; thread: number | null; sql: () => Sql | undefined };

// Walk json_each first: up to four primary key probes even in the longest thread. A broken or
// absent original leaves the file to the normal fetch path. Only ordinal numbers form JSON paths.
function readTexts(chat: PreviewChat, wanted: Wanted[]): void {
  if (chat.thread === null || !wanted.some((w) => w.marker)) return;
  const sql = chat.sql();
  if (!sql) return;
  let cache = saved.get(sql);
  if (!cache) saved.set(sql, cache = new WeakMap());
  const missing: Wanted[] = [];
  for (const w of wanted) {
    if (!w.marker) continue;
    const hit = cache.get(w.marker);
    if (hit && hit.station === chat.station && hit.thread === chat.thread) w.text = hit.text;
    else missing.push(w);
  }
  if (!missing.length) return;
  const query = "SELECT q.key, CASE WHEN json_valid(p.json) THEN json_extract(p.json, '$.' || json_extract(q.value, '$[1]')) END FROM json_each(?) q CROSS JOIN entry_preview p WHERE p.station = ? AND p.thread = ? AND p.n = json_extract(q.value, '$[0]')";
  let rows;
  try {
    rows = sql.all(query, [JSON.stringify(missing.map((w) => [w.n, w.index])), chat.station, chat.thread]);
  } catch {
    // As on a miss, the page still has the file and can fetch it by its usual path.
    return;
  }
  for (const [i, text] of rows) {
    const w = missing[Number(i)];
    if (!w?.marker || typeof text !== "string" || text.length > w.size || invalid(text) || utf8(text).length !== w.size) continue;
    w.text = text;
    cache.set(w.marker, { station: chat.station, thread: chat.thread, text });
  }
}

export function inlinePreviews(rows: PreviewRow[], messages: Message[], at: number | null, chat: PreviewChat): Record<string, string> | undefined {
  let left = 16_384;
  let keys = 1024;
  const wanted: Wanted[] = [];
  // As chat_open_place does, start at the first message at or after the saved position. Otherwise open at the end.
  let start = rows.length;
  if (at !== null) {
    start = 0;
    while (start < rows.length && messages[rows[start]!.index]!.seq < at) start++;
  }
  pick: for (let i = start; i < rows.length + start; i++) {
    const { index, files } = rows[i < rows.length ? i : rows.length + start - i - 1]!;
    const m = messages[index]!;
    for (const name of m.placed ?? []) {
      if (!previewName(name) || (Array.isArray(m.quotes) && m.quotes.some((q) => q?.file === name))) continue;
      const ordinal = files.findIndex((f) => get(f, "name") === name);
      const file = files[ordinal];
      const path = get(file, "path");
      const source = get(file, "inlinePreview");
      const size = get(file, "size");
      if (!validPath(path) || path.length + 2 > keys || wanted.some((w) => w.path === path)) continue;
      if (typeof size !== "number" || !Number.isInteger(size) || size <= 0 || size > left) continue;
      const cost = jsonLength(path);
      if (cost > keys) continue;
      if (typeof source === "string" && source.length <= size && !invalid(source) && utf8(source).length === size) {
        wanted.push({ path, index: ordinal, size, text: source });
      } else if (Array.isArray(source) && source.length === 2 && Number.isSafeInteger(source[0]) && typeof source[1] === "string" && source[1].length === 64) {
        wanted.push({ path, index: ordinal, size, marker: source, n: source[0] });
      } else continue;
      left -= size;
      keys -= cost;
      if (wanted.length === 4) break pick;
    }
  }
  readTexts(chat, wanted);
  let out: Record<string, string> | undefined;
  for (const { path, text } of wanted) if (text !== undefined) (out ??= {})[path] = text;
  return out;
}
