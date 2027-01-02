// The station a desktop app carries (scripts/app-station.ts), of a made-up release server signed with a test key.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { crc32, deflateRawSync, gunzipSync, gzip, gzipSync, zstdCompress, zstdCompressSync } from "node:zlib";
import { STRIPPED_NODE_FILES, repackStationTar, repackStationZip, tarHas, zipHas } from "../scripts/app-station.ts";
import { makeDelta, storedZip } from "../scripts/delta.ts";
import { LINUX_INSTALLED } from "../scripts/release-deltas.ts";

const root = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "app-station-"));
const files = new Map<string, Buffer>();
const requested: string[] = [];
let onRequest: ((url: string) => void) | null = null;
const server = createServer((q, r) => {
  const url = q.url!;
  requested.push(url);
  onRequest?.(url);
  const f = files.get(url);
  r.writeHead(f ? 200 : 404).end(f);
});
let base = "";
let keys = "";

const LONG_REL = `stillfail/skills/${"nested-long-directory-name/".repeat(6)}helper.txt`;

function makeZip(entries: Array<{ name: string; data: Buffer; method?: 0 | 8; mode?: number; descriptor?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const isDir = entry.name.endsWith("/");
    const nameBuf = Buffer.from(entry.name, "utf8");
    const sum = crc32(entry.data) >>> 0;
    const packed = method === 8 && !isDir ? deflateRawSync(entry.data, { level: 6 }) : entry.data;
    const actualMethod = isDir ? 0 : method;
    const flags = entry.descriptor ? 0x0008 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(actualMethod, 8);
    local.writeUInt32LE(entry.descriptor ? 0 : sum, 14);
    local.writeUInt32LE(entry.descriptor ? 0 : packed.length, 18);
    local.writeUInt32LE(entry.descriptor ? 0 : entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const desc = entry.descriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.descriptor) {
      desc.writeUInt32LE(0x08074b50, 0);
      desc.writeUInt32LE(sum, 4);
      desc.writeUInt32LE(packed.length, 8);
      desc.writeUInt32LE(entry.data.length, 12);
    }
    locals.push(local, nameBuf, packed, desc);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix creator so external attrs carry mode
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(actualMethod, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    const mode = entry.mode ?? (isDir ? 0o40755 : 0o100644);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + packed.length + desc.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function readZipMethods(zip: Buffer): Array<{ name: string; method: number; flags: number }> {
  const e = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(e >= 0);
  const count = zip.readUInt16LE(e + 10);
  const offset = zip.readUInt32LE(e + 16);
  const out: Array<{ name: string; method: number; flags: number }> = [];
  for (let p = offset, i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const nameLen = zip.readUInt16LE(p + 28);
    const size = 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
    out.push({ name: zip.toString("utf8", p + 46, p + 46 + nameLen), method, flags });
    p += size;
  }
  return out;
}

function tarHeader(name: string, type: string, size: number, mode = 0o644, linkname = ""): Buffer {
  const hdr = Buffer.alloc(512);
  Buffer.from(name, "utf8").copy(hdr, 0);
  Buffer.from(mode.toString(8).padStart(7, "0") + "\0", "ascii").copy(hdr, 100);
  Buffer.from("0000000\0", "ascii").copy(hdr, 108);
  Buffer.from("0000000\0", "ascii").copy(hdr, 116);
  Buffer.from(size.toString(8).padStart(11, "0") + "\0", "ascii").copy(hdr, 124);
  Buffer.from("00000000000\0", "ascii").copy(hdr, 136);
  hdr.fill(0x20, 148, 156);
  hdr[156] = type.charCodeAt(0);
  Buffer.from(linkname, "utf8").copy(hdr, 157);
  Buffer.from("ustar\0", "ascii").copy(hdr, 257);
  Buffer.from("00", "ascii").copy(hdr, 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(hdr, 148);
  return hdr;
}

function paxRecord(key: string, value: string): Buffer {
  const body = `${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, "utf8");
  let len = bodyBytes + 2;
  while (`${len} `.length + bodyBytes !== len) len = `${len} `.length + bodyBytes;
  return Buffer.from(`${len} ${body}`, "utf8");
}

function tarEntry(name: string, data: Buffer, opts: { type?: string; mode?: number; linkname?: string; paxPath?: string; gnuLongName?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  if (opts.paxPath) {
    const pax = paxRecord("path", opts.paxPath);
    const pad = (512 - (pax.length % 512)) % 512;
    parts.push(tarHeader("PaxHeader/entry", "x", pax.length), pax, Buffer.alloc(pad));
  } else if (opts.gnuLongName) {
    const longBuf = Buffer.from(name + "\0", "utf8");
    const pad = (512 - (longBuf.length % 512)) % 512;
    parts.push(tarHeader("././@LongLink", "L", longBuf.length), longBuf, Buffer.alloc(pad));
  }
  const type = opts.type ?? "0";
  const body = type === "0" ? data : Buffer.alloc(0);
  const pad = (512 - (body.length % 512)) % 512;
  const shortName = opts.paxPath ? "short" : opts.gnuLongName ? name.slice(0, 99) : name;
  parts.push(tarHeader(shortName, type, body.length, opts.mode ?? 0o644, opts.linkname ?? ""), body, Buffer.alloc(pad));
  return Buffer.concat(parts);
}

function makeTar(entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

function pseudoRandom(bytes: number, seed: number): Buffer {
  const buf = Buffer.allocUnsafe(bytes);
  let x = seed >>> 0;
  for (let i = 0; i < bytes; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    if (i + 4 <= bytes) buf.writeUInt32LE(x >>> 0, i);
    else for (let j = i; j < bytes; j++) buf[j] = (x >>> ((j - i) * 8)) & 0xff;
  }
  return buf;
}

function release(build: number, door: boolean, prefix = "", opts: { withWin?: boolean; withImmutable?: boolean } = {}): { feed: Buffer; tar: Buffer; zip: Buffer | null; tarSha: string; zipSha: string | null } {
  const at = join(dir, `r${build}`);
  rmSync(at, { recursive: true, force: true });
  mkdirSync(join(at, "stillfail", "mesh", "target", "release"), { recursive: true });
  mkdirSync(join(at, "stillfail", "rescue"), { recursive: true });
  mkdirSync(join(at, "stillfail", "station", "pion-rules"), { recursive: true });
  mkdirSync(join(at, "stillfail", "skills", "nested-long-directory-name", "nested-long-directory-name", "nested-long-directory-name", "nested-long-directory-name", "nested-long-directory-name", "nested-long-directory-name"), { recursive: true });

  writeFileSync(join(at, "stillfail", "BUILD"), `${build}\n`);
  writeFileSync(join(at, "stillfail", "NODE_VERSION"), "24.22.1\n");
  writeFileSync(join(at, "stillfail", "mesh", "target", "release", "stillfail-station"), `launcher-${build}\n`, { mode: 0o755 });
  writeFileSync(join(at, "stillfail", "rescue", "stillfail-rescue"), "rescue-bin\n", { mode: 0o755 });
  writeFileSync(join(at, "stillfail", "station", "stillfail-station-pion"), "pion-bin-".repeat(400), { mode: 0o755 });
  symlinkSync("stillfail-station-pion", join(at, "stillfail", "station", "stillfail-pion"));
  writeFileSync(join(at, "stillfail", "station", "bridge.mjs"), "export const ok = true;\n");
  writeFileSync(join(at, "stillfail", "station", "mesh.node"), "node-native-addon".repeat(200));
  writeFileSync(join(at, "stillfail", "station", "main.js"), "console.log('node fallback');\n".repeat(200));
  writeFileSync(join(at, "stillfail", "station", "admin-cli.js"), "console.log('admin');\n");
  writeFileSync(join(at, "stillfail", "station", "pion-rules", "rules.wasm"), Buffer.alloc(1024, 0x42));
  writeFileSync(join(at, LONG_REL), "long-path-content\n");
  if (door) writeFileSync(join(at, "stillfail", "APP_DOOR"), "1\n");

  const tarPath = join(at, "s.tar.gz");
  execFileSync("tar", ["-czf", tarPath, "-C", at, "stillfail"]);
  const tar = readFileSync(tarPath);
  const tarSha = createHash("sha256").update(tar).digest("hex");

  const zipEntries: Array<{ name: string; data: Buffer; method?: 0 | 8; mode?: number; descriptor?: boolean }> = [
    { name: "stillfail/BUILD", data: Buffer.from(`${build}\n`), method: 8 },
    { name: "stillfail/NODE_VERSION", data: Buffer.from("24.22.1\n"), method: 8 },
    { name: "stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from(`launcher-${build}\n`), method: 8, mode: 0o100755 },
    { name: "stillfail/mesh/target/release/stillfail-station-w.exe", data: Buffer.from("gui-launcher\n"), method: 8, mode: 0o100755 },
    { name: "stillfail/rescue/stillfail-rescue.exe", data: Buffer.from("rescue-bin\n"), method: 8, mode: 0o100755 },
    { name: "stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion-bin-".repeat(400)), method: 8, mode: 0o100755, descriptor: true },
    { name: "stillfail/station/bridge.mjs", data: Buffer.from("export const ok = true;\n"), method: 8 },
    { name: "stillfail/station/mesh.node", data: Buffer.from("node-native-addon".repeat(200)), method: 8 },
    { name: "stillfail/station/main.js", data: Buffer.from("console.log('node fallback');\n".repeat(200)), method: 8 },
    { name: "stillfail/station/admin-cli.js", data: Buffer.from("console.log('admin');\n"), method: 8 },
    { name: "stillfail/station/pion-rules/", data: Buffer.alloc(0), method: 0, mode: 0o040755 },
    { name: "stillfail/station/pion-rules/rules.wasm", data: Buffer.alloc(1024, 0x42), method: 8 },
  ];
  if (door) zipEntries.push({ name: "stillfail/APP_DOOR", data: Buffer.from("1\n"), method: 8 });
  const zip = opts.withWin ? makeZip(zipEntries) : null;
  const zipPath = join(at, "s.zip");
  const zipSha = zip ? createHash("sha256").update(zip).digest("hex") : null;
  if (zip) writeFileSync(zipPath, zip);

  const feedPath = join(at, "station.json");
  const platformArgs = [`linux-x64=${tarPath}`, `darwin-arm64=${tarPath}`];
  if (opts.withWin) platformArgs.push(`win32-x64=${zipPath}`);
  execFileSync(process.execPath, ["scripts/release-sign.ts", "station", feedPath, "--build", String(build), "--commit", "a".repeat(40), ...platformArgs], {
    cwd: root,
    env: { ...process.env, CI: "", RELEASE_SIGNING_KEY: readFileSync(join(dir, "key.pem"), "utf8"), STILLFAIL_RELEASE_KEYS: keys },
    stdio: "pipe",
  });
  const feed = readFileSync(feedPath);
  const channel = prefix ? "beta" : "stable";
  files.set(`/${prefix ? "station-beta.json" : "station.json"}`, feed);
  for (const p of ["linux-x64", "darwin-arm64"]) {
    files.set(`/${prefix}stillfail-station-${p}.tar.gz`, tar);
    if (opts.withImmutable) files.set(`/station/archive/${channel}/${build}-${tarSha}-${p}.tar.gz`, tar);
  }
  if (zip && zipSha) {
    files.set(`/${prefix}stillfail-station-win32-x64.zip`, zip);
    if (opts.withImmutable) files.set(`/station/archive/${channel}/${build}-${zipSha}-win32-x64.zip`, zip);
  }
  return { feed, tar, zip, tarSha, zipSha };
}

function assertPurePionExtracted(extracted: string, win: boolean): void {
  const exe = win ? ".exe" : "";
  assert.ok(existsSync(join(extracted, "stillfail", "APP_DOOR")));
  assert.ok(existsSync(join(extracted, "stillfail", "mesh", "target", "release", `stillfail-station${exe}`)));
  assert.ok(existsSync(join(extracted, "stillfail", "rescue", `stillfail-rescue${exe}`)));
  assert.ok(existsSync(join(extracted, "stillfail", "station", `stillfail-station-pion${exe}`)));
  assert.equal(readFileSync(join(extracted, "stillfail", "station", "bridge.mjs"), "utf8"), "export const ok = true;\n");
  for (const stripped of STRIPPED_NODE_FILES) {
    assert.equal(existsSync(join(extracted, stripped)), false, `should strip ${stripped}`);
  }
  assert.equal(existsSync(join(extracted, "stillfail", "station", "pion-rules")), false, "empty pion-rules/ should be stripped");
  if (win) {
    assert.ok(existsSync(join(extracted, "stillfail", "mesh", "target", "release", "stillfail-station-w.exe")));
  } else {
    assert.ok((statSync(join(extracted, "stillfail", "mesh", "target", "release", "stillfail-station")).mode & 0o111) !== 0);
    assert.ok((statSync(join(extracted, "stillfail", "rescue", "stillfail-rescue")).mode & 0o111) !== 0);
    assert.ok((statSync(join(extracted, "stillfail", "station", "stillfail-station-pion")).mode & 0o111) !== 0);
    const linkPath = join(extracted, "stillfail", "station", "stillfail-pion");
    assert.ok(lstatSync(linkPath).isSymbolicLink());
    assert.equal(readlinkSync(linkPath), "stillfail-station-pion");
    assert.equal(readFileSync(join(extracted, LONG_REL), "utf8"), "long-path-content\n");
  }
}

let required = "";
const carry = (out: string, ...args: string[]) =>
  new Promise<{ code: number; said: string }>((done) =>
    execFile(
      process.execPath,
      ["scripts/app-station.ts", out, ...args],
      { cwd: root, env: { ...process.env, STILLFAIL_RELEASES: base, STILLFAIL_RELEASE_KEYS: keys, STILLFAIL_STATION_REQUIRED: required } },
      (e, o, err) => done({ code: e ? Number(e.code) : 0, said: o + err }),
    ),
  );

before(async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(dir, "key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
  keys = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the channel's published release is carried stripped to pure Pion with the expected container per OS", async () => {
  release(120, true, "", { withWin: true });
  release(125, true, "beta/", { withWin: true });

  // Linux: uncompressed pure-Pion station.tar
  const linux = join(dir, "linux");
  const said = await carry(linux, "linux-x64");
  assert.equal(said.code, 0, said.said);
  assert.deepEqual(readdirSync(linux).sort(), ["station.build", "station.tar"]);
  assert.equal(readFileSync(join(linux, "station.build"), "utf8"), "120\n");
  const linuxTar = readFileSync(join(linux, "station.tar"));
  assert.equal(linuxTar[0] === 0x1f && linuxTar[1] === 0x8b, false, "Linux station.tar must not be gzipped");
  const linuxUnpack = join(dir, "linux-unpack");
  mkdirSync(linuxUnpack);
  execFileSync("tar", ["-xf", join(linux, "station.tar"), "-C", linuxUnpack]);
  assertPurePionExtracted(linuxUnpack, false);
  assert.equal(readFileSync(join(linuxUnpack, "stillfail", "BUILD"), "utf8"), "120\n");

  // Windows: stored (method=0) pure-Pion station.zip
  const win = join(dir, "win");
  const winSaid = await carry(win, "win32-x64");
  assert.equal(winSaid.code, 0, winSaid.said);
  assert.deepEqual(readdirSync(win).sort(), ["station.build", "station.zip"]);
  assert.equal(readFileSync(join(win, "station.build"), "utf8"), "120\n");
  const winZip = readFileSync(join(win, "station.zip"));
  const entries = readZipMethods(winZip);
  assert.ok(entries.length > 0);
  for (const e of entries) {
    assert.equal(e.method, 0, `expected stored method=0 for ${e.name}`);
    assert.equal(e.flags & 0x0008, 0, `expected data descriptor cleared for ${e.name}`);
  }
  const winUnpack = join(dir, "win-unpack");
  mkdirSync(winUnpack);
  const tarVer = spawnSync("tar", ["--version"], { encoding: "utf8" });
  const isBsdTar = (tarVer.stdout ?? "").includes("bsdtar") || (tarVer.stderr ?? "").includes("bsdtar");
  if (spawnSync("unzip", ["-v"]).status === 0) {
    execFileSync("unzip", ["-t", join(win, "station.zip")], { stdio: "pipe" });
    execFileSync("unzip", ["-oq", join(win, "station.zip"), "-d", winUnpack], { stdio: "pipe" });
    if (isBsdTar) {
      const bsdUnpack = join(dir, "win-unpack-bsdtar");
      mkdirSync(bsdUnpack);
      execFileSync("tar", ["-xf", join(win, "station.zip"), "-C", bsdUnpack]);
      assertPurePionExtracted(bsdUnpack, true);
    }
  } else {
    execFileSync("tar", ["-xf", join(win, "station.zip"), "-C", winUnpack]);
  }
  assertPurePionExtracted(winUnpack, true);
  assert.equal(readFileSync(join(winUnpack, "stillfail", "BUILD"), "utf8"), "120\n");

  // macOS: uncompressed pure-Pion station.tar (neither xz nor gzip)
  const mac = join(dir, "mac");
  const macSaid = await carry(mac, "darwin-arm64", "beta");
  assert.equal(macSaid.code, 0, macSaid.said);
  assert.deepEqual(readdirSync(mac).sort(), ["station.build", "station.tar"]);
  assert.equal(readFileSync(join(mac, "station.build"), "utf8"), "125\n");
  const macTar = readFileSync(join(mac, "station.tar"));
  assert.equal(macTar.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])), false, "macOS station.tar must not be xz");
  assert.equal(macTar[0] === 0x1f && macTar[1] === 0x8b, false, "macOS station.tar must not be gzipped");
  const macUnpack = join(dir, "mac-unpack");
  mkdirSync(macUnpack);
  execFileSync("tar", ["-xf", join(mac, "station.tar"), "-C", macUnpack]);
  assertPurePionExtracted(macUnpack, false);
  assert.equal(readFileSync(join(macUnpack, "stillfail", "BUILD"), "utf8"), "125\n");
});

test("repackStationTar preserves PAX/GNU long names, hardlinks, exec bits, symlinks and fails closed", () => {
  const longP = `stillfail/skills/${"pax-long-segment/".repeat(8)}file.txt`;
  const longG = `stillfail/skills/${"gnu-long-segment/".repeat(8)}file.txt`;
  const strippedPax = "./stillfail/station/pion-rules/rules.wasm";
  const src = makeTar([
    tarEntry("./stillfail/APP_DOOR", Buffer.from("1\n")),
    tarEntry("./stillfail/NODE_VERSION", Buffer.from("24.22.1\n")),
    tarEntry("./stillfail/mesh/target/release/stillfail-station", Buffer.from("st"), { mode: 0o755 }),
    tarEntry("./stillfail/station/stillfail-station-pion", Buffer.from("pion"), { mode: 0o755 }),
    tarEntry("./stillfail/station/stillfail-pion", Buffer.alloc(0), { type: "2", mode: 0o777, linkname: "stillfail-station-pion" }),
    tarEntry("./stillfail/station/pion-rules/", Buffer.alloc(0), { type: "5", mode: 0o755 }),
    tarEntry("short", Buffer.from("wasm"), { paxPath: strippedPax }),
    tarEntry("./stillfail/station/mesh.node", Buffer.from("node")),
    tarEntry("./stillfail/station/main.js", Buffer.from("js")),
    tarEntry("./stillfail/station/admin-cli.js", Buffer.from("admin")),
    tarEntry("short", Buffer.from("pax-data"), { paxPath: longP }),
    tarEntry(longG, Buffer.from("gnu-data"), { gnuLongName: true }),
    tarEntry("./stillfail/station/pion-hardlink", Buffer.alloc(0), { type: "1", mode: 0o755, linkname: "./stillfail/station/stillfail-station-pion" }),
  ]);
  const out = repackStationTar(src, "linux-x64");
  assert.equal(tarHas(out, "stillfail/APP_DOOR"), true);
  assert.equal(tarHas(out, longP), true);
  assert.equal(tarHas(out, longG), true);
  for (const s of STRIPPED_NODE_FILES) assert.equal(tarHas(out, s), false);

  const unpack = join(dir, "tar-edge");
  mkdirSync(unpack);
  const tarFile = join(dir, "edge.tar");
  writeFileSync(tarFile, out);
  execFileSync("tar", ["-xf", tarFile, "-C", unpack]);
  assert.equal(readFileSync(join(unpack, longP), "utf8"), "pax-data");
  assert.equal(readFileSync(join(unpack, longG), "utf8"), "gnu-data");
  assert.equal(readFileSync(join(unpack, "stillfail/station/pion-hardlink"), "utf8"), "pion");
  assert.equal(existsSync(join(unpack, "stillfail/station/pion-rules")), false);
  assert.equal(readlinkSync(join(unpack, "stillfail/station/stillfail-pion")), "stillfail-station-pion");

  // Non-empty pion-rules/ must be retained
  const keepDir = makeTar([
    tarEntry("stillfail/APP_DOOR", Buffer.from("1\n")),
    tarEntry("stillfail/mesh/target/release/stillfail-station", Buffer.from("st"), { mode: 0o755 }),
    tarEntry("stillfail/station/stillfail-station-pion", Buffer.from("pion"), { mode: 0o755 }),
    tarEntry("stillfail/station/pion-rules/", Buffer.alloc(0), { type: "5", mode: 0o755 }),
    tarEntry("stillfail/station/pion-rules/rules.wasm", Buffer.from("wasm")),
    tarEntry("stillfail/station/pion-rules/keep.txt", Buffer.from("keep")),
  ]);
  const keptOut = repackStationTar(keepDir, "linux-x64");
  assert.equal(tarHas(keptOut, "stillfail/station/pion-rules/rules.wasm"), false);
  assert.equal(tarHas(keptOut, "stillfail/station/pion-rules/keep.txt"), true);

  // A legacy release with NODE_VERSION still has it stripped
  const pure = repackStationTar(makeTar([
    tarEntry("stillfail/APP_DOOR", Buffer.from("1\n")),
    tarEntry("stillfail/NODE_VERSION", Buffer.from("24.22.1\n")),
    tarEntry("stillfail/mesh/target/release/stillfail-station", Buffer.from("st"), { mode: 0o755 }),
    tarEntry("stillfail/station/stillfail-station-pion", Buffer.from("pion"), { mode: 0o755 }),
    tarEntry("stillfail/station/browser-run.mjs", Buffer.from("mjs")),
  ]), "linux-x64");
  assert.equal(tarHas(pure, "stillfail/station/browser-run.mjs"), true);
  for (const s of STRIPPED_NODE_FILES) assert.equal(tarHas(pure, s), false);

  // Fail closed: missing stillfail-station-pion
  assert.throws(
    () => repackStationTar(makeTar([
      tarEntry("stillfail/APP_DOOR", Buffer.from("1\n")),
      tarEntry("stillfail/mesh/target/release/stillfail-station", Buffer.from("st")),
    ]), "linux-x64"),
    /stillfail-station-pion/,
  );
  // Fail closed: kept hardlink targeting stripped file
  assert.throws(
    () => repackStationTar(makeTar([
      tarEntry("stillfail/APP_DOOR", Buffer.from("1\n")),
      tarEntry("stillfail/mesh/target/release/stillfail-station", Buffer.from("st")),
      tarEntry("stillfail/station/stillfail-station-pion", Buffer.from("pion")),
      tarEntry("stillfail/station/main.js", Buffer.from("js")),
      tarEntry("stillfail/station/bad-link", Buffer.alloc(0), { type: "1", linkname: "stillfail/station/main.js" }),
    ]), "linux-x64"),
    /hardlink.*stripped/,
  );
  // Fail closed: truncated tar
  assert.throws(() => repackStationTar(src.subarray(0, 700), "linux-x64"), /truncated/);
});

test("repackStationZip normalizes ./, keeps non-empty pion-rules/, and fails closed", () => {
  const src = makeZip([
    { name: "./stillfail/APP_DOOR", data: Buffer.from("1\n") },
    { name: "./stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from("st") },
    { name: "./stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion"), descriptor: true },
    { name: "./stillfail/station/mesh.node", data: Buffer.from("node") },
    { name: "./stillfail/station/main.js", data: Buffer.from("js") },
    { name: "./stillfail/station/admin-cli.js", data: Buffer.from("admin") },
    { name: "./stillfail/NODE_VERSION", data: Buffer.from("24.22.1\n") },
    { name: "./stillfail/station/pion-rules/", data: Buffer.alloc(0), method: 0 },
    { name: "./stillfail/station/pion-rules/rules.wasm", data: Buffer.from("wasm") },
    { name: "./stillfail/station/pion-rules/keep.txt", data: Buffer.from("keep") },
  ]);
  const out = repackStationZip(src, "win32-x64");
  assert.equal(zipHas(out, "stillfail/APP_DOOR"), true);
  assert.equal(zipHas(out, "stillfail/station/pion-rules/keep.txt"), true);
  for (const s of STRIPPED_NODE_FILES) assert.equal(zipHas(out, s), false);
  for (const e of readZipMethods(out)) assert.equal(e.method, 0);

  // A legacy release with NODE_VERSION still has it stripped
  const pure = repackStationZip(makeZip([
    { name: "stillfail/APP_DOOR", data: Buffer.from("1\n") },
    { name: "stillfail/NODE_VERSION", data: Buffer.from("24.22.1\n") },
    { name: "stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from("st") },
    { name: "stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion") },
    { name: "stillfail/station/browser-run.mjs", data: Buffer.from("mjs") },
  ]), "win32-x64");
  assert.equal(zipHas(pure, "stillfail/station/browser-run.mjs"), true);
  for (const s of STRIPPED_NODE_FILES) assert.equal(zipHas(pure, s), false);

  // Fail closed: missing stillfail-station-pion.exe
  assert.throws(
    () => repackStationZip(makeZip([
      { name: "stillfail/APP_DOOR", data: Buffer.from("1\n") },
      { name: "stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from("st") },
    ]), "win32-x64"),
    /stillfail-station-pion\.exe/,
  );
  // Fail closed: missing stillfail-station.exe
  assert.throws(
    () => repackStationZip(makeZip([
      { name: "stillfail/APP_DOOR", data: Buffer.from("1\n") },
      { name: "stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion") },
    ]), "win32-x64"),
    /stillfail-station\.exe/,
  );
  // Fail closed: missing APP_DOOR
  assert.throws(
    () => repackStationZip(makeZip([
      { name: "stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from("st") },
      { name: "stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion") },
    ]), "win32-x64"),
    /APP_DOOR/,
  );
});

test("a release with no door for the app is not carried, and the app is built", async () => {
  files.clear();
  release(121, false);
  release(126, false, "beta/");
  const out = join(dir, "none");
  const said = await carry(out, "linux-x64");
  assert.equal(said.code, 0, said.said);
  assert.match(said.said, /none carried/);
  assert.equal(existsSync(out), false);
  required = "1";
  const held = await carry(out, "linux-x64");
  required = "";
  assert.equal(held.code, 1, held.said);
});

test("a stable app takes the test channel's while no stable station has a door", async () => {
  files.clear();
  release(123, false);
  release(127, true, "beta/");
  const out = join(dir, "early");
  assert.equal((await carry(out, "linux-x64", "stable")).code, 0);
  assert.equal(readFileSync(join(out, "station.build"), "utf8"), "127\n");
});

test("a file its signed words do not name fails the build", async () => {
  release(122, true);
  files.set("/stillfail-station-linux-x64.tar.gz", Buffer.from("something else"));
  const said = await carry(join(dir, "bad"), "linux-x64");
  assert.equal(said.code, 1);
  assert.match(said.said, /signed words/);
  assert.equal(existsSync(join(dir, "bad")), false);
  assert.equal((await carry(join(dir, "gone"), "win32-x64")).code, 1);
});

test("uses the immutable archive when a concurrent publish overwrites the mutable alias", async () => {
  files.clear();
  const r200 = release(200, true, "beta/", { withWin: true, withImmutable: true });
  const r201 = release(201, true, "beta/", { withWin: true });
  files.set("/station-beta.json", r200.feed);
  files.set("/beta/stillfail-station-win32-x64.zip", r201.zip!);
  files.set("/beta/stillfail-station-linux-x64.tar.gz", r201.tar);
  requested.length = 0;

  const winOut = join(dir, "race-win");
  const winRes = await carry(winOut, "win32-x64", "beta");
  assert.equal(winRes.code, 0, winRes.said);
  assert.equal(readFileSync(join(winOut, "station.build"), "utf8"), "200\n");
  assert.deepEqual(readFileSync(join(winOut, "station.zip")), repackStationZip(r200.zip!, "win32-x64"));
  assert.equal(requested.includes("/beta/stillfail-station-win32-x64.zip"), false);

  const linuxOut = join(dir, "race-linux");
  const linuxRes = await carry(linuxOut, "linux-x64", "beta");
  assert.equal(linuxRes.code, 0, linuxRes.said);
  assert.equal(readFileSync(join(linuxOut, "station.build"), "utf8"), "200\n");
  assert.deepEqual(readFileSync(join(linuxOut, "station.tar")), repackStationTar(gunzipSync(r200.tar), "linux-x64"));
  assert.equal(requested.includes("/beta/stillfail-station-linux-x64.tar.gz"), false);
});

test("falls back on 404 and re-reads the feed once when it flips during mutable download", async () => {
  files.clear();
  const rA = release(300, true, "beta/");
  const rB = release(301, true, "beta/");
  files.clear();
  files.set("/station-beta.json", rA.feed);
  files.set("/beta/stillfail-station-linux-x64.tar.gz", rB.tar);
  requested.length = 0;
  onRequest = (url) => {
    if (url === "/beta/stillfail-station-linux-x64.tar.gz") files.set("/station-beta.json", rB.feed);
  };
  try {
    const out = join(dir, "flip-linux");
    const res = await carry(out, "linux-x64", "beta");
    assert.equal(res.code, 0, res.said);
    assert.equal(readFileSync(join(out, "station.build"), "utf8"), "301\n");
    assert.deepEqual(readFileSync(join(out, "station.tar")), repackStationTar(gunzipSync(rB.tar), "linux-x64"));
    assert.equal(requested.filter((u) => u === "/station-beta.json").length, 2);
    assert.equal(requested.filter((u) => u === "/beta/stillfail-station-linux-x64.tar.gz").length, 1);
  } finally {
    onRequest = null;
  }
});

test("fails closed when the immutable archive returns 200 with tampered bytes", async () => {
  files.clear();
  const r = release(400, true, "beta/", { withWin: true, withImmutable: true });
  files.set(`/station/archive/beta/400-${r.zipSha}-win32-x64.zip`, Buffer.from("tampered zip"));
  files.set(`/station/archive/beta/400-${r.tarSha}-linux-x64.tar.gz`, Buffer.from("tampered tar"));
  requested.length = 0;

  const winBad = join(dir, "tampered-win");
  const winRes = await carry(winBad, "win32-x64", "beta");
  assert.equal(winRes.code, 1, winRes.said);
  assert.match(winRes.said, /signed words/);
  assert.equal(existsSync(winBad), false);
  assert.equal(requested.includes("/beta/stillfail-station-win32-x64.zip"), false);

  const linuxBad = join(dir, "tampered-linux");
  const linuxRes = await carry(linuxBad, "linux-x64", "beta");
  assert.equal(linuxRes.code, 1, linuxRes.said);
  assert.match(linuxRes.said, /signed words/);
  assert.equal(existsSync(linuxBad), false);
  assert.equal(requested.includes("/beta/stillfail-station-linux-x64.tar.gz"), false);
});

test("LINUX_INSTALLED accepts both station.tar and legacy station.tar.gz", () => {
  assert.equal(LINUX_INSTALLED.test("station.tar"), true);
  assert.equal(LINUX_INSTALLED.test("station.tar.gz"), true);
  assert.equal(LINUX_INSTALLED.test("station.build"), true);
  assert.equal(LINUX_INSTALLED.test("station.tar.xz"), false);
  assert.equal(LINUX_INSTALLED.test("station.zip"), false);
});

function makeBinaryLike(bytes: number, seed: number): Buffer {
  // Structured 64-byte instruction-like chunks with deterministic variation so deflate/gzip actually compresses (~2x),
  // mirroring a real PE/ELF binary rather than incompressible white noise (which zlib stores uncompressed).
  const out = Buffer.allocUnsafe(bytes);
  let x = seed >>> 0;
  const motif = Buffer.alloc(256);
  for (let i = 0; i < motif.length; i += 4) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    motif.writeUInt32LE(x >>> 0, i);
  }
  for (let off = 0; off < bytes; off += 64) {
    const end = Math.min(64, bytes - off);
    const baseOff = ((off / 64) * 17) % 192;
    motif.copy(out, off, baseOff, baseOff + end);
    if (end >= 4) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      out.writeUInt32LE((x & 0x0000ffff) >>> 0, off);
    }
  }
  return out;
}

const gzipAsync = promisify(gzip);
const zstdCompressAsync = promisify(zstdCompress);

function xzCompressAsync(tar: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("xz", ["-6", "-T0", "-c"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`xz exited ${code}: ${Buffer.concat(stderr).toString("utf8")}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(tar);
  });
}

test("pure-Pion uncompressed containers shrink bsdiff deltas dramatically on Win, Linux, and macOS", async (t) => {
  // Keep every repackaged archive >= PREFIXED_FROM (1 MiB) so all three "after" deltas exercise delta-fast.c,
  // while shrinking the synthetic binaries 4x to cut xz compression time.
  const pionV1 = makeBinaryLike(1024 * 1024, 0x12345678);
  // Insert 128 bytes near the start (simulating a typical 1-build recompile shifting the tail of the binary)
  const inserted = pseudoRandom(128, 0x9abcdef0);
  const pionV2 = Buffer.concat([pionV1.subarray(0, 128 * 1024), inserted, pionV1.subarray(128 * 1024)]);
  const launcher = makeBinaryLike(256 * 1024, 0x2468ace0);
  const meshNode = makeBinaryLike(512 * 1024, 0x13579bdf);
  const mainJs = makeBinaryLike(128 * 1024, 0xdeadbeef);
  const rulesWasm = makeBinaryLike(128 * 1024, 0xcafebabe);
  const adminJs = Buffer.from("console.log('admin');\n");
  const nodeVer = Buffer.from("24.22.1\n");

  const buildWin = (pion: Buffer) => makeZip([
    { name: "stillfail/APP_DOOR", data: Buffer.from("1\n") },
    { name: "stillfail/NODE_VERSION", data: nodeVer },
    { name: "stillfail/mesh/target/release/stillfail-station.exe", data: launcher, mode: 0o100755 },
    { name: "stillfail/station/stillfail-station-pion.exe", data: pion, mode: 0o100755 },
    { name: "stillfail/station/mesh.node", data: meshNode },
    { name: "stillfail/station/main.js", data: mainJs },
    { name: "stillfail/station/admin-cli.js", data: adminJs },
    { name: "stillfail/station/pion-rules/", data: Buffer.alloc(0), method: 0 },
    { name: "stillfail/station/pion-rules/rules.wasm", data: rulesWasm },
  ]);
  const buildTar = (pion: Buffer) => makeTar([
    tarEntry("stillfail/APP_DOOR", Buffer.from("1\n")),
    tarEntry("stillfail/NODE_VERSION", nodeVer),
    tarEntry("stillfail/mesh/target/release/stillfail-station", launcher, { mode: 0o755 }),
    tarEntry("stillfail/station/stillfail-station-pion", pion, { mode: 0o755 }),
    tarEntry("stillfail/station/mesh.node", meshNode),
    tarEntry("stillfail/station/main.js", mainJs),
    tarEntry("stillfail/station/admin-cli.js", adminJs),
    tarEntry("stillfail/station/pion-rules/", Buffer.alloc(0), { type: "5", mode: 0o755 }),
    tarEntry("stillfail/station/pion-rules/rules.wasm", rulesWasm),
  ]);

  const winOldBefore = buildWin(pionV1);
  const winNewBefore = buildWin(pionV2);
  const winOldAfter = repackStationZip(winOldBefore, "win32-x64");
  const winNewAfter = repackStationZip(winNewBefore, "win32-x64");
  const linuxTarV1 = buildTar(pionV1);
  const linuxTarV2 = buildTar(pionV2);
  const hasXz = spawnSync("xz", ["--version"]).status === 0;
  const macInnerBefore = (tar: Buffer) => (hasXz ? xzCompressAsync(tar) : gzipAsync(tar, { level: 6 }));

  // Start all heavy async compressions together so xz runs in parallel with itself and with the sync delta work.
  const winOuterBeforeP = zstdCompressAsync(winNewBefore);
  const winOuterAfterP = zstdCompressAsync(winNewAfter);
  const linuxOldBeforeP = gzipAsync(linuxTarV1, { level: 6 });
  const linuxNewBeforeP = gzipAsync(linuxTarV2, { level: 6 });
  const macOldInnerBeforeP = macInnerBefore(linuxTarV1);
  const macNewInnerBeforeP = macInnerBefore(linuxTarV2);

  const winDeltaBefore = makeDelta(winOldBefore, winNewBefore, [], [], []);
  const winDeltaAfter = makeDelta(winOldAfter, winNewAfter, [], [], []);

  const [linuxOldBefore, linuxNewBefore] = await Promise.all([linuxOldBeforeP, linuxNewBeforeP]);
  const linuxOldAfter = repackStationTar(gunzipSync(linuxOldBefore), "linux-x64");
  const linuxNewAfter = repackStationTar(gunzipSync(linuxNewBefore), "linux-x64");
  const linuxOuterBeforeP = gzipAsync(linuxNewBefore, { level: 6 });
  const linuxOuterAfterP = gzipAsync(linuxNewAfter, { level: 6 });
  const linuxDeltaBefore = makeDelta(linuxOldBefore, linuxNewBefore, [], [], []);
  const linuxDeltaAfter = makeDelta(linuxOldAfter, linuxNewAfter, [], [], []);

  const macOldInnerAfter = repackStationTar(linuxTarV1, "darwin-arm64");
  const macNewInnerAfter = repackStationTar(linuxTarV2, "darwin-arm64");
  const wrapMacZip = (name: string, data: Buffer) =>
    makeZip([{ name: `Still.app/Contents/Resources/station/${name}`, data, method: 8, mode: 0o100644 }]);
  const macZipOldAfter = wrapMacZip("station.tar", macOldInnerAfter);
  const macZipNewAfter = wrapMacZip("station.tar", macNewInnerAfter);
  const macDeltaAfter = makeDelta(storedZip(macZipOldAfter), storedZip(macZipNewAfter), [], [], []);

  const [winOuterBefore, winOuterAfter, linuxOuterBefore, linuxOuterAfter, macOldInnerBefore, macNewInnerBefore] =
    await Promise.all([winOuterBeforeP, winOuterAfterP, linuxOuterBeforeP, linuxOuterAfterP, macOldInnerBeforeP, macNewInnerBeforeP]);
  const macExt = hasXz ? "station.tar.xz" : "station.tar.gz";
  const macZipOldBefore = wrapMacZip(macExt, macOldInnerBefore);
  const macZipNewBefore = wrapMacZip(macExt, macNewInnerBefore);
  const macDeltaBefore = makeDelta(storedZip(macZipOldBefore), storedZip(macZipNewBefore), [], [], []);

  const pct = (a: number, b: number) => `${(((b - a) / a) * 100).toFixed(1)}%`;
  t.diagnostic(`win inner: before=${winNewBefore.length}B after=${winNewAfter.length}B (${pct(winNewBefore.length, winNewAfter.length)})`);
  t.diagnostic(`win outer(zstd): before=${winOuterBefore.length}B after=${winOuterAfter.length}B (${pct(winOuterBefore.length, winOuterAfter.length)})`);
  t.diagnostic(`win delta: before=${winDeltaBefore.length}B after=${winDeltaAfter.length}B (${pct(winDeltaBefore.length, winDeltaAfter.length)})`);
  t.diagnostic(`linux inner: before=${linuxNewBefore.length}B after=${linuxNewAfter.length}B (${pct(linuxNewBefore.length, linuxNewAfter.length)})`);
  t.diagnostic(`linux outer(gzip): before=${linuxOuterBefore.length}B after=${linuxOuterAfter.length}B (${pct(linuxOuterBefore.length, linuxOuterAfter.length)})`);
  t.diagnostic(`linux delta: before=${linuxDeltaBefore.length}B after=${linuxDeltaAfter.length}B (${pct(linuxDeltaBefore.length, linuxDeltaAfter.length)})`);
  t.diagnostic(`mac inner(${macExt}->station.tar): before=${macNewInnerBefore.length}B after=${macNewInnerAfter.length}B (${pct(macNewInnerBefore.length, macNewInnerAfter.length)})`);
  t.diagnostic(`mac outer(zip): before=${macZipNewBefore.length}B after=${macZipNewAfter.length}B (${pct(macZipNewBefore.length, macZipNewAfter.length)})`);
  t.diagnostic(`mac delta(storedZip): before=${macDeltaBefore.length}B after=${macDeltaAfter.length}B (${pct(macDeltaBefore.length, macDeltaAfter.length)})`);

  assert.ok(winDeltaAfter.length < winDeltaBefore.length * 0.1, `expected win delta shrink: ${winDeltaBefore.length} -> ${winDeltaAfter.length}`);
  assert.ok(linuxDeltaAfter.length < linuxDeltaBefore.length * 0.1, `expected linux delta shrink: ${linuxDeltaBefore.length} -> ${linuxDeltaAfter.length}`);
  assert.ok(macDeltaAfter.length < macDeltaBefore.length * 0.1, `expected mac delta shrink: ${macDeltaBefore.length} -> ${macDeltaAfter.length}`);
});

function buildSignedWinArm64Release(build: number): { feed: Buffer; zip: Buffer; zipSha: string } {
  const at = join(dir, `retry-r${build}`);
  rmSync(at, { recursive: true, force: true });
  mkdirSync(at, { recursive: true });
  const zip = makeZip([
    { name: "stillfail/APP_DOOR", data: Buffer.from("1\n"), method: 8 },
    { name: "stillfail/mesh/target/release/stillfail-station.exe", data: Buffer.from(`launcher-${build}\n`), method: 8, mode: 0o100755 },
    { name: "stillfail/station/stillfail-station-pion.exe", data: Buffer.from("pion-arm64-".repeat(200)), method: 8, mode: 0o100755 },
  ]);
  const zipPath = join(at, "s.zip");
  writeFileSync(zipPath, zip);
  const zipSha = createHash("sha256").update(zip).digest("hex");
  const feedPath = join(at, "station.json");
  execFileSync(process.execPath, ["scripts/release-sign.ts", "station", feedPath, "--build", String(build), "--commit", "b".repeat(40), `win32-arm64=${zipPath}`], {
    cwd: root,
    env: { ...process.env, CI: "", RELEASE_SIGNING_KEY: readFileSync(join(dir, "key.pem"), "utf8"), STILLFAIL_RELEASE_KEYS: keys },
    stdio: "pipe",
  });
  return { feed: readFileSync(feedPath), zip, zipSha };
}

function runAppStation(
  out: string,
  args: string[],
  envBase: string,
  extraEnv: Record<string, string> = {},
  timeoutMs = 5_000,
): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; elapsedMs: number }> {
  const started = performance.now();
  return new Promise((done) => {
    execFile(
      process.execPath,
      ["scripts/app-station.ts", out, ...args],
      {
        cwd: root,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        env: {
          ...process.env,
          STILLFAIL_RELEASES: envBase,
          STILLFAIL_RELEASE_KEYS: keys,
          STILLFAIL_APP_STATION_HEADER_TIMEOUT_MS: "150",
          STILLFAIL_APP_STATION_STALL_TIMEOUT_MS: "150",
          STILLFAIL_APP_STATION_ATTEMPT_TIMEOUT_MS: "1500",
          STILLFAIL_APP_STATION_RETRY_MS: "10",
          ...extraEnv,
        },
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { signal?: string; killed?: boolean }) | null;
        done({
          code: e ? (typeof e.code === "number" ? e.code : null) : 0,
          signal: e?.signal ?? null,
          stdout,
          stderr,
          elapsedMs: Math.round(performance.now() - started),
        });
      },
    );
  });
}

