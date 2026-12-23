// What the scale corpus's workspace (`real-size.ts`) takes of a core, each as the TypeScript core (`client/core-ts`)
// has it, copied byte for byte where it makes a byte of what the stations say (the lock's and the vault's records are
// hashed and signed, and the vault's keys sealed, as `client/core-ts/src/lock.ts` and `vault/crypto.ts` do: the
// deterministic ML-KEM-768 seal with its coins, `@noble/*` at the versions both lockfiles pin), so nothing here reads
// `client/core-ts` and nothing it makes drifts from what that core made of the same workspace.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

// deno-lint-ignore no-explicit-any
type J = any;

export type Topic = { topic: string } & Record<string, unknown>;
export { ed25519 };

// ── bytes (client/core-ts/src/util.ts, client/base64.ts) ──

const encoder = new TextEncoder();
export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export function base64url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]! + B64URL[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]!;
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]!;
  }
  return out;
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

// ── time (client/calendar.ts, client/core-ts/src/views/usage.ts, views/usage-workload.ts) ──

const remEuclid = (a: number, b: number) => ((a % b) + b) % b;
/// A local time's parts: [year, month 1–12, day, weekday 0 = Sunday, hour, minute].
export function local(ms: number, offsetMin: number): [number, number, number, number, number, number] {
  const at = ms + offsetMin * 60_000;
  const days = Math.floor(at / 86_400_000);
  const inDay = Math.trunc(Math.trunc(at - days * 86_400_000) / 60_000);
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const d = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  const weekday = remEuclid(days + 4, 7);
  return [y, m, d, weekday, Math.trunc(inDay / 60), inDay % 60];
}
const two = (n: number) => String(n).padStart(2, "0");
/// 2026-10-01: the day `ms` falls on where the clock is `offset` minutes east of UTC.
export function localDay(ms: number, offset: number): string {
  const [y, m, d] = local(ms, offset);
  return `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}`;
}
const WORKLOAD_QUARTER_MS = 900_000;
const TWO_HOURS_MS = 7_200_000;
const SIX_HOURS_MS = 21_600_000;
const DAY_MS = 86_400_000;
function localMidnightUtc(y: number, m: number, d: number, offsetAt: (ms: number) => number): number {
  const utc0 = Date.UTC(y, m - 1, d);
  let guess = utc0 - offsetAt(utc0) * 60_000;
  guess = utc0 - offsetAt(guess) * 60_000;
  return Math.floor(guess / WORKLOAD_QUARTER_MS) * WORKLOAD_QUARTER_MS;
}
/// The workload page's window of `days` (7 or 30) as the core asks a station for it: 15-minute aligned, `stepMs` a bar.
export function workloadWindow(daysRaw: unknown, dayRaw: unknown, now: number, offsetAt: (ms: number) => number) {
  const days = daysRaw === 30 ? 30 : 7;
  if (typeof dayRaw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dayRaw)) {
    const y = Number(dayRaw.slice(0, 4));
    const m = Number(dayRaw.slice(5, 7));
    const d = Number(dayRaw.slice(8, 10));
    const from = localMidnightUtc(y, m, d, offsetAt);
    let to = localMidnightUtc(y, m, d + 1, offsetAt);
    if (to <= from) to = from + 96 * WORKLOAD_QUARTER_MS;
    return { from, to, stepMs: WORKLOAD_QUARTER_MS, days, dayPicked: true };
  }
  const [ty, tm, td] = local(now, offsetAt(now));
  const stepMs = days === 30 ? SIX_HOURS_MS : TWO_HOURS_MS;
  const today0 = localMidnightUtc(ty, tm, td, offsetAt);
  const tomorrow0 = localMidnightUtc(ty, tm, td + 1, offsetAt);
  const elapsed = Math.max(0, now - today0);
  const stepsStarted = Math.floor(elapsed / stepMs) + 1;
  let to = today0 + stepsStarted * stepMs;
  if (tomorrow0 > today0 && to > tomorrow0) to = tomorrow0;
  const from = to - days * DAY_MS;
  if (to <= from) to = from + days * 96 * WORKLOAD_QUARTER_MS;
  return { from, to, stepMs, days, dayPicked: false };
}

