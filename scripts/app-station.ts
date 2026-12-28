// The station a desktop app carries (pion/app/native/station_own.h runs it where the machine has none): its channel's
// published release for PLATFORM, held to the release's signed words, stripped to pure Pion (no Node fallback) and put
// in DIR as the app looks for it.
//   app-station.ts DIR darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64 [stable|beta]
//       DIR/station.tar (macOS and Linux: uncompressed so the outer .zip/.dmg/.tar.gz compresses once and deltas diff
//       inside), or stored station.zip (Windows: method 0 so LZMS compresses once and deltas diff inside), and
//       station.build beside it. On Linux and Windows DIR is the program's own.
// The release published last, not one of this very revision: the app's jobs do not wait for the station's, and a core
// speaks to a station a release behind (the root AGENTS.md, Checks and compatibility). A release from before stations had
// a door for the app (no stillfail/APP_DOOR in it) is not carried: a stable app takes the test channel's then, and where
// no release has one the app begins at its sign-in page, a warning on the build (STILLFAIL_STATION_REQUIRED=1:
// an error). Anything else that keeps it from being had or trusted fails the build, never an app shipped without it
// unsaid.
// STILLFAIL_RELEASES: where releases are fetched from (default https://app.still.fail/releases).
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { verifyFeed } from "../shared/release-signed.ts";

const PLATFORMS = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"];
const DOOR = "stillfail/APP_DOOR";
const NONE = "no published release has a door for the app: none carried, so the app begins at its sign-in page";
/// What only a Node station needs, never carried in an app. A release holds none of it any more but NODE_VERSION (for
/// its agents' scripts); one published before still may, so none is required.
export const STRIPPED_NODE_FILES = [
  "stillfail/station/mesh.node",
  "stillfail/station/main.js",
  "stillfail/station/pion-rules/rules.wasm",
  "stillfail/station/admin-cli.js",
  "stillfail/NODE_VERSION",
] as const;
const STRIPPED_FILE_SET = new Set<string>(STRIPPED_NODE_FILES);
const STRIPPED_EMPTY_DIRS = new Set<string>(["stillfail/station/pion-rules"]);

function normPath(raw: string): string {
  let p = raw.replace(/\\/g, "/");
  while (p.startsWith("./")) p = p.slice(2);
  return p;
}

function normKey(raw: string): string {
  return normPath(raw).replace(/\/+$/, "");
}

function requiredEntries(platform: string): string[] {
  const exe = platform.startsWith("win32-") ? ".exe" : "";
  return [
    DOOR,
    `stillfail/mesh/target/release/stillfail-station${exe}`,
    `stillfail/station/stillfail-station-pion${exe}`,
  ];
}

function assertPurePion(label: string, platform: string, present: Set<string>, remaining: Set<string>, keptDirs: Set<string>): void {
  const req = requiredEntries(platform);
  for (const r of req) {
    if (!present.has(r)) throw new Error(`${label} missing required entry before repack: ${r}`);
  }
  for (const r of req) {
    if (!remaining.has(r)) throw new Error(`${label} missing required entry after repack: ${r}`);
  }
  for (const bad of STRIPPED_NODE_FILES) {
    if (remaining.has(bad) || keptDirs.has(bad)) throw new Error(`${label} still contains stripped Node fallback entry: ${bad}`);
  }
}

function cString(buf: Uint8Array, at: number, n: number): string {
  return Buffer.from(buf.subarray(at, at + n)).toString("utf8").replace(/\0.*$/s, "");
}

function parseTarSize(hdr: Uint8Array): number {
  const first = hdr[124]!;
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) throw new Error("negative GNU base-256 tar entry size");
    let n = BigInt(first & 0x3f);
    for (let i = 125; i < 136; i++) n = (n << 8n) | BigInt(hdr[i]!);
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("tar entry size exceeds safe integer");
    return Number(n);
  }
  const text = Buffer.from(hdr.subarray(124, 136)).toString("ascii").replace(/\0.*$/s, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`invalid tar entry size: ${text}`);
  const size = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`invalid tar entry size: ${text}`);
  return size;
}