async function startTempServer(
  t: { after: (fn: () => void) => void },
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void,
): Promise<string> {
  const srv = createServer(handler);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

test("retries after hung response headers and logs attempt, phase, and timing", async (t) => {
  const rel = buildSignedWinArm64Release(501);
  const archivePath = `/station/archive/beta/501-${rel.zipSha}-win32-arm64.zip`;
  let archiveHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      if (archiveHits === 1) {
        req.on("close", () => res.destroy());
        return; // hang before sending response headers
      }
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "retry-headers");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 2);
  assert.equal(readFileSync(join(out, "station.build"), "utf8"), "501\n");
  assert.deepEqual(readFileSync(join(out, "station.zip")), repackStationZip(rel.zip, "win32-arm64"));
  assert.match(got.stderr, /start platform=win32-arm64 channel=beta/);
  assert.match(got.stderr, /fetch beta-archive attempt=1\/3 phase=headers bytes=0 .*error=headers idle timeout.*retry_in=10ms/);
  assert.match(got.stderr, /fetch beta-archive attempt=2\/3 status=200 bytes=\d+ headers=\d+ms total=\d+ms/);
  assert.match(got.stderr, /repack station\.zip done output=\d+B elapsed=\d+ms/);
});

test("retries after mid-body stall and logs partial bytes received", async (t) => {
  const rel = buildSignedWinArm64Release(502);
  const archivePath = `/station/archive/beta/502-${rel.zipSha}-win32-arm64.zip`;
  let archiveHits = 0;
  const half = Math.max(1, Math.floor(rel.zip.length / 2));
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      if (archiveHits === 1) {
        req.on("close", () => res.destroy());
        res.writeHead(200, { "content-type": "application/zip", "content-length": String(rel.zip.length) });
        res.write(rel.zip.subarray(0, half));
        return; // stall mid-body
      }
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "retry-body-stall");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 2);
  assert.equal(readFileSync(join(out, "station.build"), "utf8"), "502\n");
  assert.match(got.stderr, new RegExp(`fetch beta-archive attempt=1/3 phase=body bytes=${half} .*error=body idle timeout.*retry_in=10ms`));
  assert.match(got.stderr, /fetch beta-archive attempt=2\/3 status=200 bytes=\d+ headers=\d+ms total=\d+ms/);
});