// ── what pages the core reads in (station/channel-kinds.ts `PAGE`, move.ts, lock-pending.ts `FAILED_MOST`) ──

export const PAGE = 50;
export const MOVE_PAGE = 50;
export const MOVE_SHOWN_MOST = 200;
/// The bound a page of a module's items is asked with: a page at least, `MOVE_SHOWN_MOST` at most.
export function moveLimit(limit: unknown): number {
  return Math.min(Math.max(typeof limit === "number" && Number.isInteger(limit) ? limit : MOVE_PAGE, 1), MOVE_SHOWN_MOST);
}
export const FAILED_MOST = 8;

// ── a station's topics, by name (test/views-rig.ts) ──

export const workspace = (): Topic => ({ topic: "workspace", workspace: "ws" });
export const sessions = (st: string): Topic => ({ topic: "sessions", station: st });
export const overview = (st: string): Topic => ({ topic: "overview", station: st });
export const link = (st: string): Topic => ({ topic: "link", station: st });
export const threads = (st: string): Topic => ({ topic: "threads", station: st });
export const rows = (st: string): Topic => ({ topic: "chatRows", station: st });
export const hostOf = (st: string): Topic => ({ topic: "host", station: st });

// ── the lock's entries (client/core-ts/src/lock.ts, shared/lock-form.ts) ──

/// JSON with object keys sorted, no space: what is hashed.
export function canonical(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("lock entries hold integers only");
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  throw new Error("not a lock value");
}
export type Entry = { v: 1; ws: string; seq: number; prev: string | null; at: number; kind: string; body: unknown; sig: { key: string; alg: "Ed25519"; sig: string } };
/// An entry's hash (hex): of everything but its signature.
export function entryHash(e: Omit<Entry, "sig">): string {
  const { v, ws, seq, prev, at, kind, body } = e;
  return hex(sha256(utf8(`stillfail-lock/1\n${canonical({ v, ws, seq, prev, at, kind, body })}`)));
}
/// What a signing key signs for an entry: a tag, then the hash's bytes.
export const lockBytes = (hash: string) => concat(utf8("stillfail-lock/1 sig\0"), unhex(hash));

// ── the vault's records (client/core-ts/src/vault/crypto.ts, shared/box-keys.ts) ──

export const TAG = {
  box: "stillfail-vault-box/1",
  ask: "stillfail-vault-ask/1",
  join: "stillfail-vault-join/1",
  joinDismiss: "stillfail-vault-join-dismiss/1",
  vault: "stillfail-vault/1",
  item: "stillfail-vault-item/1",
  grant: "stillfail-vault-grant/1",
  deny: "stillfail-vault-deny/1",
  browse: "stillfail-vault-browse/1",
  grantRevoke: "stillfail-vault-grant-revoke/1",
  grantAmend: "stillfail-vault-grant-amend/1",
} as const;
export const keyContext = (ws: string, vault: string, epoch: number) => `stillfail-vault-key/1\0${ws}\0${vault}\0${epoch}`;
export const itemContext = (ws: string, vault: string, id: string, version: number, epoch: number) => `stillfail-vault-item/1\0${ws}\0${vault}\0${id}\0${version}\0${epoch}`;

/// A record signed under `tag` by an Ed25519 key, signing the bytes it is given: its tag, a NUL, then the sha256 of the
/// record's canonical text without `sig`.
export function sign<T extends Record<string, unknown>>(o: T, tag: string, signer: { id: string; signBytes(bytes: Uint8Array): string }): T & { sig: J } {
  const { sig: _, ...rest } = o as Record<string, unknown>;
  const bytes = concat(utf8(`${tag}\0`), sha256(utf8(canonical(rest))));
  return { ...o, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(bytes) } };
}

