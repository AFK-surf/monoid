import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { crc32, deflateRawSync, gunzipSync, zstdCompressSync } from "node:zlib";
import { applyFile, ensureNativeDelta, ensureNativeDeltaAsync, storedZip, treeFiles } from "../scripts/delta.ts";
import { compileDeltaJava, mergeDeltas, parsePlatforms, releaseDeltas, earlierOf, layInstalled, layInstalledEntries, moveInto } from "../scripts/release-deltas.ts";

// scripts/release-deltas.ts on a release directory of every kind of feed, the releases "published" before it a
// directory too (--releases): the deltas made, each giving the package's raw form from what an installed build has
// (the reference applier; Android's, the Java one), the feeds amended, and what leaves a delta out (no feed before,
// a base not there, a delta too big, one that fails) leaving the feed whole. Run twice, nothing changes; run one pair
// at a time, the same is made.
const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts/release-deltas.ts");
const has = (cmd: string) => spawnSync(cmd, ["-version"], { encoding: "utf8" }).status === 0;
const noJava = has("javac") && has("java") ? false : "no javac or java here: Android's deltas (checked by the Java applier) are not tested";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Bytes like a program's, the same each time; `edit` changes a few of them. */
function bytes(n: number, seed: number, edit = 0): Buffer {
  const out = Buffer.alloc(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    out[i] = 32 + ((s >>> 16) % 95);
  }
  for (let k = 0; k < edit; k++) out[(k * 7919 + 13) % n] = 33 + k % 90;
  return out;
}

type Entry = { name: string; data?: Buffer; deflate?: boolean; mode?: number };
/** A zip as zip(1) and ditto write one: Unix modes in the external attributes (a symlink's target its data). */
function zip(entries: Entry[]): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), data = e.data ?? Buffer.alloc(0);
    const body = e.deflate ? deflateRawSync(data, { level: 6 }) : data, crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(0x031e, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(e.deflate ? 8 : 0, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(body.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(((e.mode ?? (e.name.endsWith("/") ? 0o40755 : 0o100644)) << 16) >>> 0, 38);
    c.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    central.push(c, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** A folder's files tarred and gzipped (the system's tar: a tar as releases have them). */
function tgz(files: Record<string, Buffer | { link: string }>, top: string, out: string) {
  const stage = mkdtempSync(join(tmpdir(), "release-deltas-tar-"));
  for (const [name, data] of Object.entries(files)) {
    const path = join(stage, top, name);
    mkdirSync(dirname(path), { recursive: true });
    if (Buffer.isBuffer(data)) writeFileSync(path, data);
    else execFileSync("ln", ["-s", data.link, path]);
  }
  mkdirSync(dirname(out), { recursive: true });
  execFileSync("tar", ["-czf", out, "-C", stage, top], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  rmSync(stage, { recursive: true, force: true });
}

/** A raw installer (pion/app/windows/setup.c --raw): its program, MBSETUP0, the files stored, its offset, MBSETUP0. */
function rawInstaller(stub: Buffer, files: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [stub, Buffer.from("MBSETUP0")];
  const u32 = Buffer.alloc(4);
  u32.writeUInt32LE(files.length);
  parts.push(u32);
  for (const f of files) {
    const nl = Buffer.alloc(2), sizes = Buffer.alloc(16), name = Buffer.from(f.name, "utf16le");
    nl.writeUInt16LE(f.name.length);
    sizes.writeBigUInt64LE(BigInt(f.data.length), 0);
    sizes.writeBigUInt64LE(BigInt(f.data.length), 8);
    parts.push(nl, name, sizes, f.data);
  }
  const at = Buffer.alloc(8);
  at.writeBigUInt64LE(BigInt(stub.length));
  parts.push(at, Buffer.from("MBSETUP0"));
  return Buffer.concat(parts);
}

// Signed as scripts/release-sign.ts signs (station/test/release-fakes.ts's way): a key of the test's own.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const signed = (words: object) => {
  const b = Buffer.from(JSON.stringify(words));
  return { release: b.toString("base64"), signature: sign(null, b, privateKey).toString("base64"), key: "test" };
};

const put = (dir: string, name: string, data: Buffer | string | object) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), Buffer.isBuffer(data) || typeof data === "string" ? data : `${JSON.stringify(data)}\n`);
};
const file = (name: string, data: Buffer) => ({ file: name, sha256: sha(data), size: data.length });

// --- the packages of build n (an edit each build) ---

const MAC = (n: number) => `desktop/stillfail-beta-0.1.${n}-arm64-mac.zip`;
const macFiles = (n: number) => ({
  "Test.app/Contents/MacOS/test": bytes(60_000, 1, n - 90),
  "Test.app/Contents/Info.plist": Buffer.from(`<plist><string>${n}</string></plist>`),
  "Test.app/Contents/Frameworks/A.framework/Versions/A/A": bytes(30_000, 2),
});
const macZip = (n: number) => zip([
  { name: "Test.app/", mode: 0o40755 },
  ...Object.entries(macFiles(n)).map(([name, data]) => ({ name, data, deflate: true })),
  { name: "Test.app/Contents/Frameworks/A.framework/Versions/Current", data: Buffer.from("A"), mode: 0o120755 },
]);

const LINUX = (n: number) => `linux/stillfail-mbui-${n}-x64-linux.tar.gz`;
const linuxFiles = (n: number) => ({
  stillfail: bytes(50_000, 3, n - 90), "libengine.so.1": bytes(40_000, 4), "core.hbc": bytes(20_000, 5, n - 90),
  VERSION: Buffer.from(`0.1.${n}\n`), "install.sh": Buffer.from("#!/bin/sh\n"), "icon.png": bytes(5_000, 6),
});
/** What install.sh puts in the app's folder: no install.sh nor icon, the link copied as its file. */
const linuxInstalled = (n: number) => {
  const { "install.sh": _i, "icon.png": _p, ...rest } = linuxFiles(n);
  return { ...rest, "libengine.so": rest["libengine.so.1"] };
};

const WIN = (n: number) => `desktop/stillfail-beta-0.1.${n}-x64-win.exe`;
const winStub = bytes(8_000, 7);
const winEntries = (n: number) => [
  { name: "setup.env", data: Buffer.from(`APP_NAME=still.fail beta\r\nAPP_ID=fail.still.desktop.beta\r\nVERSION=0.1.${n}\r\n`) },
  { name: "youdid.wtf.exe", data: bytes(50_000, 8, n - 90) },
  { name: "core.hbc", data: bytes(30_000, 9, n - 90) },
];
const winRaw = (n: number) => rawInstaller(winStub, winEntries(n));
/** The installer itself: packed (LZMS on Windows; here only bytes of its own, never read). */
const winExe = (n: number) => Buffer.concat([winStub, bytes(30_000, 100 + n)]);
const winFeed = (n: number) => {
  const exe = winExe(n), raw = winRaw(n);
  return { versionCode: n, versionName: `0.1.${n}`, ...file(WIN(n), exe), signed: signed({ kind: "stillfail-desktop-win", version: `0.1.${n}`, build: n, file: WIN(n).split("/")[1], sha256: sha(exe), size: exe.length, raw: { sha256: sha(raw), size: raw.length } }) };
};

const APK = (n: number) => `android/stillfail-beta-${n}.apk`;
const apkZip = (n: number) => zip([
  { name: "AndroidManifest.xml", data: bytes(4_000, 10, n - 90), deflate: true },
  { name: "classes.dex", data: bytes(60_000, 11, n - 90), deflate: true },
  { name: "resources.arsc", data: bytes(20_000, 12) },
  { name: "lib/arm64-v8a/libapp.so", data: bytes(50_000, 13, n - 90), deflate: true },
]);

const stationFiles = (n: number) => ({
  BUILD: Buffer.from(`${n}\n`), "station/main.js": bytes(70_000, 14, n - 90), "bin/install.sh": Buffer.from("#!/bin/sh\n"),
});
const STATION = { linux: "beta/stillfail-station-linux-x64.tar.gz", win: "beta/stillfail-station-win32-x64.zip" };