test("retries transient 503 with exponential backoff and succeeds on second attempt", async (t) => {
  const rel = buildSignedWinArm64Release(503);
  const archivePath = `/station/archive/beta/503-${rel.zipSha}-win32-arm64.zip`;
  let feedHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      feedHits++;
      if (feedHits === 1) {
        res.writeHead(503).end("unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "retry-503");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(feedHits, 2);
  assert.match(got.stderr, /fetch beta-feed attempt=1\/3 status=503 .*retry_in=10ms/);
  assert.match(got.stderr, /fetch beta-feed attempt=2\/3 status=200 bytes=\d+/);
});

test("404 on archive falls back directly to mutable without retrying and logs fallback", async (t) => {
  const rel = buildSignedWinArm64Release(504);
  const archivePath = `/station/archive/beta/504-${rel.zipSha}-win32-arm64.zip`;
  let archiveHits = 0;
  let mutableHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      res.writeHead(404).end("missing");
      return;
    }
    if (req.url === "/beta/stillfail-station-win32-arm64.zip") {
      mutableHits++;
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "archive-404-mutable");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 1);
  assert.equal(mutableHits, 1);
  assert.match(got.stderr, /fetch beta-archive attempt=1\/3 status=404/);
  assert.match(got.stderr, /archive miss \(404\), falling back to mutable/);
  assert.match(got.stderr, /fetch beta-mutable attempt=1\/3 status=200/);
});

