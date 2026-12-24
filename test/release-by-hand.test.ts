import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// A station released by hand (scripts/release.sh with no RELEASE_DIR, and its promote) puts in the bucket itself, not
// through scripts/release-put.sh's put: its feed only goes forward all the same, and what is refused leaves the
// packages of the release that is out as they were.

const COMMIT = "c0ffee";
const feed = (build: unknown, commit = COMMIT) => JSON.stringify({ version: `0.1.${build}`, build, commit });
const packages = [...["darwin-arm64", "linux-x64", "linux-arm64"].flatMap((p) => [`${p}.tar.gz`, `${p}.tar.xz`]),
  "win32-x64.zip", "win32-arm64.zip"].map((name) => `stillfail-station-${name}`);

/** The two scripts as they are in a tree of their own, on a bucket in a directory behind a fake wrangler. The build, the
 * signer and the deltas are stand-ins. FAKE_UNREAD: the object no read gets. */
function byHand(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "release-by-hand-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bucket = join(root, "bucket"), log = join(root, "changes.log");
  const write = (name: string, body: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body, { mode: 0o755 });
  };
  for (const dir of ["bucket", "cloud", "scripts", "station"]) mkdirSync(join(root, dir));
  for (const name of ["scripts/release.sh", "scripts/release-put.sh"]) copyFileSync(new URL(`../${name}`, import.meta.url), join(root, name));
  write(".node-version", "24.0.0\n");
  // (pnpm exec wrangler r2 object <verb> stillfail-releases/<key> --file <file> …)
  write("bin/pnpm", `#!/bin/sh
[ "$1 $2 $3 $4" = "exec wrangler r2 object" ] || exit 0
key=\${6#stillfail-releases/} obj="$FAKE_BUCKET/\${6#stillfail-releases/}"
case "$5" in
  get)
    case $key in "\${FAKE_UNREAD:-none}") echo "fetch failed" >&2; exit 1 ;; esac
    [ -f "$obj" ] || { echo "X [ERROR] The specified key does not exist." >&2; exit 1; }
    cp "$obj" "$8" ;;
  put) mkdir -p "$(dirname "$obj")"; cp "$8" "$obj"; echo "$key" >> "$FAKE_LOG" ;;
  delete) rm -f "$obj"; echo "$key" >> "$FAKE_LOG" ;;
esac
`);
  write("bin/curl", "#!/bin/sh\nexit 7\n");
  write("bin/sleep", "#!/bin/sh\nexit 0\n");
  write("bin/git", `#!/bin/sh\ncase "$*" in *rev-parse*) echo ${COMMIT} ;; esac\n`);
  write("bin/uname", '#!/bin/sh\nif [ "$1" = -s ]; then echo Darwin; else echo arm64; fi\n');
  write("scripts/native.ts", "");
  // (FAKE_MEANWHILE: a newer feed that goes out while this release's deltas are made)
  write("scripts/release-deltas.ts", `import { writeFileSync } from "node:fs";
const e = process.env;
if (e.FAKE_MEANWHILE) writeFileSync(e.FAKE_BUCKET + "/station.json", e.FAKE_MEANWHILE);
`);
  write("scripts/release-sign.ts", `import { writeFileSync } from "node:fs";
const a = process.argv, of = (f: string) => a[a.indexOf(f) + 1]!;
writeFileSync(a[3]!, JSON.stringify({ version: "0.1." + of("--build"), build: Number(of("--build")), commit: of("--commit") }));
`);
  write("scripts/station-bundle.sh", 'echo "$2" >> "$FAKE_BUILT"\nmkdir -p "$1/stillfail"\necho "$STILLFAIL_BUILD $2" > "$1/stillfail/build"\n');
  return {
    has: (files: Record<string, string>) => { for (const [name, body] of Object.entries(files)) write(`bucket/${name}`, body); },
    release: (args: string[], env: Record<string, string> = {}) => spawnSync("sh", [join(root, "scripts/release.sh"), ...args], {
      cwd: root, encoding: "utf8",
      env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, FAKE_BUCKET: bucket, FAKE_LOG: log,
        FAKE_BUILT: join(root, "built.log"), RELEASES: "", ...env },
    }),
    object: (name: string) => (existsSync(join(bucket, name)) ? readFileSync(join(bucket, name), "utf8") : null),
    changes: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
    built: () => existsSync(join(root, "built.log")),
  };
}
type Hand = ReturnType<typeof byHand>;