// All releases here use the same sources. Their workers still run in their own processes.
const tools = mkdtempSync(join(tmpdir(), "release-deltas-tools-"));
process.on("exit", () => rmSync(tools, { recursive: true, force: true }));
const fast = await ensureNativeDeltaAsync(process.env.STILLFAIL_TEST_TMP || tools);
if (fast) process.env.STILLFAIL_DELTA_FAST_BIN = fast;
let classes: string | undefined;
const javaClasses = () => classes ??= compileDeltaJava(tools);
type JavaTool = { proc: ReturnType<typeof spawn>; pending: ((err: string | null) => void) | null; buf: string; err: string };
let javaTool: JavaTool | undefined;
let javaQueue: Promise<void> = Promise.resolve();
function closeJava() {
  const t = javaTool;
  javaTool = undefined;
  if (!t) return Promise.resolve();
  return new Promise<void>((resolve) => {
    if (t.proc.exitCode !== null || t.proc.signalCode !== null) return resolve();
    t.proc.once("close", () => resolve());
    try { t.proc.stdin!.end(); } catch { resolve(); }
  });
}
process.on("exit", () => { try { javaTool?.proc.kill("SIGKILL"); } catch {} });
function ensureJava(): JavaTool {
  if (javaTool) return javaTool;
  const proc = spawn("java", ["-Xmx256m", "-cp", javaClasses(), "dev.mbui.DeltaBatch"], { stdio: ["pipe", "pipe", "pipe"] });
  const t: JavaTool = { proc, pending: null, buf: "", err: "" };
  proc.stderr!.on("data", (d: Buffer) => { t.err = (t.err + d.toString("utf8")).slice(-2000); });
  proc.stdout!.on("data", (d: Buffer) => {
    t.buf += d.toString("utf8");
    const nl = t.buf.indexOf("\n");
    if (nl >= 0) {
      const line = t.buf.slice(0, nl).replace(/\r$/, "");
      t.buf = t.buf.slice(nl + 1);
      const cb = t.pending;
      t.pending = null;
      if (cb) cb(line === "OK" ? null : line.startsWith("ERR ") ? line.slice(4) : line || "unexpected Java batch response");
    }
  });
  proc.on("close", (code, sig) => {
    if (javaTool === t) javaTool = undefined;
    const cb = t.pending;
    t.pending = null;
    if (cb) cb(t.err.trim().split("\n").at(-1) || `java batch exited (${code ?? sig})`);
  });
  proc.on("error", (e) => {
    if (javaTool === t) javaTool = undefined;
    const cb = t.pending;
    t.pending = null;
    if (cb) cb(e.message);
  });
  return (javaTool = t);
}
function java(args: string[]): Promise<void> {
  const req = args[0] === "repack" && args.length === 3
    ? `${args[1]}\t${args[2]}\n`
    : args[0] === "apply" && args.length === 4
      ? `${args[1]}\t${args[2]}\t${args[3]}\n`
      : null;
  assert.ok(req !== null && args.slice(1).every((a) => !/[\t\r\n]/.test(a)), `unsupported java args: ${args.join(" ")}`);
  const next = javaQueue.then(() => new Promise<void>((resolve, reject) => {
    const t = ensureJava();
    t.pending = (err) => err === null ? resolve() : reject(new assert.AssertionError({ message: err }));
    t.proc.stdin!.write(req);
  }));
  javaQueue = next.catch(() => {});
  return next;
}

/** The station's archives of build n (tar.gz and zip, stillfail/ in each) and its feed, signed. */
function station(dir: string, n: number, names: { linux: string; win: string } = STATION) {
  tgz(stationFiles(n), "stillfail", join(dir, names.linux));
  put(dir, names.win, zip(Object.entries(stationFiles(n)).map(([name, data]) => ({ name: `stillfail/${name}`, data, deflate: true }))));
  const tar = readFileSync(join(dir, names.linux)), z = readFileSync(join(dir, names.win));
  const build = (b: Buffer, raw: Buffer) => ({ sha256: sha(b), size: b.length, nodeSha256: "b".repeat(64), rawSha256: sha(raw), rawSize: raw.length });
  const words = { kind: "stillfail-station-release", version: `0.1.${n}`, build: n, commit: "0".repeat(40), node: "24.21.0",
    builds: { "linux-x64": build(tar, gunzipSync(tar)), "win32-x64": build(z, storedZip(z)) } };
  return { version: `0.1.${n}`, build: n, commit: "0".repeat(40), ...signed(words), words };
}

/** Every feed, build 101 in `rel`, build 100 (and 99, which 100's deltas are from) published in `pub`. */
function template() {
  const tmp = mkdtempSync(join(tools, "world-"));
  const pub = join(tmp, "pub"), rel = join(tmp, "rel");
  // Mac: 100 published, its feed offering a delta from 99 (so 99 is a base too)
  for (const n of [99, 100]) put(pub, MAC(n), macZip(n));
  put(pub, "mac/beta/latest.json", { versionCode: 100, versionName: "0.1.100", ...file(MAC(100), macZip(100)), deltas: [{ from: 99, file: `${MAC(100)}.from-99.delta`, sha256: "c".repeat(64), size: 10 }] });
  put(rel, MAC(101), macZip(101));
  put(rel, "mac/beta/latest.json", { versionCode: 101, versionName: "0.1.101", ...file(MAC(101), macZip(101)) });
  // Linux (preview's feed), its library a link
  tgz({ ...linuxFiles(100), "libengine.so": { link: "libengine.so.1" } }, "still.fail-mbui", join(pub, LINUX(100)));
  put(pub, "linux/mbui/latest.json", { versionCode: 100, versionName: "0.1.100", ...file(LINUX(100), readFileSync(join(pub, LINUX(100)))) });
  tgz({ ...linuxFiles(101), "libengine.so": { link: "libengine.so.1" } }, "still.fail-mbui", join(rel, LINUX(101)));
  put(rel, "linux/mbui/latest.json", { versionCode: 101, versionName: "0.1.101", ...file(LINUX(101), readFileSync(join(rel, LINUX(101)))) });
  // Windows: the installer and its raw form beside it
  put(pub, `${WIN(100)}.raw.zst`, zstdCompressSync(winRaw(100)));
  put(pub, WIN(100), winExe(100));
  put(pub, "win/beta/latest.json", winFeed(100));
  put(rel, WIN(101), winExe(101));
  put(rel, `${WIN(101)}.raw.zst`, zstdCompressSync(winRaw(101)));
  put(rel, "win/beta/latest.json", winFeed(101));
  // the station: 100's Linux archive still under the name it was put (before this release's is put over it), its
  // Windows one only under its own
  const before = station(pub, 100);
  const own = `station/archive/beta/100-${before.words.builds["win32-x64"].sha256}-win32-x64.zip`;
  put(pub, own, readFileSync(join(pub, STATION.win)));
  rmSync(join(pub, STATION.win));
  const { words: _w, ...prevFeed } = before;
  put(pub, "station-beta.json", prevFeed);
  const now = station(rel, 101);
  const { words, ...feed } = now;
  put(rel, "station-beta.json", feed);
  return { tmp, stationWords: words, prevStationWords: before.words };
}

// Only the signed inputs are shared. Each case edits its own files and
// metadata. The template lives under tools and is removed with it on exit.
let baseTemplate: ReturnType<typeof template> | undefined;
function world(t: { after(f: () => void): void }) {
  const source = baseTemplate ??= template();
  const tmp = mkdtempSync(join(tmpdir(), "release-deltas-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  cpSync(source.tmp, tmp, { recursive: true, verbatimSymlinks: true });
  const { stationWords, prevStationWords } = structuredClone(source);
  return { tmp, pub: join(tmp, "pub"), rel: join(tmp, "rel"), stationWords, prevStationWords };
}
// Android, repacked by the app's own code (platform/apk), as releases are.
async function addAndroid(w: { tmp: string; pub: string; rel: string }) {
  for (const [dir, n] of [[w.pub, 100], [w.rel, 101]] as const) {
    put(w.tmp, `${n}.apk`, apkZip(n));
    await java(["repack", join(w.tmp, `${n}.apk`), join(w.tmp, `${n}.re.apk`)]);
    put(dir, APK(n), readFileSync(join(w.tmp, `${n}.re.apk`)));
    put(dir, "android/beta/latest.json", { versionCode: n, versionName: `0.1.${n}`, ...file(APK(n), readFileSync(join(dir, APK(n)))) });
  }
}

async function runResult(rel: string, pub: string, android = false, extra: Partial<Parameters<typeof releaseDeltas>[1]> = {}) {
  const jobs = Math.max(1, Math.min(4, availableParallelism(), Math.floor(totalmem() / (2 * 1024 ** 3))));
  const into = extra.into ?? rel;
  mkdirSync(into, { recursive: true });
  const r = await releaseDeltas(rel, {
    releases: pub, bases: 10, jobs, deadline: null, into, inProcess: true,
    ...(android ? { javaClasses: javaClasses() } : {}),
    ...extra,
  });
  return { out: r.lines.join("\n"), err: r.warnings.join("\n"), ...r };
}
async function run(rel: string, pub: string, android = false, extra: Partial<Parameters<typeof releaseDeltas>[1]> = {}) {
  return { out: (await runResult(rel, pub, android, extra)).out };
}
// Drain the workers before test cleanup can remove their directories.
async function parallel(tasks: (() => Promise<unknown>)[]) {
  const pending = tasks.values();
  const workers = Array.from({ length: Math.min(2, tasks.length) }, async () => {
    for (const task of pending) await task();
  });
  for (const result of await Promise.allSettled(workers)) {
    if (result.status === "rejected") throw result.reason;
  }
}

const capture = (command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
    const p = spawn(command, args, options);
    let out = "", err = "";
    p.stdout.setEncoding("utf8").on("data", (b) => { out += b; });
    p.stderr.setEncoding("utf8").on("data", (b) => { err += b; });
    p.on("error", reject);
    p.on("close", (status) => resolve({ status, out, err }));
  });

const node = (...args: string[]) => capture(process.execPath, [script, ...args], {
  env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "" },
});
const cliAsync = async (rel: string, pub: string, ...more: string[]) => {
  const r = await node(rel, "--releases", pub, ...more);
  assert.equal(r.status, 0, r.err);
  return r;
};
const json = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
/** Every file of a directory, by name, with its bytes. */
const snapshot = (dir: string) => {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else out[p] = sha(readFileSync(join(dir, p)));
    }
  };
  walk("");
  return out;
};
/** A tree of files in a new folder: what an installed build has. */
const tree = (tmp: string, files: Record<string, Buffer>) => {
  const dir = mkdtempSync(join(tmp, "installed-"));
  for (const [name, data] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), data); }
  return dir;
};
const applied = (tmp: string, files: Record<string, Buffer>, delta: string) => {
  const out = join(tmp, `made-${Math.random().toString(36).slice(2)}`);
  applyFile({ dir: tree(tmp, files) }, delta, out);
  return readFileSync(out);
};
const strip = (files: Record<string, Buffer>, prefix: string) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k.slice(prefix.length), v]));