function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    if (sp < 0) throw new Error("corrupt PAX header (missing space)");
    const lenText = data.subarray(pos, sp).toString("ascii");
    if (!/^[0-9]+$/.test(lenText)) throw new Error(`corrupt PAX header (bad length: ${lenText})`);
    const len = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(len) || len <= sp - pos + 1 || pos + len > data.length) {
      throw new Error("corrupt PAX header (length out of bounds)");
    }
    const rec = data.subarray(sp + 1, pos + len);
    if (rec[rec.length - 1] !== 0x0a) throw new Error("corrupt PAX header (missing newline)");
    const line = rec.subarray(0, rec.length - 1);
    const eq = line.indexOf(0x3d);
    if (eq < 0) throw new Error("corrupt PAX header (missing equals)");
    out.set(line.subarray(0, eq).toString("utf8"), line.subarray(eq + 1).toString("utf8"));
    pos += len;
  }
  return out;
}

type TarBlock = { hdr: Buffer; data: Buffer; pad: Buffer };
type TarRecord = {
  pending: TarBlock[];
  block: TarBlock;
  type: string;
  path: string;
  link: string;
  isDir: boolean;
  isGlobal: boolean;
};

function parseTar(tar: Uint8Array): TarRecord[] {
  const buf = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength);
  const records: TarRecord[] = [];
  let pending: TarBlock[] = [];
  let paxPath: string | null = null;
  let paxLink: string | null = null;
  let paxSize: number | null = null;
  let gnuName: string | null = null;
  let gnuLink: string | null = null;

  for (let at = 0; at < buf.length; ) {
    if (at + 512 > buf.length) throw new Error("truncated tar header");
    const hdr = buf.subarray(at, at + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (hdr[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    const type = String.fromCharCode(hdr[156]!);
    const rawSize = paxSize !== null && type !== "x" && type !== "g" && type !== "L" && type !== "K" ? paxSize : parseTarSize(hdr);
    const dataStart = at + 512;
    const dataEnd = dataStart + rawSize;
    const blockEnd = dataStart + Math.ceil(rawSize / 512) * 512;
    if (blockEnd > buf.length) throw new Error(`truncated tar entry data for ${cString(hdr, 0, 100)}`);
    const data = buf.subarray(dataStart, dataEnd);
    const pad = buf.subarray(dataEnd, blockEnd);
    const block: TarBlock = { hdr, data, pad };
    at = blockEnd;

    if (type === "x") {
      const pax = parsePax(data);
      if (pax.has("path")) paxPath = pax.get("path")!;
      if (pax.has("linkpath")) paxLink = pax.get("linkpath")!;
      if (pax.has("size")) {
        const s = pax.get("size")!;
        if (!/^[0-9]+$/.test(s)) throw new Error(`invalid PAX size: ${s}`);
        const parsed = Number.parseInt(s, 10);
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`invalid PAX size: ${s}`);
        paxSize = parsed;
      }
      pending.push(block);
      continue;
    }
    if (type === "L") {
      const nul = data.indexOf(0);
      gnuName = data.subarray(0, nul >= 0 ? nul : data.length).toString("utf8");
      pending.push(block);
      continue;
    }
    if (type === "K") {
      const nul = data.indexOf(0);
      gnuLink = data.subarray(0, nul >= 0 ? nul : data.length).toString("utf8");
      pending.push(block);
      continue;
    }
    if (type === "g") {
      records.push({ pending: [], block, type, path: "", link: "", isDir: false, isGlobal: true });
      continue;
    }

    const rawName = cString(hdr, 0, 100);
    const magic = cString(hdr, 257, 6);
    const prefix = magic.startsWith("ustar") ? cString(hdr, 345, 155) : "";
    const path = paxPath ?? gnuName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const link = paxLink ?? gnuLink ?? cString(hdr, 157, 100);
    const isDir = type === "5" || path.endsWith("/");
    records.push({ pending, block, type, path, link, isDir, isGlobal: false });
    pending = [];
    paxPath = null;
    paxLink = null;
    paxSize = null;
    gnuName = null;
    gnuLink = null;
  }
  if (pending.length > 0) throw new Error("dangling tar extended header without entry");
  return records;
}

/// Whether a tar (whole, in memory) holds file `name`: full header walk (ustar prefix, PAX, GNU longname, leading `./`).
export function tarHas(tar: Uint8Array, name: string): boolean {
  const want = normKey(name);
  for (const r of parseTar(tar)) {
    if (!r.isGlobal && !r.isDir && normKey(r.path) === want) return true;
  }
  return false;
}

/// Strips Node fallback files (and empty `stillfail/station/pion-rules/`) from a station tar, preserving all modes,
/// symlinks, hardlinks, PAX/GNU extended headers, and entry order. Fails closed if required entries are missing.
export function repackStationTar(tar: Uint8Array, platform: string): Buffer {
  const records = parseTar(tar);
  const beforeFiles = new Set<string>();
  const keptCandidates: TarRecord[] = [];
  const nonEmptyStrippedDirs = new Set<string>();

  for (const r of records) {
    if (r.isGlobal) { keptCandidates.push(r); continue; }
    const key = normKey(r.path);
    if (!r.isDir) beforeFiles.add(key);
    if (STRIPPED_FILE_SET.has(key)) continue;
    keptCandidates.push(r);
    for (const d of STRIPPED_EMPTY_DIRS) {
      if (key.startsWith(`${d}/`)) nonEmptyStrippedDirs.add(d);
    }
  }

  const kept: TarRecord[] = [];
  const afterFiles = new Set<string>();
  const afterDirs = new Set<string>();
  for (const r of keptCandidates) {
    if (r.isGlobal) { kept.push(r); continue; }
    const key = normKey(r.path);
    if (r.isDir && STRIPPED_EMPTY_DIRS.has(key) && !nonEmptyStrippedDirs.has(key)) continue;
    if (r.type === "1" && STRIPPED_FILE_SET.has(normKey(r.link))) {
      throw new Error(`tar hardlink ${r.path} targets stripped Node fallback entry: ${r.link}`);
    }
    if (r.isDir) afterDirs.add(key);
    else afterFiles.add(key);
    kept.push(r);
  }
  assertPurePion("station tar", platform, beforeFiles, afterFiles, afterDirs);

  const chunks: Buffer[] = [];
  for (const r of kept) {
    for (const p of r.pending) chunks.push(p.hdr, p.data, p.pad);
    chunks.push(r.block.hdr, r.block.data, r.block.pad);
  }
  chunks.push(Buffer.alloc(1024));
  const out = Buffer.concat(chunks);

  const checkFiles = new Set<string>();
  const checkDirs = new Set<string>();
  for (const r of parseTar(out)) {
    if (r.isGlobal) continue;
    const key = normKey(r.path);
    if (r.isDir) checkDirs.add(key);
    else checkFiles.add(key);
  }
  assertPurePion("repacked station tar", platform, checkFiles, checkFiles, checkDirs);
  return out;
}

function zipEndRecord(zip: Buffer): { e: number; count: number; size: number; offset: number } {
  let e = -1;
  for (let i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 0xffff; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) { e = i; break; }
  }
  if (e < 0) throw new Error("not a zip (no end of central directory)");
  if (e >= 20 && zip.readUInt32LE(e - 20) === 0x07064b50) throw new Error("a zip64 archive (not taken)");
  const count = zip.readUInt16LE(e + 10);
  const size = zip.readUInt32LE(e + 12);
  const offset = zip.readUInt32LE(e + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new Error("a zip64 archive (not taken)");
  if (zip.readUInt16LE(e + 4) !== 0 || zip.readUInt16LE(e + 6) !== 0 || zip.readUInt16LE(e + 8) !== count) {
    throw new Error("a zip spanning disks (not taken)");
  }
  if (offset + size > e) throw new Error("the zip's central directory is out of place");
  return { e, count, size, offset };
}

function zip64Extra(zip: Buffer, at: number, len: number): boolean {
  for (let p = at; p + 4 <= at + len; p += 4 + zip.readUInt16LE(p + 2)) {
    if (zip.readUInt16LE(p) === 0x0001) return true;
  }
  return false;
}

/// Whether a zip holds file `name`: named in its central directory (leading `./` normalized).
export function zipHas(zip: Uint8Array, name: string): boolean {
  const bytes = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const want = normKey(name);
  const { e, count, offset } = zipEndRecord(bytes);
  for (let p = offset, i = 0; i < count; i++) {
    if (p + 46 > e || bytes.readUInt32LE(p) !== 0x02014b50) throw new Error("the zip's central directory is broken");
    const nameLen = bytes.readUInt16LE(p + 28);
    const size = 46 + nameLen + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
    if (p + size > e) throw new Error("the zip's central directory is broken");
    const entry = bytes.toString("utf8", p + 46, p + 46 + nameLen);
    if (!entry.endsWith("/") && normKey(entry) === want) return true;
    p += size;
  }
  return false;
}

type ParsedZipEntry = {
  name: string;
  key: string;
  isDir: boolean;
  p: number;
  size: number;
  flags: number;
  method: number;
  crc: number;
  packed: number;
  raw: number;
  local: number;
  head: number;
};

function parseZipEntries(zip: Buffer): { e: number; entries: ParsedZipEntry[] } {
  const { e, count, offset } = zipEndRecord(zip);
  const entries: ParsedZipEntry[] = [];
  for (let p = offset, i = 0; i < count; i++) {
    if (p + 46 > e || zip.readUInt32LE(p) !== 0x02014b50) throw new Error("the zip's central directory is broken");
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const packed = zip.readUInt32LE(p + 20);
    const raw = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const size = 46 + nameLen + extraLen + zip.readUInt16LE(p + 32);
    const local = zip.readUInt32LE(p + 42);
    if (p + size > e) throw new Error("the zip's central directory is broken");
    const name = zip.toString("utf8", p + 46, p + 46 + nameLen);
    if (flags & 0x41) throw new Error(`an encrypted zip entry (not taken): ${name}`);
    if (packed === 0xffffffff || raw === 0xffffffff || local === 0xffffffff || zip64Extra(zip, p + 46 + nameLen, extraLen)) {
      throw new Error(`a zip64 entry (not taken): ${name}`);
    }
    if (method !== 0 && method !== 8) throw new Error(`a zip entry packed by method ${method} (not taken): ${name}`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) {
      throw new Error(`a zip entry's local header is missing: ${name}`);
    }
    const localNameLen = zip.readUInt16LE(local + 26);
    const localExtraLen = zip.readUInt16LE(local + 28);
    const head = 30 + localNameLen + localExtraLen;
    if (local + head > zip.length || zip64Extra(zip, local + 30 + localNameLen, localExtraLen)) {
      throw new Error(`a zip64 entry (not taken): ${name}`);
    }
    if (local + head + packed > zip.length) throw new Error(`a zip entry's data goes past the end: ${name}`);
    entries.push({ name, key: normKey(name), isDir: name.endsWith("/"), p, size, flags, method, crc, packed, raw, local, head });
    p += size;
  }
  return { e, entries };
}

/// Strips Node fallback files (and empty `stillfail/station/pion-rules/`) from a station zip and rewrites every entry
/// uncompressed (method 0, no data descriptors) so LZMS compresses once and deltas diff inside. Deterministic and
/// compatible with `System32\tar.exe -xf` and `unzip -t`. Fails closed on missing required entries, zip64, or corruption.
export function repackStationZip(zip: Uint8Array, platform: string): Buffer {
  const bytes = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  const { e, entries } = parseZipEntries(bytes);
  const beforeFiles = new Set<string>();
  const keptCandidates: ParsedZipEntry[] = [];
  const nonEmptyStrippedDirs = new Set<string>();

  for (const entry of entries) {
    if (!entry.isDir) beforeFiles.add(entry.key);
    if (STRIPPED_FILE_SET.has(entry.key)) continue;
    keptCandidates.push(entry);
    for (const d of STRIPPED_EMPTY_DIRS) {
      if (entry.key.startsWith(`${d}/`)) nonEmptyStrippedDirs.add(d);
    }
  }

  const kept: ParsedZipEntry[] = [];
  const afterFiles = new Set<string>();
  const afterDirs = new Set<string>();
  for (const entry of keptCandidates) {
    if (entry.isDir && STRIPPED_EMPTY_DIRS.has(entry.key) && !nonEmptyStrippedDirs.has(entry.key)) continue;
    if (entry.isDir) afterDirs.add(entry.key);
    else afterFiles.add(entry.key);
    kept.push(entry);
  }
  assertPurePion("station zip", platform, beforeFiles, afterFiles, afterDirs);

  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const entry of kept) {
    const body = bytes.subarray(entry.local + entry.head, entry.local + entry.head + entry.packed);
    let data = body;
    if (entry.method === 8) {
      try { data = inflateRawSync(body, { maxOutputLength: Math.max(1, entry.raw) }); }
      catch { throw new Error(`a zip entry does not inflate: ${entry.name}`); }
    }
    if (data.length !== entry.raw || (crc32(data) >>> 0) !== entry.crc) {
      throw new Error(`a zip entry is not the size or CRC its zip says: ${entry.name}`);
    }
    const lh = Buffer.from(bytes.subarray(entry.local, entry.local + entry.head));
    // (bit 3: data descriptor follows; bits 1 and 2: deflate level, meaningless when stored)
    lh.writeUInt16LE(lh.readUInt16LE(6) & ~0x000e, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(entry.crc, 14);
    lh.writeUInt32LE(entry.raw, 18);
    lh.writeUInt32LE(entry.raw, 22);
    const ch = Buffer.from(bytes.subarray(entry.p, entry.p + entry.size));
    ch.writeUInt16LE(entry.flags & ~0x000e, 8);
    ch.writeUInt16LE(0, 10);
    ch.writeUInt32LE(entry.raw, 20);
    ch.writeUInt32LE(at, 42);
    parts.push(lh, data);
    central.push(ch);
    at += entry.head + entry.raw;
    if (at > 0xfffffffe) throw new Error("the zip stored would need zip64 (not taken)");
  }
  const cd = Buffer.concat(central);
  const end = Buffer.from(bytes.subarray(e));
  end.writeUInt16LE(kept.length, 8);
  end.writeUInt16LE(kept.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(at, 16);
  const out = Buffer.concat([...parts, cd, end]);

  const checkFiles = new Set<string>();
  const checkDirs = new Set<string>();
  for (const entry of parseZipEntries(out).entries) {
    if (entry.method !== 0) throw new Error(`repacked zip entry is not stored: ${entry.name}`);
    if (entry.isDir) checkDirs.add(entry.key);
    else checkFiles.add(entry.key);
  }
  assertPurePion("repacked station zip", platform, checkFiles, checkFiles, checkDirs);
  return out;
}

async function getOptional(url: string): Promise<Buffer | null> {
  let why = "";
  for (let tries = 0; tries < 3; tries++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      if (r.status === 404) return null;
      why = `${r.status}`;
    } catch (e) {
      why = String(e);
    }
  }
  throw new Error(`${url}: ${why}`);
}

async function get(url: string): Promise<Buffer> {
  const body = await getOptional(url);
  if (body === null) throw new Error(`${url}: 404`);
  return body;
}

type Had = { build: number; version: string; file: Buffer; tar: Buffer | null };

/// `channel`'s published release for `platform`, held to its signed words; null where it has no door for an app.
async function published(platform: string, channel: string, base: string): Promise<Had | null> {
  const win = platform.startsWith("win32-");
  const beta = channel === "beta";
  const ext = win ? ".zip" : ".tar.gz";
  const feedUrl = `${base}/${beta ? "station-beta.json" : "station.json"}`;
  const mutableUrl = `${base}/${beta ? "beta/" : ""}stillfail-station-${platform}${ext}`;
  const mismatch = () => new Error(`the ${channel} release's ${platform} is not the one its signed words name (one put since: run again)`);
  const digestOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const readFeed = async () => {
    const release = verifyFeed(JSON.parse((await get(feedUrl)).toString("utf8")));
    const said = release.builds[platform];
    if (!said) throw new Error(`the ${channel} release ${release.version} has no ${platform}`);
    return { release, said };
  };
  const archiveUrlFor = (build: number, sha: string) =>
    Number.isSafeInteger(build) && build >= 0 && /^[0-9a-f]{64}$/i.test(sha)
      ? `${base}/station/archive/${beta ? "beta" : "stable"}/${build}-${sha.toLowerCase()}-${platform}${ext}`
      : null;

  let { release, said } = await readFeed();
  let file: Buffer;
  for (let reRead = 0; ; reRead++) {
    const archiveUrl = archiveUrlFor(release.build, said.sha256);
    const archived = archiveUrl ? await getOptional(archiveUrl) : null;
    if (archived !== null) {
      // Immutable archive returned 200: fail closed on mismatch and never fall back to the mutable alias.
      if (digestOf(archived) !== said.sha256.toLowerCase()) throw mismatch();
      file = archived;
      break;
    }
    const mutable = await get(mutableUrl);
    const digest = digestOf(mutable);
    if (digest === said.sha256.toLowerCase()) {
      file = mutable;
      break;
    }
    if (reRead >= 1) throw mismatch();
    const next = await readFeed();
    if (next.release.build < release.build || (next.release.build === release.build && next.said.sha256 === said.sha256)) {
      throw mismatch();
    }
    if (digest === next.said.sha256.toLowerCase()) {
      release = next.release;
      said = next.said;
      file = mutable;
      break;
    }
    release = next.release;
    said = next.said;
  }
  const tar = win ? null : gunzipSync(file, { maxOutputLength: 1 << 30 });
  return (tar ? tarHas(tar, DOOR) : zipHas(file, DOOR)) ? { build: release.build, version: release.version, file, tar } : null;
}

export async function carry(dir: string, platform: string, channel: string, base: string): Promise<string> {
  // (the first stable apps to carry one are built before a stable station with a door is out: the test channel's is, and
  // no app ever goes back to a station older than one it ran, station_own.h)
  const had = (await published(platform, channel, base)) ?? (channel === "stable" ? await published(platform, "beta", base) : null);
  if (!had) return NONE;
  let name: string;
  let bytes: Buffer;
  if (platform.startsWith("win32-")) {
    name = "station.zip";
    bytes = repackStationZip(had.file, platform);
  } else {
    if (!had.tar) throw new Error(`missing unpacked tar for ${platform}`);
    name = "station.tar";
    bytes = repackStationTar(had.tar, platform);
  }
  mkdirSync(dir, { recursive: true });
  for (const old of ["station.tar", "station.tar.xz", "station.tar.gz", "station.zip", "station.build"]) rmSync(join(dir, old), { force: true });
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, "station.build"), `${had.build}\n`);
  return `${name} ${had.version} ${bytes.length} bytes`;
}

if (import.meta.main) {
  const [dir, platform = "", channel = "stable"] = process.argv.slice(2);
  if (!dir || !PLATFORMS.includes(platform) || (channel !== "stable" && channel !== "beta")) {
    console.error(`usage: app-station.ts DIR ${PLATFORMS.join("|")} [stable|beta]`);
    process.exit(2);
  }
  try {
    const said = await carry(dir, platform, channel, process.env.STILLFAIL_RELEASES || "https://app.still.fail/releases");
    // (a stable release never goes out without one: stable.yml)
    if (said === NONE && process.env.STILLFAIL_STATION_REQUIRED === "1") throw new Error(said);
    console.log(`${said === NONE ? "::warning::" : ""}app-station: ${said}`);
  } catch (e) {
    console.error(`app-station: ${(e as Error).message}`);
    process.exit(1);
  }
}