const X25519_KEY_BYTES = 32;
const MLKEM768_EK_BYTES = 1184;
const HYBRID_BOX_PRIV_BYTES = X25519_KEY_BYTES + 64;
const HYBRID_BOX_PREFIX = "x25519-mlkem768:";
const HYBRID_BOX_PUB_BYTES = X25519_KEY_BYTES + MLKEM768_EK_BYTES;
const HYBRID_BOX_KEY_LEN = HYBRID_BOX_PREFIX.length + 1622;

/// The public half of a box private key: 32-byte X25519 (`x25519:<hex>`) or 96-byte hybrid X25519 || ML-KEM-768 seed.
export function boxPublic(priv: Uint8Array): string {
  if (priv.length === X25519_KEY_BYTES) return `x25519:${hex(x25519.getPublicKey(priv))}`;
  if (priv.length === HYBRID_BOX_PRIV_BYTES) {
    const xPub = x25519.getPublicKey(priv.subarray(0, X25519_KEY_BYTES));
    const { publicKey: kemEk, secretKey: kemSk } = ml_kem768.keygen(priv.subarray(X25519_KEY_BYTES));
    kemSk.fill(0);
    return `${HYBRID_BOX_PREFIX}${base64url(concat(xPub, kemEk))}`;
  }
  throw new Error("invalid box private key length");
}
function parseBoxKey(pub: string): { alg: "x25519"; x25519: Uint8Array } | { alg: "x25519-mlkem768"; x25519: Uint8Array; mlkem768: Uint8Array } | null {
  if (/^x25519:[0-9a-f]{64}$/.test(pub)) return { alg: "x25519", x25519: unhex(pub.slice(7)) };
  if (pub.startsWith(HYBRID_BOX_PREFIX) && pub.length === HYBRID_BOX_KEY_LEN) {
    const raw = Buffer.from(pub.slice(HYBRID_BOX_PREFIX.length), "base64url");
    if (raw.length !== HYBRID_BOX_PUB_BYTES) return null;
    return { alg: "x25519-mlkem768", x25519: raw.subarray(0, X25519_KEY_BYTES), mlkem768: raw.subarray(X25519_KEY_BYTES) };
  }
  return null;
}
const SEAL_INFO_TEXT = "stillfail-vault-seal/1";
const NONCE0 = new Uint8Array(12);

/// `plain` sealed to a classical or hybrid box key `pub` under `context`, with this ephemeral X25519 private key and,
/// for a hybrid key, the 32-byte ML-KEM-768 `kemCoins` (deterministic: the same seal each run).
export function sealWith(pub: string, plain: Uint8Array, context: string, eph: Uint8Array, kemCoins?: Uint8Array): string {
  const parsed = parseBoxKey(pub);
  if (!parsed) throw new Error("not an x25519 key");
  const ephPub = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, parsed.x25519);
  if (!shared.some((b) => b !== 0)) throw new Error("invalid box key");
  if (parsed.alg === "x25519") {
    const key = hkdf(sha256, shared, concat(ephPub, parsed.x25519), utf8(SEAL_INFO_TEXT), 32);
    return base64url(concat(ephPub, chacha20poly1305(key, NONCE0, utf8(context)).encrypt(plain)));
  }
  if (kemCoins === undefined) throw new Error("a hybrid seal here is made of its coins, the same each run");
  const { cipherText: kemCt, sharedSecret: kemSs } = ml_kem768.encapsulate(parsed.mlkem768, kemCoins);
  const salt = concat(ephPub, parsed.x25519, kemCt, parsed.mlkem768);
  const key = hkdf(sha256, concat(kemSs, shared), salt, utf8(`${SEAL_INFO_TEXT}/x25519-mlkem768`), 32);
  return base64url(concat(ephPub, kemCt, chacha20poly1305(key, NONCE0, utf8(context)).encrypt(plain)));
}

/// An item's ciphertext: a 12-byte nonce, then ChaCha20-Poly1305 under the vault key with `context` as additional data.
export function encryptWith(key: Uint8Array, plain: Uint8Array, context: string, nonce: Uint8Array): string {
  return base64url(concat(nonce, chacha20poly1305(key, nonce, utf8(context)).encrypt(plain)));
}