// --- the releases over HTTP (--releases URL), as CI has them ---

type Served = { method: string; path: string; status: number };
/** `pub` served on 127.0.0.1 under /r/, /moved/ redirecting there by two hops; each body written a few KB at a time,
 * the next once the last is taken (chunked, no length). `cut`: a file whose body is cut off halfway, the connection
 * destroyed. `noHead`: HEAD refused (405). */
async function serve(t: { after(f: () => void | Promise<void>): void }, pub: string, o: { cut?: string; noHead?: boolean } = {}) {
  const served: Served[] = [];
  const answer = (req: IncomingMessage, res: ServerResponse, status: number, headers: Record<string, string> = {}) => {
    served.push({ method: req.method!, path: req.url!, status });
    res.writeHead(status, headers).end();
  };
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url!.split("?")[0]!);
    if (path.startsWith("/moved/")) return answer(req, res, 301, { location: `/again/${path.slice("/moved/".length)}` });
    if (path.startsWith("/again/")) return answer(req, res, 307, { location: `http://127.0.0.1:${(server.address() as AddressInfo).port}/r/${path.slice("/again/".length)}` });
    if (!path.startsWith("/r/")) return answer(req, res, 400);
    const name = path.slice(3), at = join(pub, name);
    if (req.method === "HEAD" && o.noHead) return answer(req, res, 405);
    if (name.includes("..") || !existsSync(at) || statSync(at).isDirectory()) return answer(req, res, 404);
    const range = /^bytes=0-0$/.test(req.headers.range ?? "");
    served.push({ method: req.method!, path: req.url!, status: range ? 206 : 200 });
    const data = readFileSync(at), body = range ? data.subarray(0, 1) : data;
    res.writeHead(range ? 206 : 200, { "content-type": "application/octet-stream" });
    if (req.method === "HEAD") return res.end();
    const end = name === o.cut ? body.length >> 1 : body.length;
    let i = 0;
    const more = () => {
      while (i < end) {
        const chunk = body.subarray(i, Math.min(end, i + 4096));
        i += chunk.length;
        if (!res.write(chunk)) return void res.once("drain", more);
      }
      if (name === o.cut) setImmediate(() => res.destroy());
      else res.end();
    };
    more();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/moved`, served };
}

/** run, without blocking this process: its server answers the script. */
describe("release-deltas", { concurrency: 2 }, () => {
  after(() => closeJava());
  for (const arch of ["x64", "arm64"]) test(`Windows preview (${arch}) checks the handoff before moving the feed`, async t => {
    const tmp = mkdtempSync(join(tmpdir(), "preview-win-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const part = arch === "x64" ? "win" : "win-arm64";
    const feed = part + "/mbui/latest.json";
    const exe = (n: number) => `win/stillfail-mbui-${n}-${arch}-win.exe`;
    const setup = `pion/app/out/setup${arch === "x64" ? "" : "-arm64"}`;
    const beta = "pion/app/scripts/beta.sh";
    for (const path of [beta, "pion/app/scripts/check-zero-hermes.sh", "pion/app/scripts/preview-win.mjs",
      "scripts/release-put.sh", "scripts/release-deltas.ts", "scripts/release-sign.ts", "scripts/release-included.ts",
      "scripts/changelog.ts", "scripts/delta.ts", "shared/delta.ts", "shared/release-keys.ts", "shared/release-signed.ts"]) {
      put(tmp, path, readFileSync(join(root, path)));
    }
    execFileSync("git", ["init", "-q"], { cwd: tmp });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
      "commit", "-qm", "fixture", "--allow-empty"], { cwd: tmp });
    const program = (path: string, body: string) => {
      put(tmp, path, "#!/bin/sh\nset -e\n" + body);
      chmodSync(join(tmp, path), 0o755);
    };
    // Only the installer entry point and PE tools are stand-ins. Run the real
    // signing, compression, checksum, delta, write-once and feed scripts.
    const installer = setup + "/stillfail-setup-0.1.101.exe";
    program(installer, 'cp "$RAW" "$2"\n#' + "X".repeat(32_000));
    put(tmp, installer + ".raw", rawInstaller(winStub, winEntries(101).slice(0, 2)));
    put(tmp, setup + "/files/app.exe", "app");
    put(tmp, setup + "/files/app.dll", "dll");
    program("bin/objdump", "echo kernel32.dll");
    program("bin/sleep", "exit 0");
    program("bin/pnpm", "exit 1");
    program("bin/curl", `
  out= upload= status= method=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -w) shift; status=$1 ;;
      -X) shift; method=$1 ;;
      */objects/*) key=\${1#*/objects/} ;;
      *) ;;
    esac
    shift
  done
  [ -n "\${key:-}" ] || exit 22
  obj=$BUCKET/$key
  if [ "$method" = DELETE ]; then
    echo "$key" >> "$BUCKET/deletes"
    rm -f "$obj"
  elif [ -n "$upload" ]; then
    mkdir -p "\${obj%/*}"
    cp "$upload" "$obj"
    echo "$key" >> "$BUCKET/puts"
    if command -v md5sum >/dev/null; then tag=$(md5sum "$obj"); tag=\${tag%% *}; else tag=$(md5 -q "$obj"); fi
    printf '{"etag":"%s"}' "$tag"
  elif [ -f "$obj" ]; then
    cp "$obj" "$out"
    [ -z "$status" ] || printf 200
  elif [ -n "$status" ]; then printf 404
  else exit 22
  fi`);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const bucket = (run: string) => join(tmp, run, "releases");
    const invokeAsync = async (tmp: string, run: string, cmd: string, cache = run, error?: RegExp, seconds = "60") => {
      const bin = join(tmp, "bin");
      const r = await capture("bash", [beta, cmd, part], { cwd: tmp, env: {
        PATH: bin + ":" + process.env.PATH, RAW: join(tmp, installer + ".raw"), OBJDUMP: join(bin, "objdump"),
        STILLFAIL_WIN_ARCH: arch, STILLFAIL_BUILD: "101", STILLFAIL_CACHE: join(tmp, cache, "cache"),
        STILLFAIL_ORIGIN: join(tmp, run), BUCKET: join(tmp, run, "releases"), CLOUDFLARE_API_TOKEN: "test", CLOUDFLARE_ACCOUNT_ID: "test",
        STILLFAIL_RELEASE_KEYS: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
        ...(cmd === "win" ? { RELEASE_SIGNING_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString() } : {}),
        STILLFAIL_DELTA_FAST_BIN: fast ?? "", STILLFAIL_DELTAS_SECONDS: seconds,
      } });
      if (error) {
        assert.notEqual(r.status, 0);
        assert.match(r.err, error);
        t.diagnostic(arch + " rejected " + error.source);
      } else assert.equal(r.status, 0, r.err + r.out);
      return r.out;
    };
    const before = { versionCode: 100, file: exe(100) };
    for (const run of ["old", "split"]) {
      put(bucket(run), feed, before);
      put(bucket(run), exe(100) + ".raw.zst", zstdCompressSync(rawInstaller(winStub, winEntries(100).slice(0, 2))));
    }
    await Promise.all([invokeAsync(tmp, "old", "win"), invokeAsync(tmp, "split", "win")]);
    put(tmp, "split/cache/hand/stale", "old run");
    const [, out] = await Promise.all([invokeAsync(tmp, "old", "publish"), invokeAsync(tmp, "split", "put-files")]);
    assert.equal(out.match(/by R2's own answer/g)?.length, 2);
    const r2 = bucket("split"), hand = join(tmp, "split/cache/hand");
    assert.deepEqual(readdirSync(hand).sort(), ["latest.json", "receipt"]);
    assert.ok(readdirSync(hand).reduce((n, f) => n + statSync(join(hand, f)).size, 0) < 10_000);
    const path = join(r2, exe(101)), raw = path + ".raw.zst";
    const original = readFileSync(path), compressed = readFileSync(raw);
    const originalFeed = readFileSync(join(hand, "latest.json"));
    const cases = mkdtempSync(join(tmpdir(), "preview-cases-"));
    t.after(() => rmSync(cases, { recursive: true, force: true }));
    await parallel(["publish", "disabled", "failed", "missing", "wrong", "missingRaw", "wrongRaw", "tampered", "signature", "receipt"].map(mode => async () => {
      const dir = join(cases, mode);
      mkdirSync(dir);
      const entries = mode === "publish" ? ["bin", "pion", "scripts", "shared", "split", "old"] : ["bin", "pion", "scripts", "shared", "split"];
      for (const name of entries) cpSync(join(tmp, name), join(dir, name), { recursive: true });
      await check(dir, mode);
    }));

    async function check(tmp: string, mode: string) {
      const r2 = join(tmp, "split/releases"), hand = join(tmp, "split/cache/hand");
      const path = join(r2, exe(101)), raw = path + ".raw.zst";
      const publish = async (error?: RegExp, seconds = "60") => {
        cpSync(hand, join(tmp, "ubuntu/cache/hand"), { recursive: true });
        await invokeAsync(tmp, "split", "publish-windows", "ubuntu", error, seconds);
        const cache = join(tmp, "ubuntu/cache");
        assert.ok(!readdirSync(cache, { recursive: true, encoding: "utf8" }).some(name => name.endsWith(".staged")));
        assert.ok(!existsSync(join(r2, "deletes")), "permanent R2 objects must never be deleted");
        if (error) {
          assert.deepEqual(json(r2, feed), before);
          assert.ok(!readFileSync(join(r2, "puts"), "utf8").includes(feed));
        }
      };
      switch (mode) {
        case "missing":
          rmSync(path);
          return publish(/could not get/);
        case "wrong":
          writeFileSync(path, Buffer.alloc(original.length));
          return publish(/wrong installer/, "0");
        case "missingRaw":
          rmSync(raw);
          return publish(/could not get/);
        case "wrongRaw":
          writeFileSync(raw, zstdCompressSync(winRaw(100)));
          return publish(/wrong raw installer/, "0");
        case "tampered": {
          writeFileSync(raw, zstdCompressSync(winRaw(100)));
          const rel = join(tmp, "tampered");
          put(rel, feed, readFileSync(join(hand, "latest.json")));
          const result = await releaseDeltas(rel, { into: rel, releases: r2, bases: 1, jobs: 1, deadline: null });
          assert.match(result.warnings.join(" "), /not the raw installer its signed words say/);
          assert.equal(json(rel, feed).deltas, undefined);
          return;
        }
        case "signature": {
          const forged = json(hand, "latest.json");
          forged.signed.signature = Buffer.alloc(64).toString("base64");
          put(hand, "latest.json", forged);
          return publish(/signature does not verify/);
        }
        case "receipt":
          put(hand, "receipt", "wrong");
          return publish(/receipt mismatch/);
      }
      const checkInstallers = () => {
        assert.deepEqual(readFileSync(path), original);
        assert.deepEqual(readFileSync(raw), compressed);
      };
      if (mode === "disabled" || mode === "failed") {
        if (mode === "failed") put(tmp, "scripts/release-deltas.ts", "process.exit(1);");
        await publish(undefined, mode === "disabled" ? "0" : "60");
        assert.deepEqual(readFileSync(join(r2, feed)), originalFeed);
        checkInstallers();
        t.diagnostic(arch + " published verified installer without deltas (" + mode + "), no DELETE");
        return;
      }
      await publish();
      checkInstallers();
      const current = json(r2, feed);
      assert.equal(current.deltas.length, 1);
      for (const name of [feed, exe(101), exe(101) + ".raw.zst", current.deltas[0].file]) {
        assert.deepEqual(readFileSync(join(r2, name)), readFileSync(join(bucket("old"), name)), name);
      }
      assert.equal(readFileSync(join(r2, "puts"), "utf8").trim().split("\n").at(-1), feed);
      const releases = {
        async head() { return null; },
        async get(key: string) {
          const data = readFileSync(join(r2, key));
          return { body: new Response(data).body!, size: data.length, httpEtag: "fixture" };
        },
      };
      // Exercise the real download route without requiring Workers globals in the Node project.
      const releasesUrl = new URL("../cloud/src/releases.ts", import.meta.url).href;
      const { latestDownload } = await import(releasesUrl) as {
        latestDownload(bucket: typeof releases, app: string): Promise<unknown>;
      };
      const download = await latestDownload(releases, part + "-mbui");
      assert.deepEqual(download, { kind: "ok", file: exe(101) });
    }
  });

  test("every feed's deltas: made from what an installed build has, giving the raw package, the feeds amended", { skip: noJava }, async (t) => {
    const w = world(t);
    await addAndroid(w);
    // (--zst CLI is covered end-to-end by beta.sh win inside Windows preview)
    const { out } = await run(w.rel, w.pub, true);

    // Mac: from 100 and from 99 (100's feed's own), newest first; `raw` the zip stored
    const mac = json(w.rel, "mac/beta/latest.json");
    assert.deepEqual(mac.deltas.map((d: { from: number }) => d.from), [100, 99]);
    const stored = storedZip(macZip(101));
    assert.deepEqual(mac.raw, { sha256: sha(stored), size: stored.length });
    for (const d of mac.deltas) {
      assert.equal(d.file, `${MAC(101)}.from-${d.from}.delta`);
      const delta = readFileSync(join(w.rel, d.file));
      assert.deepEqual([d.sha256, d.size], [sha(delta), delta.length]);
      assert.ok(d.size < 0.8 * mac.size);
      // (the .app's regular files from the .app, not the symlink)
      assert.ok(applied(w.tmp, strip(macFiles(d.from), "Test.app/"), join(w.rel, d.file)).equals(stored), `mac from ${d.from}`);
    }
    assert.match(out, /mac\/beta 101: from 100 [0-9.]+ MB, from 99 [0-9.]+ MB; package [0-9.]+ MB/);

    // Linux: what install.sh copies, the link as its file, gives the tar
    const linux = json(w.rel, "linux/mbui/latest.json");
    assert.equal(linux.deltas.length, 1);
    const tar = gunzipSync(readFileSync(join(w.rel, LINUX(101))));
    assert.deepEqual(linux.raw, { sha256: sha(tar), size: tar.length });
    assert.ok(applied(w.tmp, linuxInstalled(100), join(w.rel, linux.deltas[0].file)).equals(tar));

    // Windows: the installer's files and its uninstaller (its program alone) give the raw installer its words say
    const win = json(w.rel, "win/beta/latest.json");
    assert.deepEqual(win.deltas.map((d: { file: string }) => d.file), [`${WIN(101)}.from-100.delta`]);
    assert.deepEqual(win.raw, { sha256: sha(winRaw(101)), size: winRaw(101).length });
    assert.deepEqual(win.signed, winFeed(101).signed, "the signed words as they were");
    const installedWin = { ...Object.fromEntries(winEntries(100).map((f) => [f.name, f.data])), "Uninstall still.fail beta.exe": winStub };
    assert.ok(applied(w.tmp, installedWin, join(w.rel, win.deltas[0].file)).equals(winRaw(101)));

    // Android: the Java applier makes the APK itself of the old one; no `raw`
    const apk = json(w.rel, "android/beta/latest.json");
    assert.equal(apk.raw, undefined);
    assert.equal(apk.deltas.length, 1);
    await java(["apply", join(w.pub, APK(100)), join(w.rel, apk.deltas[0].file), join(w.tmp, "made.apk")]);
    assert.ok(readFileSync(join(w.tmp, "made.apk")).equals(readFileSync(join(w.rel, APK(101)))));

    // The station: each platform's delta from 100 (found under the name it was put, and under its own), saying its
    // base; the signed words as they were; this release's archives kept under their own names
    const st = json(w.rel, "station-beta.json");
    assert.deepEqual(JSON.parse(Buffer.from(st.release, "base64").toString("utf8")), w.stationWords, "the signed words untouched");
    for (const [platform, raw, own] of [
      ["linux-x64", gunzipSync(readFileSync(join(w.rel, STATION.linux))), STATION.linux],
      ["win32-x64", storedZip(readFileSync(join(w.rel, STATION.win))), STATION.win],
    ] as const) {
      const b = w.stationWords.builds[platform];
      const [d, ...more] = st.deltas[platform];
      assert.equal(more.length, 0);
      assert.equal(d.from, 100);
      assert.equal(d.base, w.prevStationWords.builds[platform].sha256);
      assert.match(d.file, new RegExp(`^station/archive/beta/101-${b.sha256}-${platform}\\.from-100-${d.base.slice(0, 16)}\\.delta$`));
      assert.ok(applied(w.tmp, stationFiles(100), join(w.rel, d.file)).equals(raw), platform);
      const copy = `station/archive/beta/101-${b.sha256}-${platform}${own.endsWith(".zip") ? ".zip" : ".tar.gz"}`;
      assert.ok(readFileSync(join(w.rel, copy)).equals(readFileSync(join(w.rel, own))), `${copy}: this release's archive under its own name`);
    }
    assert.match(out, /station-beta linux-x64 101: from 100 [0-9.]+ MB; package/);
  });

  test("the station's feed carries the signed words of the releases before it, to go back to", async (t) => {
    const w = world(t);
    const prev = json(w.pub, "station-beta.json");
    await run(w.rel, w.pub);
    const st = json(w.rel, "station-beta.json");
    assert.ok(verify(null, Buffer.from(prev.release, "base64"), publicKey, Buffer.from(prev.signature, "base64")), "valid signed station input");
    assert.deepEqual(st.earlier, [{ version: prev.version, release: prev.release, signature: prev.signature, key: prev.key }]);
    // (the archives they name are where a station downloads them: 100's under its own name)
    assert.ok(existsSync(join(w.pub, `station/archive/beta/100-${w.prevStationWords.builds["win32-x64"].sha256}-win32-x64.zip`)));
  });

  test("earlier: the feed before and its own earlier, older builds only, each once, newest first, so many", () => {
    const feed = (n: number, earlier?: object[]) => ({ version: `0.1.${n}`, ...signed({ kind: "stillfail-station-release", version: `0.1.${n}`, build: n, builds: {} }), ...(earlier ? { earlier } : {}) });
    const bare = ({ earlier: _e, ...f }: any) => f;
    const f7 = feed(7), f8 = feed(8), f9 = feed(9, [bare(f8), bare(f7), bare(f8), { release: 1 }]);
    assert.deepEqual(earlierOf(10, f9, 10).map((e) => e.version), ["0.1.9", "0.1.8", "0.1.7"]);
    assert.deepEqual(earlierOf(10, f9, 2).map((e) => e.version), ["0.1.9", "0.1.8"]);
    // (published again as this build, or a feed newer than it: none of those)
    assert.deepEqual(earlierOf(9, f9, 10).map((e) => e.version), ["0.1.8", "0.1.7"]);
    assert.deepEqual(earlierOf(8, null, 10), []);
    assert.deepEqual(Object.keys(earlierOf(10, f9, 10)[0]!), ["version", "release", "signature", "key"]);
  });

  test("moveInto: renamed where it can be, copied then renamed into place across disks (EXDEV), the source gone", (t) => {
    const d = mkdtempSync(join(tmpdir(), "move-into-"));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    const left = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".new"));
    // (the same disk: a rename, its directory made)
    writeFileSync(join(d, "a"), "one");
    moveInto(join(d, "a"), join(d, "into/x/a.delta"));
    assert.equal(readFileSync(join(d, "into/x/a.delta"), "utf8"), "one");
    assert.equal(existsSync(join(d, "a")), false);
    // (another disk: the rename refused with EXDEV, as Windows' C: to D:; an old file there replaced whole)
    writeFileSync(join(d, "b"), "two");
    writeFileSync(join(d, "into/x/b.delta"), "old");
    const exdev = () => { throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" }); };
    moveInto(join(d, "b"), join(d, "into/x/b.delta"), exdev);
    assert.equal(readFileSync(join(d, "into/x/b.delta"), "utf8"), "two");
    assert.equal(existsSync(join(d, "b")), false);
    assert.deepEqual(left(join(d, "into/x")), []);
    // (any other failure is the caller's, the source left as it was)
    writeFileSync(join(d, "c"), "three");
    const other = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
    assert.throws(() => moveInto(join(d, "c"), join(d, "into/x/c.delta"), other), /EACCES/);
    assert.equal(readFileSync(join(d, "c"), "utf8"), "three");
    assert.equal(existsSync(join(d, "into/x/c.delta")), false);
  });

  test("run again, nothing changes; one pair at a time, the same is made", async (t) => {
    const w = world(t);
    const again = join(w.tmp, "again");
    cpSync(w.rel, again, { recursive: true });
    await run(w.rel, w.pub);
    const first = snapshot(w.rel);
    assert.ok(Object.keys(first).some((f) => f.endsWith(".delta")));
    await run(w.rel, w.pub);
    assert.deepEqual(snapshot(w.rel), first, "a second run changes nothing");
    await run(again, w.pub, false, { jobs: 1 });
    assert.deepEqual(snapshot(again), first, "the same at --jobs 1");
  });

  test("by default the 10 newest bases: the published build and 9 of the builds its deltas are from", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "release-deltas-test-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pub = join(tmp, "pub"), rel = join(tmp, "rel");
    for (let n = 89; n <= 100; n++) put(pub, MAC(n), macZip(n));
    const froms = Array.from({ length: 11 }, (_, i) => 99 - i);
    put(pub, "mac/beta/latest.json", { versionCode: 100, versionName: "0.1.100", ...file(MAC(100), macZip(100)), deltas: froms.map((from) => ({ from, file: `${MAC(100)}.from-${from}.delta`, sha256: "c".repeat(64), size: 10 })) });
    put(rel, MAC(101), macZip(101));
    put(rel, "mac/beta/latest.json", { versionCode: 101, versionName: "0.1.101", ...file(MAC(101), macZip(101)) });
    await run(rel, pub);
    const mac = json(rel, "mac/beta/latest.json");
    assert.deepEqual(mac.deltas.map((d: { from: number }) => d.from), [100, 99, 98, 97, 96, 95, 94, 93, 92, 91]);
    const stored = storedZip(macZip(101));
    for (const d of mac.deltas) assert.ok(applied(tmp, strip(macFiles(d.from), "Test.app/"), join(rel, d.file)).equals(stored), `mac from ${d.from}`);
  });

  test("--into: the deltas and the amended feeds there, the release directory as it was", async (t) => {
    const w = world(t);
    const into = join(w.tmp, "into");
    const before = snapshot(w.rel);
    await cliAsync(w.rel, w.pub, "--into", into, "--jobs", "2");
    assert.deepEqual(snapshot(w.rel), before);
    const made = Object.keys(snapshot(into));
    assert.ok(made.includes("mac/beta/latest.json") && made.includes("station-beta.json"));
    assert.ok(made.includes(`${MAC(101)}.from-100.delta`));
    assert.ok(!made.includes(MAC(101)), "not the packages");
  });

  test("no feed published before: no deltas, the feeds as they were, and said so", async (t) => {
    const w = world(t);
    rmSync(w.pub, { recursive: true });
    mkdirSync(w.pub);
    const before = snapshot(w.rel);
    const { out } = await run(w.rel, w.pub);
    // (only this station release's archives, under their own names, for the releases after it)
    const after = snapshot(w.rel);
    for (const name of Object.keys(after)) if (!(name in before)) assert.match(name, /^station\/archive\/beta\/101-/);
    for (const [name, h] of Object.entries(before)) assert.equal(after[name], h, name);
    assert.match(out, /mac\/beta 101: no deltas \(no feed published at /);
  });

  test("a base not there, a delta too big, a delta that fails: each left out, the feed whole without it", async (t) => {
    const w = world(t);
    // Mac: 99 pruned (100's feed still says a delta from it)
    rmSync(join(w.pub, MAC(99)));
    // Linux: 101 is nothing like 100
    tgz({ stillfail: bytes(200_000, 77), VERSION: Buffer.from("0.1.101\n") }, "still.fail-mbui", join(w.rel, LINUX(101)));
    put(w.rel, "linux/mbui/latest.json", { versionCode: 101, versionName: "0.1.101", ...file(LINUX(101), readFileSync(join(w.rel, LINUX(101)))) });
    // Windows: 100's raw form is not one (its words say no raw either: nothing to check it by)
    put(w.pub, `${WIN(100)}.raw.zst`, zstdCompressSync(Buffer.from("not an installer")));
    const prev = winFeed(100);
    put(w.pub, "win/beta/latest.json", { ...prev, signed: signed({ kind: "stillfail-desktop-win", version: "0.1.100", build: 100, file: WIN(100).split("/")[1], sha256: prev.sha256, size: prev.size }) });
    const { out, err } = await runResult(w.rel, w.pub);
    const mac = json(w.rel, "mac/beta/latest.json");
    assert.deepEqual(mac.deltas.map((d: { from: number }) => d.from), [100]);
    assert.match(out, /mac\/beta 101: from 100 [0-9.]+ MB, from 99 not there;/);
    const linux = json(w.rel, "linux/mbui/latest.json");
    assert.equal(linux.deltas, undefined);
    assert.equal(linux.raw, undefined);
    assert.match(out, /linux\/mbui 101: from 100 not kept \([0-9.]+ MB, 80% of the package or more\)/);
    const win = json(w.rel, "win/beta/latest.json");
    assert.deepEqual(win, winFeed(101), "the feed as it was: valid without its deltas");
    assert.match(out, /win\/beta 101: from 100 failed;/);
    assert.match(err, /win\/beta from 100: no delta: /);
    for (const f of Object.keys(snapshot(w.rel))) assert.doesNotMatch(f, /x64-(linux\.tar\.gz|win\.exe)\.from-/, "nothing left of what was not kept");
  });

  test("a station's base pruned, a package not the one its feed names: those left out, the rest made", async (t) => {
    const w = world(t);
    rmSync(join(w.pub, "station/archive"), { recursive: true });
    const { out } = await run(w.rel, w.pub);
    const st = json(w.rel, "station-beta.json");
    assert.equal(st.deltas["win32-x64"], undefined, "100's Windows archive is nowhere");
    assert.equal(st.deltas["linux-x64"].length, 1);
    assert.match(out, /station-beta win32-x64 101: from 100 not there/);
    // a package not the one its feed names: that feed left as it was, the others made
    const w2 = world(t);
    assert.ok(existsSync(join(w2.pub, "station/archive")), "the first case pruned only its own archive");
    assert.notEqual(w2.stationWords.builds, w.stationWords.builds);
    assert.notEqual(w2.prevStationWords.builds, w.prevStationWords.builds);
    put(w2.rel, MAC(101), macZip(102));
    const r = await runResult(w2.rel, w2.pub);
    assert.equal(json(w2.rel, "mac/beta/latest.json").deltas, undefined);
    assert.match(r.err, /mac\/beta\/latest\.json: no deltas: .*not the one its feed names/);
    assert.ok(json(w2.rel, "linux/mbui/latest.json").deltas);
    assert.ok(existsSync(join(w2.rel, "station-beta.json")) && statSync(join(w2.rel, "station-beta.json")).size > 0);
  });

  test("--releases a URL: redirects followed, what is not there passed over, the same made as from a directory", async (t) => {
    const w = world(t);
    const local = join(w.tmp, "local");
    cpSync(w.rel, local, { recursive: true });
    await run(local, w.pub);
    const s = await serve(t, w.pub);
    const r = await node(w.rel, "--releases", s.url, "--jobs", "1");
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(snapshot(w.rel), snapshot(local), "the same deltas and feeds as from the directory");
    assert.ok(s.served.some((x) => x.status === 301) && s.served.some((x) => x.status === 307), "redirected");
    assert.ok(s.served.some((x) => x.method === "HEAD" && x.status === 404), "has: an archive not there");
    assert.ok(s.served.some((x) => x.method === "GET" && x.status === 404), "fetch: a name not there");
    assert.ok(s.served.some((x) => x.method === "GET" && x.status === 200 && x.path.endsWith(MAC(99))), "a base fetched");
  });

  test("--releases a URL that cuts a base off halfway, HEAD refused: that base left out, the rest made, exit 0", async (t) => {
    const w = world(t);
    const s = await serve(t, w.pub, { cut: MAC(99), noHead: true });
    const r = await node(w.rel, "--releases", s.url, "--jobs", "1");
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(json(w.rel, "mac/beta/latest.json").deltas.map((d: { from: number }) => d.from), [100]);
    assert.match(r.out, /mac\/beta 101: from 100 [0-9.]+ MB, from 99 not fetched \(/);
    assert.equal(json(w.rel, "linux/mbui/latest.json").deltas.length, 1);
    assert.equal(json(w.rel, "station-beta.json").deltas["linux-x64"].length, 1);
    assert.ok(s.served.some((x) => x.method === "HEAD" && x.status === 405), "HEAD refused");
    assert.ok(s.served.some((x) => x.method === "GET" && x.status === 404 && x.path.includes("station/archive/beta/101-")), "has by a GET of its first byte");
  });

  test("--platform, one run a platform, then --merge: the feed as one run of every platform amends it, the fragments gone", async (t) => {
    const w = world(t);
    const whole = join(w.tmp, "whole");
    cpSync(w.rel, whole, { recursive: true });
    const platforms = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
    const batches = [
      { id: 4, cli: false, platforms: ["linux-x64", "win32-x64"] },
      // Keep one --platform CLI invocation to cover comma-splitting and deduplication end to end.
      { id: 2, cli: true, args: ["--platform", "linux-x64,win32-x64,linux-x64"] },
    ];
    const batchDir = (id: number) => join(w.tmp, `batch-${id}`);
    await parallel([
      () => run(whole, w.pub),
      ...batches.map(b => async () => {
        const dir = batchDir(b.id);
        mkdirSync(dir);
        cpSync(join(w.rel, "station-beta.json"), join(dir, "station-beta.json"));
        if (b.cli) await cliAsync(w.rel, w.pub, ...b.args!, "--jobs", "1", "--into", dir);
        else await run(w.rel, w.pub, false, { platforms: b.platforms!, into: dir });
        assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".deltas.")).sort(),
          ["station-beta.deltas.linux-x64.json", "station-beta.deltas.win32-x64.json"]);
      }),
      ...platforms.map(p => async () => {
        const into = join(w.tmp, p);
        await run(w.rel, w.pub, false, { platforms: [p], into });
        assert.ok(!existsSync(join(into, "mac/beta/latest.json")) && !existsSync(join(into, "station-beta.json")));
      }),
    ]);
    const merge = (dir: string) => {
      mergeDeltas(dir);
    };
    const merged = (dir: string, only: string[]) => {
      cpSync(w.rel, dir, { recursive: true });
      for (const p of only) cpSync(join(w.tmp, p), dir, { recursive: true });
      merge(dir);
      assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".deltas.")), [], "no fragment left to be put as a feed");
    };
    await parallel([
      async () => merged(join(w.tmp, "all"), platforms),
      async () => merged(join(w.tmp, "part"), ["linux-x64"]),
      ...batches.map(b => async () => {
        const dir = batchDir(b.id);
        merge(dir);
        assert.equal(readFileSync(join(dir, "station-beta.json"), "utf8"), readFileSync(join(whole, "station-beta.json"), "utf8"));
      }),
    ]);
    const all = json(join(w.tmp, "all"), "station-beta.json");
    assert.equal(readFileSync(join(w.tmp, "all", "station-beta.json"), "utf8"), readFileSync(join(whole, "station-beta.json"), "utf8"));
    assert.deepEqual(Object.keys(all.deltas), ["linux-x64", "win32-x64"]);
    for (const ds of Object.values(all.deltas) as { file: string; sha256: string }[][]) {
      for (const d of ds) assert.equal(sha(readFileSync(join(w.tmp, "all", d.file))), d.sha256);
    }
    // one platform's job failed: the others' deltas and earlier all the same
    const part = json(join(w.tmp, "part"), "station-beta.json");
    assert.deepEqual(part.earlier, all.earlier);
    assert.deepEqual(part.deltas, { "linux-x64": all.deltas["linux-x64"] });
    // nothing to merge: the feed as it was
    const before = readFileSync(join(w.rel, "station-beta.json"), "utf8");
    await merge(w.rel);
    assert.equal(readFileSync(join(w.rel, "station-beta.json"), "utf8"), before);
  });

  test("layInstalledEntries matches layInstalled + treeFiles byte for byte across all four non-android kinds", (t) => {
    const w = world(t);
    const check = (kind: "mac" | "linux" | "win" | "station", pkgPath: string, label: string) => {
      const dir = mkdtempSync(join(w.tmp, `lay-${label}-`));
      layInstalled(kind, pkgPath, dir);
      const diskFiles = treeFiles(dir);
      const diskData = diskFiles.map((f) => readFileSync(join(dir, f)));
      const diskRanges: { at: number; len: number }[] = [];
      for (let at = 0, i = 0; i < diskData.length; at += diskData[i]!.length, i++) diskRanges.push({ at, len: diskData[i]!.length });
      const diskOld = Buffer.concat(diskData);
      const mem = layInstalledEntries(kind, pkgPath);
      assert.deepEqual(mem.files, diskFiles, `${label}: files`);
      assert.deepEqual(mem.ranges, diskRanges, `${label}: ranges`);
      assert.ok(mem.old.equals(diskOld), `${label}: old buffer`);
    };
    check("mac", join(w.pub, MAC(100)), "mac");
    check("linux", join(w.pub, LINUX(100)), "linux");
    check("win", join(w.pub, `${WIN(100)}.raw.zst`), "win");
    check("station", join(w.pub, STATION.linux), "station-tgz");
    const stWin = `station/archive/beta/100-${w.prevStationWords.builds["win32-x64"].sha256}-win32-x64.zip`;
    check("station", join(w.pub, stWin), "station-zip");
    // Duplicate entry in zip: later write overwrites earlier, matching filesystem behavior
    const dupZip = join(w.tmp, "dup.zip");
    writeFileSync(dupZip, zip([
      { name: "Test.app/Contents/Info.plist", data: Buffer.from("first"), deflate: true },
      { name: "Test.app/Contents/Info.plist", data: Buffer.from("second-overwrite"), deflate: true },
      { name: "Test.app/Contents/._ignored", data: Buffer.from("appledouble"), deflate: true },
    ]));
    check("mac", dupZip, "mac-dup-overwrite");
  });

  test("persistent --worker and Android DeltaBatch JVM verify multiple bases and recover cleanly from a bad base", { skip: noJava }, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "release-deltas-android-batch-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pub = join(tmp, "pub"), rel = join(tmp, "rel");
    for (const n of [98, 99, 100]) {
      put(tmp, `${n}.apk`, apkZip(n));
      await java(["repack", join(tmp, `${n}.apk`), join(tmp, `${n}.re.apk`)]);
      put(pub, APK(n), readFileSync(join(tmp, `${n}.re.apk`)));
    }
    // Base 97 is corrupt (not a valid zip): worker + DeltaBatch must reject it cleanly and still succeed on 100, 99, 98.
    put(pub, APK(97), Buffer.from("corrupt-apk-payload"));
    put(pub, "android/beta/latest.json", {
      versionCode: 100, versionName: "0.1.100", ...file(APK(100), readFileSync(join(pub, APK(100)))),
      deltas: [99, 98, 97].map((from) => ({ from, file: `${APK(100)}.from-${from}.delta`, sha256: "c".repeat(64), size: 10 })),
    });
    put(tmp, "101.apk", apkZip(101));
    await java(["repack", join(tmp, "101.apk"), join(tmp, "101.re.apk")]);
    put(rel, APK(101), readFileSync(join(tmp, "101.re.apk")));
    put(rel, "android/beta/latest.json", { versionCode: 101, versionName: "0.1.101", ...file(APK(101), readFileSync(join(rel, APK(101)))) });
    // --jobs 1 forces a single persistent worker + single DeltaBatch JVM; share javaClasses to avoid a duplicate javac.
    const { out } = await run(rel, pub, true, { jobs: 1, inProcess: false });
    const feed = json(rel, "android/beta/latest.json");
    assert.deepEqual(feed.deltas.map((d: { from: number }) => d.from), [100, 99, 98]);
    assert.match(out, /from 97 failed/);
    for (const d of feed.deltas) {
      const madeOut = join(tmp, `applied-${d.from}.apk`);
      await java(["apply", join(pub, APK(d.from)), join(rel, d.file), madeOut]);
      assert.ok(readFileSync(madeOut).equals(readFileSync(join(rel, APK(101)))), `android from ${d.from}`);
    }
  });

  test("a missing Windows package does not stop Linux deltas in the same run", async (t) => {
    const w = world(t);
    rmSync(join(w.rel, STATION.win));
    const into = join(w.tmp, "partial");
    await run(w.rel, w.pub, false, { platforms: ["win32-x64", "linux-x64"], into });
    assert.equal(json(into, "station-beta.deltas.linux-x64.json").deltas.length, 1);
  });

  test("--platform rejects empty and unknown entries", async () => {
    for (const p of ["", "linux-x64,"]) {
      assert.equal(parsePlatforms(["--platform", p]), null, `should reject ${JSON.stringify(p)}`);
    }
    assert.deepEqual(parsePlatforms(["--platform", "linux-x64,win32-x64,linux-x64"]), ["linux-x64", "win32-x64", "linux-x64"]);
    const r = await node("unused", "--platform", "linux-x64,unknown");
    assert.match(r.err, /usage: release-deltas/);
    assert.notEqual(r.status, 0);
  });

  test("station shards before signing produce the same archives, deltas, fragments and merged feed", async (t) => {
    const w = world(t);
    const input = join(w.tmp, "unsigned"), expected = join(w.tmp, "signed"), actual = join(w.tmp, "early");
    cpSync(join(w.rel, "beta"), join(input, "beta"), { recursive: true });
    const platforms = ["linux-x64", "win32-x64"];
    const expectSha256 = Object.fromEntries(Object.entries(w.stationWords.builds).map(([p, b]) => [p, b.sha256]));
    await run(w.rel, w.pub, false, { platforms, into: expected });
    await run(input, w.pub, false, { platforms, stationBuild: 101, channel: "beta", expectSha256, into: actual });
    assert.deepEqual(snapshot(actual), snapshot(expected));
    for (const dir of [expected, actual]) {
      cpSync(join(w.rel, "station-beta.json"), join(dir, "station-beta.json"));
      assert.deepEqual(mergeDeltas(dir).warnings, []);
    }
    assert.deepEqual(snapshot(actual), snapshot(expected));
  });

  test("station shards reject missing, malformed and incorrect package hashes", async (t) => {
    const w = world(t);
    const invalid: (Record<string, string> | undefined)[] = [undefined, { "linux-x64": "abc" }, { "linux-x64": "A".repeat(64) }];
    for (const [i, expectSha256] of invalid.entries()) {
      const into = join(w.tmp, "invalid-" + i);
      await assert.rejects(() => runResult(w.rel, w.pub, false, {
        into, stationBuild: 101, channel: "beta", platforms: ["linux-x64"],
        ...(expectSha256 ? { expectSha256 } : {}),
      }), /invalid station build, channel or archive hashes/);
      assert.deepEqual(snapshot(into), {});
    }
    // Keep one CLI exit-code=2 check for --expect-sha256 rejection.
    const unknown = await node(w.rel, "--into", join(w.tmp, "invalid-unknown"), "--releases", w.pub,
      "--station-build", "101", "--channel", "beta", "--platform", "linux-x64", "--expect-sha256", "unknown=" + "a".repeat(64));
    assert.equal(unknown.status, 2);
    const into = join(w.tmp, "bad");
    await assert.rejects(() => runResult(w.rel, w.pub, false, {
      into, stationBuild: 101, channel: "beta", platforms: ["linux-x64"],
      expectSha256: { "linux-x64": "0".repeat(64) },
    }), /not the one its feed names/);
    assert.deepEqual(snapshot(into), {});
  });

  test("merge drops a whole mismatched station fragment and filters future history", async (t) => {
    const w = world(t);
    const feed = "station-beta.json", name = "station-beta.deltas.linux-x64.json";
    const original = readFileSync(join(w.rel, feed));
    await run(w.rel, w.pub, false, { platforms: ["linux-x64"] });
    const f = json(w.rel, name), d = f.deltas[0];
    for (const bad of [{ ...d, file: d.file.replace("/101-", "/102-") },
      { ...d, file: d.file.replace(w.stationWords.builds["linux-x64"].sha256, "0".repeat(64)) },
      { ...d, from: 101 }]) {
      put(w.rel, name, { ...f, deltas: [d, bad] });
      assert.match(mergeDeltas(w.rel).warnings.join(" "), /signed station build/);
      assert.deepEqual(readFileSync(join(w.rel, feed)), original);
    }
    put(w.rel, name, { ...f, earlier: [...f.earlier, json(w.rel, feed), {}] });
    assert.match(mergeDeltas(w.rel).warnings.join(" "), /invalid earlier/);
    assert.deepEqual(json(w.rel, feed).earlier, f.earlier);
  });

  test("--no-deltas + --platform copies immutable stable archives, emits zero deltas, preserves earlier, and clears preset deltas on merge", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "release-deltas-nodeltas-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pub = join(tmp, "pub"), rel = join(tmp, "rel"), into = join(tmp, "into");
    const stableNames = { linux: "stillfail-station-linux-x64.tar.gz", win: "stillfail-station-win32-x64.zip" };
    const prev = station(pub, 100, stableNames);
    const { words: _pw, ...prevFeed } = prev;
    put(pub, "station.json", prevFeed);
    const now = station(rel, 101, stableNames);
    const { words: nowWords, ...nowFeed } = now;
    put(rel, "station.json", nowFeed);

    // Pre-seed a corrupted archive at the same immutable path in a reused --into directory:
    // --no-deltas must overwrite it byte-for-byte with the verified local package.
    const linuxArchive = `station/archive/stable/101-${nowWords.builds["linux-x64"].sha256}-linux-x64.tar.gz`;
    const winArchive = `station/archive/stable/101-${nowWords.builds["win32-x64"].sha256}-win32-x64.zip`;
    put(into, linuxArchive, Buffer.from("corrupted-stale-archive"));

    const cli = await cliAsync(rel, pub, "--into", into, "--platform", "linux-x64,win32-x64", "--no-deltas");
    assert.match(cli.out, /station linux-x64 101: skipped deltas \(--no-deltas\); package/);
    assert.match(cli.out, /station win32-x64 101: skipped deltas \(--no-deltas\); package/);

    const produced = Object.keys(snapshot(into)).sort();
    assert.ok(!produced.some((f) => f.endsWith(".delta")), `expected zero .delta files, got ${produced.join(", ")}`);
    assert.ok(readFileSync(join(into, linuxArchive)).equals(readFileSync(join(rel, stableNames.linux))));
    assert.ok(readFileSync(join(into, winArchive)).equals(readFileSync(join(rel, stableNames.win))));

    const expectedEarlier = [{ version: prevFeed.version, release: prevFeed.release, signature: prevFeed.signature, key: prevFeed.key }];
    for (const platform of ["linux-x64", "win32-x64"]) {
      assert.deepEqual(json(into, `station.deltas.${platform}.json`), { earlier: expectedEarlier, platform, deltas: [] });
    }

    // Merge into a station.json pre-populated with stale deltas: output must omit `deltas` and preserve `earlier`.
    const mergeDir = join(tmp, "merge");
    cpSync(into, mergeDir, { recursive: true });
    put(mergeDir, "station.json", {
      ...nowFeed,
      deltas: {
        "linux-x64": [{ from: 100, file: "station/archive/stable/101-stale-linux-x64.from-100-0000000000000000.delta", sha256: "a".repeat(64), size: 123, base: "b".repeat(64) }],
        "win32-x64": [{ from: 100, file: "station/archive/stable/101-stale-win32-x64.from-100-0000000000000000.delta", sha256: "c".repeat(64), size: 456, base: "d".repeat(64) }],
      },
    });
    const mergedRes = mergeDeltas(mergeDir);
    assert.deepEqual(mergedRes.warnings, []);
    const merged = json(mergeDir, "station.json");
    assert.equal("deltas" in merged, false, "merged station.json must omit deltas key");
    assert.deepEqual(merged.earlier, expectedEarlier);
  });

  test("--no-deltas still emits empty fragment and clears preset deltas when earlier is empty", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "release-deltas-nodeltas-empty-earlier-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pub = join(tmp, "pub"), rel = join(tmp, "rel"), into = join(tmp, "into");
    mkdirSync(pub, { recursive: true });
    const stableNames = { linux: "stillfail-station-linux-x64.tar.gz", win: "stillfail-station-win32-x64.zip" };
    const { words: _w, ...nowFeed } = station(rel, 101, stableNames);
    put(rel, "station.json", nowFeed);

    await run(rel, pub, false, { platforms: ["linux-x64"], noDeltas: true, into });
    assert.deepEqual(json(into, "station.deltas.linux-x64.json"), { earlier: [], platform: "linux-x64", deltas: [] });

    put(into, "station.json", {
      ...nowFeed,
      deltas: {
        "linux-x64": [{ from: 100, file: "station/archive/stable/101-stale-linux-x64.from-100-0000000000000000.delta", sha256: "a".repeat(64), size: 123, base: "b".repeat(64) }],
      },
    });
    assert.deepEqual(mergeDeltas(into).warnings, []);
    const merged = json(into, "station.json");
    assert.equal("deltas" in merged, false, "merged station.json must omit deltas key even when earlier is empty");
    assert.equal("earlier" in merged, false);
  });

  test("--no-deltas fails closed and omits fragment when a platform package is missing or fails sha256 verification", async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "release-deltas-nodeltas-failclosed-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pub = join(tmp, "pub"), relMissing = join(tmp, "rel-missing"), relBadSha = join(tmp, "rel-badsha");
    const stableNames = { linux: "stillfail-station-linux-x64.tar.gz", win: "stillfail-station-win32-x64.zip" };
    const { words: _pw, ...prevFeed } = station(pub, 100, stableNames);
    put(pub, "station.json", prevFeed);

    // Case 1: win32-x64 package missing locally even when remote pub has an identical file at the same path
    const { words: _w1, ...feed1 } = station(relMissing, 101, stableNames);
    put(relMissing, "station.json", feed1);
    const winBytes = readFileSync(join(relMissing, stableNames.win));
    put(pub, stableNames.win, winBytes);
    rmSync(join(relMissing, stableNames.win));
    const intoMissing = join(tmp, "into-missing");
    // Pre-populate stale fragment in reused output dir: must be removed on failure
    put(intoMissing, "station.deltas.win32-x64.json", { earlier: [], platform: "win32-x64", deltas: [] });
    const r1 = await runResult(relMissing, pub, false, { platforms: ["linux-x64", "win32-x64"], noDeltas: true, into: intoMissing });
    assert.match(r1.err, /station win32-x64: no deltas:.*is missing locally/);
    assert.equal(r1.failed, 1);
    assert.equal(existsSync(join(intoMissing, "station.deltas.linux-x64.json")), true);
    assert.equal(existsSync(join(intoMissing, "station.deltas.win32-x64.json")), false, "missing platform must not emit fragment and must clean stale one");

    // CLI must exit 1 under --no-deltas when a platform fails
    const cliFail = await node(relMissing, "--releases", pub, "--into", join(tmp, "into-cli-fail"), "--platform", "win32-x64", "--no-deltas");
    assert.equal(cliFail.status, 1, "CLI --no-deltas must exit 1 on platform failure");

    // Case 2: linux-x64 package sha256 mismatch with identical byte length (flip 1 byte)
    const { words: _w2, ...feed2 } = station(relBadSha, 101, stableNames);
    put(relBadSha, "station.json", feed2);
    const flipped = Buffer.from(readFileSync(join(relBadSha, stableNames.linux)));
    flipped[flipped.length - 1] = (flipped[flipped.length - 1]! ^ 0xff) & 0xff;
    writeFileSync(join(relBadSha, stableNames.linux), flipped);
    const intoBadSha = join(tmp, "into-badsha");
    const r2 = await runResult(relBadSha, pub, false, { platforms: ["linux-x64", "win32-x64"], noDeltas: true, into: intoBadSha });
    assert.match(r2.err, /station linux-x64: no deltas:.*not the one its feed names/);
    assert.equal(r2.failed, 1);
    assert.equal(existsSync(join(intoBadSha, "station.deltas.linux-x64.json")), false, "sha256-mismatched platform must not emit fragment");
    assert.equal(existsSync(join(intoBadSha, "station.deltas.win32-x64.json")), true);

    // Case 3: default mode (!noDeltas) regression guard: when a platform fails but earlier is non-empty,
    // it still emits { earlier, platform, deltas: [] } as before
    const intoDefault = join(tmp, "into-default");
    await runResult(relBadSha, pub, false, { platforms: ["linux-x64"], into: intoDefault });
    assert.deepEqual(json(intoDefault, "station.deltas.linux-x64.json"), {
      earlier: [{ version: prevFeed.version, release: prevFeed.release, signature: prevFeed.signature, key: prevFeed.key }],
      platform: "linux-x64",
      deltas: [],
    });

    // Case 4: --no-deltas fails closed (exit 1 + stale fragment removed) when published station.json is bad JSON
    const badPub = join(tmp, "bad-pub");
    put(badPub, "station.json", "{not-valid-json");
    const intoBadPub = join(tmp, "into-bad-pub");
    put(intoBadPub, "station.deltas.linux-x64.json", { earlier: [], platform: "linux-x64", deltas: [] });
    const cliBadPub = await node(relBadSha, "--releases", badPub, "--into", intoBadPub, "--platform", "linux-x64", "--no-deltas");
    assert.equal(cliBadPub.status, 1, "CLI --no-deltas must exit 1 when published station.json is invalid JSON");
    assert.equal(existsSync(join(intoBadPub, "station.deltas.linux-x64.json")), false, "stale fragment must be deleted on feed error");

    // Case 5: --no-deltas fails closed (exit 1 + stale fragment removed) when local release dir has no station feed
    const emptyRel = join(tmp, "empty-rel");
    mkdirSync(emptyRel, { recursive: true });
    const intoEmptyRel = join(tmp, "into-empty-rel");
    put(intoEmptyRel, "station.deltas.linux-x64.json", { earlier: [], platform: "linux-x64", deltas: [] });
    const cliNoFeed = await node(emptyRel, "--releases", pub, "--into", intoEmptyRel, "--platform", "linux-x64", "--no-deltas");
    assert.equal(cliNoFeed.status, 1, "CLI --no-deltas must exit 1 when no station feed is present");
    assert.equal(existsSync(join(intoEmptyRel, "station.deltas.linux-x64.json")), false, "stale fragment must be deleted when no station feed is found");
  });
});

// This test changes the environment inherited by every child process.
test("the async compiler shares the native delta cache", async (t) => {
  const given = process.env.STILLFAIL_DELTA_FAST_BIN;
  const shared = given && process.env.STILLFAIL_TEST_TMP && dirname(given) === process.env.STILLFAIL_TEST_TMP
    ? process.env.STILLFAIL_TEST_TMP
    : fast && (dirname(fast) === tools || (process.env.STILLFAIL_TEST_TMP && dirname(fast) === process.env.STILLFAIL_TEST_TMP))
      ? dirname(fast)
      : null;
  const dir = shared ?? mkdtempSync(join(tmpdir(), "delta-async-"));
  if (!shared) t.after(() => rmSync(dir, { recursive: true, force: true }));
  delete process.env.STILLFAIL_DELTA_FAST_BIN;
  t.after(() => { if (given !== undefined) process.env.STILLFAIL_DELTA_FAST_BIN = given; });
  const bin = await ensureNativeDeltaAsync(dir);
  assert.equal(bin, ensureNativeDelta(dir));
  if (process.env.STILLFAIL_DELTA_JS !== "1" && spawnSync("cc", ["--version"]).status === 0) assert.ok(bin && dirname(bin) === dir && existsSync(bin));
});