test("fails closed on non-retryable 403 and on archive SHA256 mismatch without falling back to mutable", async (t) => {
  const rel = buildSignedWinArm64Release(505);
  const archivePath = `/station/archive/beta/505-${rel.zipSha}-win32-arm64.zip`;
  let mode: "403" | "tampered" = "403";
  let archiveHits = 0;
  let mutableHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      if (mode === "403") res.writeHead(403).end("forbidden");
      else res.writeHead(200, { "content-type": "application/zip" }).end(Buffer.from("corrupt"));
      return;
    }
    if (req.url === "/beta/stillfail-station-win32-arm64.zip") {
      mutableHits++;
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });

  const out403 = join(dir, "fail-403");
  const r403 = await runAppStation(out403, ["win32-arm64", "beta"], srvBase);
  assert.equal(r403.code, 1, `stdout=${r403.stdout}\nstderr=${r403.stderr}`);
  assert.equal(archiveHits, 1, "403 must not retry");
  assert.equal(mutableHits, 0, "403 on archive must not fall back to mutable");
  assert.equal(existsSync(out403), false);
  assert.match(r403.stderr, /fetch beta-archive attempt=1\/3 status=403/);

  mode = "tampered";
  archiveHits = 0;
  const outSha = join(dir, "fail-sha");
  const rSha = await runAppStation(outSha, ["win32-arm64", "beta"], srvBase);
  assert.equal(rSha.code, 1, `stdout=${rSha.stdout}\nstderr=${rSha.stderr}`);
  assert.equal(archiveHits, 1);
  assert.equal(mutableHits, 0);
  assert.equal(existsSync(outSha), false);
  assert.match(rSha.stderr, /archive digest mismatch/);
  assert.match(rSha.stderr, /signed words/);
});

