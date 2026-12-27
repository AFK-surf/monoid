// What a station published of its copy on an S3 target, read out of the test's own S3 (copies-s3.ts): the fence, which
// alone says which catalog stands, and that catalog's root page, which names each generation's head. Read only, and each
// thing held to its name and its seal. A read is one turn of the event loop: nothing the station writes comes between.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { parseEncryptionKey, sfb1Open } from "../../../../station/test/support/replica/crypto.ts";

export type S3Target = { endpoint: string; bucket: string; prefix: string; encryptionKey: string };

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const HASH = /^[0-9a-f]{64}$/;
const GEN = /^[0-9a-z]{1,16}-[0-9a-f]{8}$/;
export const BATCH = /^(\d{10})-(\d{10})-[0-9a-f]{8}\.ndjson\.zst$/;

/// What a station binds a restore's source to, so that it is never read from another target of the same name.
export const targetScope = (t: S3Target) => sha256([t.endpoint, t.bucket, t.prefix, t.encryptionKey].join("\n"));

/// A catalog page's text: as it is, or `ZC1`, its size and one zstd frame.
function pageText(wire: Buffer): string {
  if (!wire.subarray(0, 4).equals(Buffer.from("ZC1\n"))) return wire.toString("utf8");
  const size = wire.readUInt32BE(4);
  const plain = zstdDecompressSync(wire.subarray(8), { maxOutputLength: size });
  assert.equal(plain.length, size, "a catalog page is as long as it says");
  return plain.toString("utf8");
}

/// The generations `origin` has published in workspace `ws`, by the key of each one's head; null with none published.
export function publishedHeads(objects: ReadonlyMap<string, Buffer>, target: S3Target, ws: string, origin: string): { base: string; heads: Map<string, string> } | null {
  const key = parseEncryptionKey(target.encryptionKey);
  const tag = (s: string) => createHmac("sha256", key).update(s).digest("hex").slice(0, 32);
  const base = `${target.prefix === "" ? "" : `${target.prefix}/`}archive/${tag(`ws:${ws}`)}/${tag(`origin:${origin}`)}`;
  const fence = objects.get(`${base}/fence.enc`);
  if (fence === undefined) return null;
  const scope = sha256(`${target.bucket}\n${base}`);
  const fields = sfb1Open(key, { ws, origin, logicalPath: `archive/${scope}/fence` }, fence).toString("utf8").split(" ");
  const [magic, owner, epoch, revision, root, ledger] = fields as [string, string, string, string, string, string];
  assert.ok(fields.length === 6 && magic === "F1", `a fence: ${fields.join(" ")}`);
  assert.equal(owner, origin, "the station's own fence");
  assert.ok(Number(epoch) >= 1 && Number(revision) >= Number(epoch), `the fence's numbers: ${epoch} ${revision}`);
  assert.equal(ledger, "-", "nothing deleted");
  if (root === "-") return null;
  assert.match(root, HASH);
  const page = objects.get(`${base}/idx/${root}.enc`);
  assert.ok(page, "the catalog the fence names is there");
  assert.equal(sha256(page), root, "and is what the fence names");
  const [first, ...lines] = pageText(sfb1Open(key, { ws, origin, logicalPath: "catalog/C1" }, page)).split("\n");
  assert.equal(first, "C1");
  const heads = new Map<string, string>();
  for (const line of lines) {
    const row = JSON.parse(line) as [string, string];
    assert.ok(Array.isArray(row) && row.length === 2 && row.every((x) => typeof x === "string"), `a catalog's row: ${line}`);
    // (a generation with no head of its own yet says `-`)
    if (!row[0].startsWith("h:") || row[1] === "-") continue;
    const gen = row[0].slice(2);
    assert.match(gen, GEN);
    assert.equal(heads.has(gen), false, "a generation once");
    heads.set(gen, row[1]);
  }
  return { base, heads };
}

export type Head = { v: number; origin: string; workspace: string; gen: string; to: number; partial?: true; chats: number; messages: number; batches: string[]; files: Record<string, number>; runs: unknown[] };

/// `v` as the head of a generation, of the form every station reads.
export function headOf(v: any): Head {
  const said = JSON.stringify(v);
  const sizes = (o: any) => o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => HASH.test(k));
  assert.ok(v !== null && typeof v === "object" && v.v === 1 && typeof v.origin === "string" && typeof v.workspace === "string", said);
  assert.ok(typeof v.gen === "string" && GEN.test(v.gen) && Number.isSafeInteger(v.to) && Array.isArray(v.runs), said);
  assert.ok(Array.isArray(v.batches) && v.batches.every((b: unknown) => typeof b === "string" && BATCH.test(b)), said);
  assert.ok(sizes(v.files) && (v.transcriptFiles === undefined || sizes(v.transcriptFiles)), said);
  assert.ok(v.transcriptManifest === undefined || HASH.test(v.transcriptManifest), said);
  assert.ok(v.lightFiles === undefined || (sizes(v.lightFiles) && Object.entries(v.lightFiles).every(([k, size]) => Number.isSafeInteger(size) && (size as number) >= 0 && (!Object.hasOwn(v.files, k) || v.files[k] === size))), said);
  // (what is stored of each file, as it is or packed smaller)
  for (const [k, m] of Object.entries<any>(v.fileMeta ?? {})) {
    assert.ok(HASH.test(k) && m.origSha256 === k && m.origSize === v.files[k] && HASH.test(m.storedSha256) && Number.isSafeInteger(m.storedSize) && m.storedSize >= 0, said);
    if (m.codec === "raw") assert.ok(m.storedSha256 === k && m.storedSize === m.origSize, said);
    else assert.ok((m.codec === "zstd" || m.codec === "precomp2+zstd") && m.origSize >= 16384 && m.origSize <= 16777216 && m.storedSize < m.origSize, said);
  }
  return v;
}
