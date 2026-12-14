// The scale gate's corpus (pion-scale-corpus.mjs) is made of the Pion core alone and holds what it is made to hold:
// - kept by what it is made of (`MADE_OF`, CI's cache key): every file the corpus script reads as code, as far as its
//   imports go, is in it, so that a change to any of them makes the key another and the corpus is made again, never one
//   of before replayed; none of them is of `client/core-ts`;
// - every way the app asks, each in its run, and as many of what each knob makes many of as it says (`corpusFaults`):
//   a corpus less one way, or less the history of the stations down, fails it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { brotliDecompressSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { CORPUS, LIST_FIRST, MADE_OF, SIZES, corpusFaults, corpusKey, firstFrameFault, madeOf } from "./pion-scale-corpus.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const rel = (f) => path.relative(repoRoot, f);

/// Each file of the repository `from` imports, as far as their imports go (static, bare `import "…"` and dynamic,
/// relative specifiers and `new URL(…, import.meta.url)`; packages are the lockfile's).
function imported(from) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+|new URL\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const to = path.resolve(path.dirname(file), m[1]);
      if (!to.includes(`${path.sep}node_modules${path.sep}`) && fs.existsSync(to) && fs.statSync(to).isFile() && /\.(m?js|ts|json)$/.test(to)) walk(to);
    }
  };
  walk(from);
  return [...seen].map(rel).sort();
}

const covered = (f) => MADE_OF.files.includes(f) || MADE_OF.dirs.some((d) => f.startsWith(`${d}/`));

test("every file the corpus script imports, as far as its imports go, is in what the corpus is made of, none of client/core-ts", () => {
  const files = imported(fileURLToPath(CORPUS));
  assert.ok(files.includes("pion/client-core/test/scale/real-size.ts"), files.join(", "));
  assert.deepEqual(files.filter((f) => f.startsWith("client/")), []);
  assert.deepEqual(files.filter((f) => !covered(f)), []);
  for (const f of MADE_OF.files) assert.ok(fs.existsSync(path.join(repoRoot, f)), `${f}: in MADE_OF, not in the repository`);
  for (const d of MADE_OF.dirs) assert.ok(fs.statSync(path.join(repoRoot, d)).isDirectory(), `${d}: in MADE_OF, not a directory`);
  assert.deepEqual([...MADE_OF.dirs, ...MADE_OF.files].filter((f) => f.startsWith("client/")), []);
});

test("a change to any file the corpus is made of makes its key another", () => {
  const files = madeOf();
  const before = corpusKey({}, files);
  assert.notEqual(corpusKey({ stations: 3 }, files), before, "each size its own key");
  for (const f of [
    "pion/client-core/test/scale/real-size.ts", "pion/client-core/scripts/pion-scale-corpus-gen.mjs", "pion/client-core/packages/sync/src/cc_core.pion",
    "pion/client-core/packages/store/src/schema.pion", "pion/client-core/packages/parity_cli/src/b6d2_budget_handlers.pion", "pion/client-core/pion.lock",
    "pion/app/TOOLCHAIN", "pnpm-lock.yaml",
  ]) {
    const at = files.findIndex(([g]) => g === f);
    assert.ok(at >= 0, `${f}: not read for the key`);
    const changed = files.map(([g, d], i) => [g, i === at ? `${d}0` : d]);
    assert.notEqual(corpusKey({}, changed), before, `${f}: changed, the key the same`);
  }
});

test("main makes the corpus again as any file it is made of changes, and for no other", () => {
  // (scale-corpus.yml's push paths: the set the key is of, and the workflow itself)
  const yml = fs.readFileSync(path.join(repoRoot, ".github/workflows/scale-corpus.yml"), "utf8");
  const paths = [...yml.slice(yml.indexOf("    paths:"), yml.indexOf("  workflow_dispatch:")).matchAll(/^\s+- "([^"]+)"$/gm)].map((m) => m[1]).sort();
  const want = [...MADE_OF.dirs.map((d) => `${d}/**`), ...MADE_OF.files, ".github/workflows/scale-corpus.yml"].sort();
  assert.deepEqual(paths, want);
});