test("logs all 3 attempts when every retry hangs before headers and exits 1 quickly", async (t) => {
  const rel = buildSignedWinArm64Release(506);
  const archivePath = `/station/archive/beta/506-${rel.zipSha}-win32-arm64.zip`;
  let archiveHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      req.on("close", () => res.destroy());
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "retry-exhausted");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 1, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 3);
  assert.equal(existsSync(out), false);
  assert.match(got.stderr, /attempt=1\/3 phase=headers .*retry_in=10ms/);
  assert.match(got.stderr, /attempt=2\/3 phase=headers .*retry_in=20ms/);
  assert.match(got.stderr, /attempt=3\/3 phase=headers/);
});

test("aborts low-throughput body early, switches to a fresh TCP socket on retry, and succeeds", async (t) => {
  const rel = buildSignedWinArm64Release(507);
  const archivePath = `/station/archive/beta/507-${rel.zipSha}-win32-arm64.zip`;
  const archiveRequests: Array<{ port: number | undefined; connection: string | undefined }> = [];
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveRequests.push({ port: req.socket.remotePort, connection: req.headers.connection });
      if (archiveRequests.length === 1) {
        req.on("close", () => res.destroy());
        res.writeHead(200, { "content-type": "application/zip", "content-length": String(rel.zip.length) });
        res.write(rel.zip.subarray(0, 16));
        return; // hold open after tiny chunk so rate guard fires well before idle timeout
      }
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "retry-low-rate-fresh-socket");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase, {
    STILLFAIL_APP_STATION_STALL_TIMEOUT_MS: "1500",
    STILLFAIL_APP_STATION_ATTEMPT_TIMEOUT_MS: "2500",
    STILLFAIL_APP_STATION_RATE_WINDOW_MS: "120",
    STILLFAIL_APP_STATION_MIN_BYTES_PER_SEC: "500000",
  });
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveRequests.length, 2);
  assert.ok(archiveRequests[0]!.port && archiveRequests[1]!.port, "expected client remotePort on both attempts");
  assert.notEqual(archiveRequests[1]!.port, archiveRequests[0]!.port, "retry must open a fresh TCP socket");
  assert.equal(archiveRequests[1]!.connection, "close");
  assert.equal(readFileSync(join(out, "station.build"), "utf8"), "507\n");
  assert.deepEqual(readFileSync(join(out, "station.zip")), repackStationZip(rel.zip, "win32-arm64"));
  assert.match(got.stderr, /fetch beta-archive attempt=1\/3 phase=body bytes=16 .*rate=\S+ transport=fetch error=low throughput .*retry_in=10ms/);
  assert.match(got.stderr, /fetch beta-archive attempt=2\/3 status=200 bytes=\d+ headers=\d+ms total=\d+ms rate=\S+ transport=fresh/);
  assert.ok(got.elapsedMs < 1500, `expected early abort well before 1500ms stall timeout, got ${got.elapsedMs}ms`);
});