const ways = [
  { way: "release.sh", FEED: "station.json", dir: "", run: (b: Hand, build: number, env = {}) => b.release([], { STILLFAIL_BUILD: `${build}`, ...env }) },
  { way: "release.sh --beta", FEED: "station-beta.json", dir: "beta/", run: (b: Hand, build: number, env = {}) => b.release(["--beta"], { STILLFAIL_BUILD: `${build}`, ...env }) },
  { way: "release.sh promote", FEED: "station.json", dir: "", run: (b: Hand, build: number, env = {}) => {
    b.has({ "station-beta.json": feed(build), ...Object.fromEntries(packages.map((p) => [`beta/${p}`, `${build} ${p}`])) });
    return b.release(["promote"], env);
  } },
];

for (const { way, FEED, dir, run } of ways) {
  const names = packages.map((p) => dir + p);
  const out = (b: Hand) => names.map((n) => b.object(n));
  /** The bucket with a release out, and what is refused over it: exits 2, says why, changes nothing, builds nothing. */
  const refused = (t: { after(fn: () => void): void }, there: string, why: RegExp, env: Record<string, string> = {}) => {
    const b = byHand(t);
    b.has({ [FEED]: there, ...Object.fromEntries(names.map((n) => [n, "out"])) });
    const r = run(b, 99, env);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, why);
    assert.deepEqual(b.changes(), []);
    assert.deepEqual(out(b), names.map(() => "out"));
    assert.equal(b.object(FEED), there);
    assert.ok(!b.built(), "refused before it is built");
  };

  test(`${way}: the first, a newer build and the same release again are put, the feed last`, (t) => {
    const b = byHand(t);
    // (99 to 100: by number, never as text)
    for (const build of [99, 100, 100]) {
      const before = b.changes().length;
      const r = run(b, build);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(b.object(FEED)!).build, build);
      const changed = b.changes().slice(before);
      assert.equal(changed.at(-1), FEED);
      assert.deepEqual(changed.slice(0, -1).sort(), [...names].sort());
    }
  });
  test(`${way}: an older build is refused, its packages with it`, (t) => refused(t, feed(100), /build 99 is older than build 100/));
  test(`${way}: the same build of another commit is refused`, (t) => refused(t, feed(99, "other"), /build 99 is out from commit other/));
  test(`${way}: the feed in the bucket not read is refused`, (t) =>
    refused(t, feed(98), new RegExp(`could not read ${FEED.replace(".", "\\.")} in the bucket \\(try 3\\)`), { FAKE_UNREAD: FEED }));
}

test("a newer release out while this one was built: looked at again before its packages", (t) => {
  const b = byHand(t);
  b.has({ "station.json": feed(98), "stillfail-station-linux-x64.tar.gz": "out" });
  const r = b.release([], { STILLFAIL_BUILD: "99", FAKE_MEANWHILE: feed(100) });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(b.built());
  assert.deepEqual(b.changes(), []);
  assert.equal(b.object("station.json"), feed(100));
});

test("a newer release out while promote copied: its feed stays, and what to do is said", (t) => {
  const b = byHand(t);
  b.has({ "station-beta.json": feed(99), "station.json": feed(98), ...Object.fromEntries(packages.map((p) => [`beta/${p}`, "99"])) });
  const r = b.release(["promote"], { FAKE_MEANWHILE: feed(100) });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /build 99 is older than build 100[^]*put that release again/);
  assert.equal(b.object("station.json"), feed(100));
});

test("--check-feed takes the station's two feeds alone", () => {
  const script = new URL("../scripts/release-put.sh", import.meta.url).pathname;
  for (const args of [["mac/latest.json", "x"], ["station.json"], []]) {
    const r = spawnSync("sh", [script, "--check-feed", ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^usage: /);
  }
});
