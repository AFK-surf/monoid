import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RECORD_BYTES, TRUNCATED_SUFFIX, boundRecordSize } from "../src/garden/chat-records.ts";

// What a record too large for Garden is cut to. `searched` is how it was cut before: a search over lengths, each length
// itself searched for. It is slow and plainly right, so it says what the cut in one pass has to give, byte for byte.

function searchedPrefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const whole = (end: number): number => {
    const code = end > 0 && end < text.length ? text.charCodeAt(end - 1) : 0;
    return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
  };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, whole(mid)), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, whole(lo));
}

function searched(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  const obj = JSON.parse(line) as Record<string, unknown>;
  const shrink = (original: string, set: (v: string) => void): string | null => {
    let lo = 0;
    let hi = Math.max(0, Buffer.byteLength(original, "utf8") - Buffer.byteLength(TRUNCATED_SUFFIX, "utf8"));
    let best: string | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      set(`${searchedPrefix(original, mid)}${TRUNCATED_SUFFIX}`);
      const candidate = JSON.stringify(obj);
      if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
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

const TEXTS: Record<string, string> = {
  plain: "The quick brown fox. ".repeat(6),
  chinese: "聊天同步遇到很长的消息，".repeat(8),
  emoji: "😀👩‍💻🇨🇳".repeat(10),
  escaped: '"\\\n\r\t\b\f\u0000\u001f\u007f/\u2028'.repeat(9),
  "two bytes": "éüñß".repeat(20),
  "lone surrogates": "a\ud83d\ud83d\ude00\ude00b\ud800".repeat(12),
  "ends in half an emoji": `${"x".repeat(60)}\ud83d`,
  mixed: 'a聊"😀\n\ud83dé\\'.repeat(12),
  empty: "",
};
const RECORDS: Record<string, (text: string) => unknown> = {
  message: (text) => ({ type: "message", id: "1", at: "2026-12-24T10:00:00.000Z", author: { kind: "person", id: "lin@example.com" }, text }),
  "its text last but one": (text) => ({ type: "message", id: "1", text, session: { runtime: "claude", id: "s" } }),
  status: (text) => ({ type: "status", id: "t1", status: { state: "waiting", text } }),
  "a text and a status": (text) => ({ type: "message", id: "1", text, status: { text } }),
  "large beside its text": (text) => ({ type: "message", id: "1", text, attachments: [{ name: "n".repeat(150), size: 1, uri: "file://" }], options: ["o"] }),
  "no text": (text) => ({ type: "link", id: "1", author: { id: text } }),
};

for (const [what, record] of Object.entries(RECORDS)) {
  test(`a record is cut as the search cut it, at every limit: ${what}`, () => {
    for (const [name, text] of Object.entries(TEXTS)) {
      const line = JSON.stringify(record(text));
      for (let max = 0; max <= Buffer.byteLength(line, "utf8") + 1; max++) {
        assert.equal(boundRecordSize(line, max), searched(line, max), `${name}, at most ${max} bytes`);
      }
    }
  });
}

test("a record is written out as often whatever its length", (t) => {
  const written = (length: number): number => {
    const line = JSON.stringify({ type: "message", id: "1", text: '😀"聊'.repeat(length) });
    const stringify = t.mock.method(JSON, "stringify");
    const cut = boundRecordSize(line, Math.floor(Buffer.byteLength(line, "utf8") / 2));
    const calls = stringify.mock.callCount();
    stringify.mock.restore();
    assert.ok((JSON.parse(cut) as { text: string }).text.endsWith(TRUNCATED_SUFFIX));
    return calls;
  };
  assert.deepEqual([10, 1_000, 100_000].map(written), [2, 2, 2]);
});

test("a record over Garden's own limit is cut to that limit", () => {
  const cut = boundRecordSize(JSON.stringify({ type: "message", id: "1", text: "x".repeat(MAX_RECORD_BYTES + 200_000) }));
  assert.equal(Buffer.byteLength(cut, "utf8"), MAX_RECORD_BYTES);
});