test("healthy chunked transfer completes without false low-throughput abort", async (t) => {
  const rel = buildSignedWinArm64Release(508);
  const archivePath = `/station/archive/beta/508-${rel.zipSha}-win32-arm64.zip`;
  let archiveHits = 0;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      res.writeHead(200, { "content-type": "application/zip" });
      const chunkSize = Math.max(1, Math.ceil(rel.zip.length / 4));
      for (let off = 0; off < rel.zip.length; off += chunkSize) {
        res.write(rel.zip.subarray(off, off + chunkSize));
      }
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "healthy-chunked");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase, {
    STILLFAIL_APP_STATION_RATE_WINDOW_MS: "500",
    STILLFAIL_APP_STATION_MIN_BYTES_PER_SEC: "1000",
  });
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 1);
  assert.deepEqual(readFileSync(join(out, "station.zip")), repackStationZip(rel.zip, "win32-arm64"));
  assert.doesNotMatch(got.stderr, /low throughput/);
  assert.match(got.stderr, /fetch beta-archive attempt=1\/3 status=200 bytes=\d+ headers=\d+ms total=\d+ms rate=\S+ transport=fetch/);
});

test("exits 1 within rate windows across 3 low-throughput attempts with distinct sockets and rate logs", async (t) => {
  const rel = buildSignedWinArm64Release(509);
  const archivePath = `/station/archive/beta/509-${rel.zipSha}-win32-arm64.zip`;
  const archivePorts: Array<number | undefined> = [];
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archivePorts.push(req.socket.remotePort);
      req.on("close", () => res.destroy());
      res.writeHead(200, { "content-type": "application/zip", "content-length": String(rel.zip.length) });
      res.write(rel.zip.subarray(0, 16));
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "low-rate-exhausted");
  const got = await runAppStation(
    out,
    ["win32-arm64", "beta"],
    srvBase,
    {
      STILLFAIL_APP_STATION_STALL_TIMEOUT_MS: "1500",
      STILLFAIL_APP_STATION_ATTEMPT_TIMEOUT_MS: "2500",
      STILLFAIL_APP_STATION_RATE_WINDOW_MS: "100",
      STILLFAIL_APP_STATION_MIN_BYTES_PER_SEC: "500000",
    },
    3_000,
  );
  assert.equal(got.code, 1, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archivePorts.length, 3);
  assert.equal(new Set(archivePorts).size, 3, `expected 3 distinct sockets, got ${archivePorts.join(",")}`);
  assert.equal(existsSync(out), false);
  assert.ok(got.elapsedMs < 1500, `expected 3 early aborts well before 1500ms, got ${got.elapsedMs}ms`);
  assert.match(got.stderr, /attempt=1\/3 phase=body bytes=16 .*rate=\S+ transport=fetch error=low throughput .*retry_in=10ms/);
  assert.match(got.stderr, /attempt=2\/3 phase=body bytes=16 .*rate=\S+ transport=fresh error=low throughput .*retry_in=20ms/);
  assert.match(got.stderr, /attempt=3\/3 phase=body bytes=16 .*rate=\S+ transport=fresh error=low throughput/);
});