// ── whose a row is (client/core-ts/src/station/rows-made.ts `mineFor`) ──

/// Whether a person (as a row names one) is the viewer `me`: by id, by email in any case, or a Slack identity of theirs.
export function mineFor(me: string, selves: readonly string[]): (p: unknown) => boolean {
  const email = me.toLowerCase();
  const slack = new Set(selves);
  return (p: unknown): boolean => {
    if (p === null || typeof p !== "object" || Array.isArray(p)) return false;
    const o = p as Record<string, unknown>;
    const pid = typeof o.id === "string" ? o.id : "";
    const pe = typeof o.email === "string" ? o.email : null;
    return pid === me || (pe !== null && pe.toLowerCase() === email) || (o.via === "slack" && slack.has(pid.slice(pid.lastIndexOf(":") + 1)));
  };
}

// ── a row in the viewer's words (shared/chat-row.ts `worded`, shared/titles.ts `chatTitle`, in the language the
// workspace is held in: client/i18n's zh `core-views.new_chat`, `core-views.direct_message`, `station.chat.quotedOnly`,
// `station.author.admin`) ──

const WORDS = { untitled: "新对话", directMessage: "私信", quotedOnly: "引用了一条消息", admin: "管理员" };
const trim = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
const splitWhitespace = (s: string) => s.split(/\p{White_Space}+/u).filter((w) => w !== "");
function withoutMentions(text: string): string {
  let out = "";
  let rest = text;
  for (let at = rest.indexOf("<@"); at >= 0; at = rest.indexOf("<@")) {
    out += rest.slice(0, at);
    const after = rest.slice(at + 2);
    const end = after.indexOf(">");
    if (end > 0 && /^[A-Z0-9]+$/.test(after.slice(0, end))) rest = after.slice(end + 1);
    else {
      out += "<@";
      rest = after;
    }
  }
  return out + rest;
}
const titledText = (t: J, k: string): string => (typeof t?.[k] === "string" ? trim(t[k]) : "");
/// What a chat is called: the name people or its agent gave it; a chat of the station's own a new chat until then; a
/// Slack or Feishu thread by the first line a person wrote in it, else by its channel.
function chatTitle(t: J, firstText: string | null, channelName: string | null): string {
  const given = titledText(t, "title") || titledText(t, "autoTitle") || null;
  if (given !== null) return given;
  if (typeof t?.surface === "string" && ["chat", "ember", "stillfail"].includes(t.surface)) return WORDS.untitled;
  const first = withoutMentions(firstText ?? "").split("\n").map((l) => splitWhitespace(l).join(" ")).find((l) => l !== "");
  if (first !== undefined) return first;
  const name = trim(channelName ?? "");
  if (name !== "") return typeof t?.surface === "string" && (t.surface.startsWith("feishu:") || t.surface.startsWith("weixin:") || t.surface.startsWith("telegram:") || t.surface.startsWith("group:")) ? name : `#${name}`;
  if (titledText(t, "channel").startsWith("D")) return WORDS.directMessage;
  return WORDS.untitled;
}
/// A row as the device keeps it of its station's list: its title by what names it (`named`), its last message's text
/// where it only quotes, the local page's admin named.
export function worded(row: J): J {
  const { named, ...out } = row;
  if (named !== undefined) out.title = chatTitle(named.thread, named.firstText ?? null, named.channelName ?? null);
  if (out.last && out.last.quotedOnly === true) {
    const { quotedOnly: _, ...last } = out.last;
    out.last = { ...last, text: WORDS.quotedOnly };
  }
  const last = out.last;
  if (last && typeof last === "object" && (last.authorName === null || last.authorName === undefined) && last.authorKind === "person" && last.author === "local") {
    out.last = { ...last, authorName: WORDS.admin };
  }
  if (typeof out.last?.text === "string" && out.last.text.startsWith("<cmft-event ")) throw new Error("a row of a CMFT event: worded here as the core words it first");
  return out;
}
