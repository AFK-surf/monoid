// The station a desktop app carries (scripts/app-station.ts), of a made-up release server signed with a test key.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";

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

function makeZip(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const sum = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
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

function release(build: number, door: boolean, prefix = "", opts: { withWin?: boolean; withImmutable?: boolean } = {}): { feed: Buffer; tar: Buffer; zip: Buffer | null; tarSha: string; zipSha: string | null } {
  const at = join(dir, `r${build}`);
  rmSync(at, { recursive: true, force: true });
  mkdirSync(join(at, "stillfail", "station"), { recursive: true });
  writeFileSync(join(at, "stillfail", "BUILD"), `${build}\n`);
  writeFileSync(join(at, "stillfail", "station", "main"), "x".repeat(3000));
  if (door) writeFileSync(join(at, "stillfail", "APP_DOOR"), "1\n");
  const tarPath = join(at, "s.tar.gz");
  execFileSync("tar", ["-czf", tarPath, "-C", at, "stillfail"]);
  const tar = readFileSync(tarPath);
  const tarSha = createHash("sha256").update(tar).digest("hex");
  const zipEntries: Array<[string, Buffer]> = [
    ["stillfail/BUILD", Buffer.from(`${build}\n`)],
    ["stillfail/station/main", Buffer.from("x".repeat(3000))],
  ];
  if (door) zipEntries.push(["stillfail/APP_DOOR", Buffer.from("1\n")]);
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

let required = "";
const carry = (out: string, ...args: string[]) =>
  new Promise<{ code: number; said: string }>((done) =>
    execFile(process.execPath, ["scripts/app-station.ts", out, ...args], { cwd: root, env: { ...process.env, STILLFAIL_RELEASES: base, STILLFAIL_RELEASE_KEYS: keys, STILLFAIL_STATION_REQUIRED: required } }, (e, o, err) =>
      done({ code: e ? Number(e.code) : 0, said: o + err }),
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

test("the channel's published release is carried, as each system unpacks it, with its build", async () => {
  release(120, true);
  release(125, true, "beta/");
  const linux = join(dir, "linux");
  const said = await carry(linux, "linux-x64");
  assert.equal(said.code, 0, said.said);
  assert.deepEqual(readdirSync(linux).sort(), ["station.build", "station.tar.gz"]);
  assert.equal(readFileSync(join(linux, "station.build"), "utf8"), "120\n");
  assert.equal(createHash("sha256").update(readFileSync(join(linux, "station.tar.gz"))).digest("hex"), createHash("sha256").update(files.get("/stillfail-station-linux-x64.tar.gz")!).digest("hex"));
  const mac = join(dir, "mac");
  assert.equal((await carry(mac, "darwin-arm64", "beta")).code, 0);
  assert.equal(readFileSync(join(mac, "station.build"), "utf8"), "125\n");
  const [archive] = readdirSync(mac).filter((f) => f.startsWith("station.tar"));
  execFileSync("tar", ["-xf", join(mac, archive!), "-C", mac]);
  assert.equal(readFileSync(join(mac, "stillfail", "BUILD"), "utf8"), "125\n");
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
  // where one must be (stable.yml): the build fails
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
  assert.equal(createHash("sha256").update(readFileSync(join(winOut, "station.zip"))).digest("hex"), r200.zipSha);
  assert.equal(requested.includes("/beta/stillfail-station-win32-x64.zip"), false);

  const linuxOut = join(dir, "race-linux");
  const linuxRes = await carry(linuxOut, "linux-x64", "beta");
  assert.equal(linuxRes.code, 0, linuxRes.said);
  assert.equal(readFileSync(join(linuxOut, "station.build"), "utf8"), "200\n");
  assert.equal(createHash("sha256").update(readFileSync(join(linuxOut, "station.tar.gz"))).digest("hex"), r200.tarSha);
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
    assert.equal(createHash("sha256").update(readFileSync(join(out, "station.tar.gz"))).digest("hex"), rB.tarSha);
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