test("fresh retry socket follows 302 redirect and returns verified bytes", async (t) => {
  const rel = buildSignedWinArm64Release(510);
  const archivePath = `/station/archive/beta/510-${rel.zipSha}-win32-arm64.zip`;
  const targetPath = "/redirected/station.zip";
  let archiveHits = 0;
  let redirectHits = 0;
  const archivePorts: Array<number | undefined> = [];
  let redirectPort: number | undefined;
  const srvBase = await startTempServer(t, (req, res) => {
    if (req.url === "/station-beta.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(rel.feed);
      return;
    }
    if (req.url === archivePath) {
      archiveHits++;
      archivePorts.push(req.socket.remotePort);
      if (archiveHits === 1) {
        res.writeHead(503).end("retry on fresh socket");
        return;
      }
      res.writeHead(302, { location: targetPath }).end();
      return;
    }
    if (req.url === targetPath) {
      redirectHits++;
      redirectPort = req.socket.remotePort;
      res.writeHead(200, { "content-type": "application/zip" }).end(rel.zip);
      return;
    }
    res.writeHead(404).end();
  });
  const out = join(dir, "fresh-redirect-302");
  const got = await runAppStation(out, ["win32-arm64", "beta"], srvBase);
  assert.equal(got.code, 0, `stdout=${got.stdout}\nstderr=${got.stderr}`);
  assert.equal(archiveHits, 2);
  assert.equal(redirectHits, 1);
  assert.notEqual(archivePorts[1], archivePorts[0], "retry must use a fresh socket before redirect");
  assert.ok(redirectPort && redirectPort !== archivePorts[1], "redirect hop must use a fresh socket");
  assert.equal(readFileSync(join(out, "station.build"), "utf8"), "510\n");
  assert.deepEqual(readFileSync(join(out, "station.zip")), repackStationZip(rel.zip, "win32-arm64"));
  assert.match(got.stderr, /fetch beta-archive attempt=2\/3 status=200 bytes=\d+ headers=\d+ms total=\d+ms rate=\S+ transport=fresh/);
});