/// The corpus of the workspace at `realSize` as the warm restart is told it (`corpus.json.br`, made without its
/// databases: no `parity_cli` here).
async function warm(realSize) {
  const to = mkdtempSync(path.join(os.tmpdir(), "pion-scale-warm-"));
  try {
    await new Promise((resolve, reject) => {
      const w = new Worker(CORPUS, { workerData: { realSize }, argv: ["--to", to], env: { ...process.env, PION_SCALE_SEEDLESS: "1" } });
      w.once("error", reject);
      w.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exited ${code}`))));
    });
    return JSON.parse(brotliDecompressSync(fs.readFileSync(path.join(to, "corpus.json.br"))));
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
}

const corpora = new Map();
const warmAt = async (realSize) => {
  const key = JSON.stringify(realSize);
  if (!corpora.has(key)) corpora.set(key, await warm(realSize));
  return structuredClone(corpora.get(key));
};

test("each size's corpus asks every way the app asks, 96 in its two runs, and holds what its knob makes many of", async () => {
  for (const [name, realSize] of SIZES) {
    const corpus = await warmAt(realSize);
    assert.deepEqual(await corpusFaults(corpus, realSize), [], name);
    assert.equal(Object.values(corpus.runs).reduce((n, r) => n + r.asked.length, 0), 96, name);
  }
});

test("a corpus less one way asked, or asked of another topic, fails", async () => {
  const corpus = await warmAt({});
  corpus.runs["first-page"].asked.splice(7, 1);
  assert.match((await corpusFaults(corpus, {})).join("\n"), /first-page: the ways asked/);
  const other = await warmAt({});
  other.runs["six-pages"].asked[0].subscribe = { ...other.runs["six-pages"].asked[0].subscribe, topic: "chats" };
  assert.match((await corpusFaults(other, {})).join("\n"), /six-pages chat .*six pages: asks chats/);
  // (a way asked with a parameter another: the chats of all, not the viewer's)
  const all = await warmAt({});
  const mine = all.runs["first-page"].asked.find((a) => a.name === "chats mine");
  mine.subscribe = { ...mine.subscribe, mine: false };
  assert.match((await corpusFaults(all, {})).join("\n"), /first-page chats mine: asks \{.*"mine":false/);
  // (the steps that subscribe it, or tell its window, asking another)
  const wired = await warmAt({});
  const steps = wired.runs["first-page"].steps;
  for (const step of steps) {
    if (step.op === "core.wire" && step.args?.msg?.call === "chats.window" && step.args.msg.params.mine === true) step.args.msg.params.mine = false;
  }
  assert.match((await corpusFaults(wired, {})).join("\n"), /first-page chats mine: its window of 30 rows not told before it is asked/);
  // (six pages that go back none: no `chat.older`)
  const short = await warmAt({});
  short.runs["six-pages"].steps = short.runs["six-pages"].steps.filter((s) => s.args?.msg?.call !== "chat.older");
  assert.match((await corpusFaults(short, {})).join("\n"), /six-pages: the chat's pages gone back: \[\], not/);
  // (a knob that makes nothing more)
  const flat = await warmAt({});
  assert.match((await corpusFaults(flat, { chats: 3 })).join("\n"), /the chats listed: 400, not 1200/);
});

/// A run's database holding just what `corpusFaults` reads of it, as a seed at k = 1 holds it: `rows` of it, and the
/// database to take some away from.
function seedLike() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE chat (station TEXT, id TEXT); CREATE TABLE thread (station TEXT, id INTEGER); CREATE TABLE station (address TEXT, kind TEXT);
    CREATE TABLE entry (n INTEGER); CREATE TABLE pc_profile (id INTEGER); CREATE TABLE chat_find_gram (g TEXT); CREATE TABLE md_kept (k TEXT);`);
  const fill = (n, sql, ...params) => { for (let i = 0; i < n; i++) db.prepare(sql).run(...params.map((p) => (typeof p === "function" ? p(i) : p))); };
  fill(80, "INSERT INTO chat VALUES ('ws/ash', ?)", (i) => `c${i}`);
  fill(20, "INSERT INTO thread VALUES ('ws/ash', ?)", (i) => i);
  for (const s of ["maple", "willow", "studio", "cedar"]) fill(1, "INSERT INTO station VALUES (?, 'memory\nlastSeen')", `ws/${s}`);
  for (const s of ["maple", "willow", "studio", "cedar", "ash"]) fill(1, "INSERT INTO station VALUES (?, 'overview')", `ws/${s}`);
  fill(1900, "INSERT INTO entry VALUES (?)", (i) => i);
  fill(40, "INSERT INTO pc_profile VALUES (?)", (i) => i);
  fill(1, "INSERT INTO chat_find_gram VALUES ('abc')");
  fill(1, "INSERT INTO md_kept VALUES ('k')");
  return { db, rows: (sql, ...params) => db.prepare(sql).all(...params).map((r) => Object.values(r)) };
}

test("a corpus whose databases lost the history of the stations down fails", async () => {
  const corpus = await warmAt({});
  const whole = seedLike();
  assert.deepEqual(await corpusFaults(corpus, {}, { "first-page": whole.rows }), []);
  const cleared = seedLike();
  cleared.db.exec("DELETE FROM chat WHERE station = 'ws/ash'; DELETE FROM thread WHERE station = 'ws/ash'; DELETE FROM station WHERE address = 'ws/ash'");
  const faults = (await corpusFaults(corpus, {}, { "first-page": cleared.rows })).join("\n");
  assert.match(faults, /first-page: the chats of the stations down: 0, not 80/);
  assert.match(faults, /first-page: the overviews of the stations down: 0, not 1/);
  const unread = seedLike();
  unread.db.exec("DELETE FROM md_kept; DELETE FROM chat_find_gram");
  assert.match((await corpusFaults(corpus, {}, { "six-pages": unread.rows })).join("\n"), /no chat words found[\s\S]*no Markdown read/);
});

test("a way's first frame is its own value, of its shape", async () => {
  const { ASKED } = await import("./scale/asked.ts");
  assert.deepEqual([...LIST_FIRST].filter((name) => !(name in ASKED)), []);
  const object = "chats";
  assert.equal(LIST_FIRST.has(object), false);
  assert.equal(firstFrameFault({ id: 3001, value: { rows: [] } }, 3001, object), null);
  assert.match(firstFrameFault({ id: 3001, value: null }, 3001, object), /not a value/);
  assert.match(firstFrameFault({ id: 3001 }, 3001, object), /not a value/);
  assert.match(firstFrameFault({ id: 3001, value: 4 }, 3001, object), /not a value/);
  assert.match(firstFrameFault({ id: 3002, value: {} }, 3001, object), /by id 3002, not 3001/);
  assert.match(firstFrameFault({ id: 3001, error: "not_found" }, 3001, object), /a refusal/);
  assert.match(firstFrameFault(null, 3001, object), /not a frame/);
  assert.match(firstFrameFault({ id: 3001, value: [] }, 3001, object), /a list .*not an object/);
  for (const list of LIST_FIRST) {
    assert.equal(firstFrameFault({ id: 3001, value: [] }, 3001, list), null, list);
    assert.match(firstFrameFault({ id: 3001, value: {} }, 3001, list), /an object .*not a list/, list);
  }
});

/// The hybrid seal of the corpus's workspace (`scale/core.ts` `sealWith`) as `client/core-ts/src/vault/crypto.ts` makes
/// it, of fixed keys and coins: `[sha256 of the public key, sha256 of the seal, the seal's length]`.
const PINNED_HYBRID = ["6985f7e317c8504562c0e988b8b4bff8b735f1e76640681d7cfa358cb238874c", "b8111f5daaed15189418d42b67ae8430152afaf259d5277730c795fa0aa4143e", 1558];

test("a hybrid box key and a seal to it are the same each time they are made, and open with its private key", async () => {
  const { boxPublic, sealWith, utf8 } = await import("./scale/core.ts");
  const { createHash } = await import("node:crypto");
  const { chacha20poly1305 } = await import("@noble/ciphers/chacha.js");
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const { hkdf } = await import("@noble/hashes/hkdf.js");
  const { sha256 } = await import("@noble/hashes/sha2.js");
  const { ml_kem768 } = await import("@noble/post-quantum/ml-kem.js");
  const fixed = (b, n) => new Uint8Array(n).fill(b);
  const priv = fixed(0x77, 96);
  const plain = fixed(0x11, 32);
  const context = "stillfail-vault-key/1\0ws\0v\x001";
  const pub = boxPublic(priv);
  assert.match(pub, /^x25519-mlkem768:[A-Za-z0-9_-]{1622}$/);
  assert.equal(boxPublic(priv), pub);
  const seal = () => sealWith(pub, plain, context, fixed(0x80, 32), fixed(0x81, 32));
  const sealed = seal();
  assert.equal(seal(), sealed);
  const digest = (t) => createHash("sha256").update(t).digest("hex");
  assert.deepEqual([digest(pub), digest(sealed), sealed.length], PINNED_HYBRID);
  // (opened as the vault opens it: the ephemeral X25519 key, the ML-KEM-768 ciphertext, then the box)
  const raw = new Uint8Array(Buffer.from(sealed, "base64url"));
  const kemCt = raw.subarray(32, 32 + 1088);
  const xPriv = priv.subarray(0, 32);
  const { publicKey: kemEk, secretKey: kemSk } = ml_kem768.keygen(priv.subarray(32));
  const shared = x25519.getSharedSecret(xPriv, raw.subarray(0, 32));
  const salt = Buffer.concat([raw.subarray(0, 32), x25519.getPublicKey(xPriv), kemCt, kemEk]);
  const key = hkdf(sha256, Buffer.concat([ml_kem768.decapsulate(kemCt, kemSk), shared]), salt, utf8("stillfail-vault-seal/1/x25519-mlkem768"), 32);
  assert.deepEqual(chacha20poly1305(key, new Uint8Array(12), utf8(context)).decrypt(raw.subarray(32 + 1088)), plain);
});
