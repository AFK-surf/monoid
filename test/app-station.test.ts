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

const root = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "app-station-"));
const files = new Map<string, Buffer>();
const server = createServer((q, r) => {
  const f = files.get(q.url!);
  r.writeHead(f ? 200 : 404).end(f);
});
let base = "";
let keys = "";

function release(build: number, door: boolean, prefix = ""): void {
  const at = join(dir, `r${build}`);
  mkdirSync(join(at, "stillfail", "station"), { recursive: true });
  writeFileSync(join(at, "stillfail", "BUILD"), `${build}\n`);
  writeFileSync(join(at, "stillfail", "station", "main"), "x".repeat(3000));
  if (door) writeFileSync(join(at, "stillfail", "APP_DOOR"), "1\n");
  const tar = join(at, "s.tar.gz");
  execFileSync("tar", ["-czf", tar, "-C", at, "stillfail"]);
  const feed = join(at, "station.json");
  execFileSync(process.execPath, ["scripts/release-sign.ts", "station", feed, "--build", String(build), "--commit", "a".repeat(40), `linux-x64=${tar}`, `darwin-arm64=${tar}`], {
    cwd: root,
    env: { ...process.env, CI: "", RELEASE_SIGNING_KEY: readFileSync(join(dir, "key.pem"), "utf8"), STILLFAIL_RELEASE_KEYS: keys },
    stdio: "pipe",
  });
  files.set(`/${prefix ? "station-beta.json" : "station.json"}`, readFileSync(feed));
  for (const p of ["linux-x64", "darwin-arm64"]) files.set(`/${prefix}stillfail-station-${p}.tar.gz`, readFileSync(tar));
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
