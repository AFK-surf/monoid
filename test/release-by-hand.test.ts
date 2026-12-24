import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { startWarmNodeEval } from "./warm-node-eval.ts";

// A station released by hand (scripts/release.sh with no RELEASE_DIR, and its promote) puts in the bucket itself, not
// through scripts/release-put.sh's put: its feed only goes forward all the same, and what is refused leaves the
// packages of the release that is out as they were. So does the rescue daemon's (release.sh rescue).

const COMMIT = "c0ffee";
const feed = (build: unknown, commit = COMMIT) => JSON.stringify({ version: `0.1.${build}`, build, commit });
const packages = [...["darwin-arm64", "linux-x64", "linux-arm64"].flatMap((p) => [`${p}.tar.gz`, `${p}.tar.xz`]),
  "win32-x64.zip", "win32-arm64.zip"].map((name) => `stillfail-station-${name}`);
const warmNode = await startWarmNodeEval();
after(() => warmNode.close());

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
  // Run the three test-owned stand-in scripts in sh (no cold Node spawn) and route real `node -e` calls through the warm evaluator.
  write("bin/node", `#!/bin/sh
case "\${1:-}" in
  */scripts/native.ts)
    if [ "\${2:-}" = file ]; then
      printf 'made %s' "$4" > "$HOME/$3-$4"
      printf '%s\\n' "$HOME/$3-$4"
    fi
    exit 0 ;;
  */scripts/release-deltas.ts)
    [ -z "\${FAKE_MEANWHILE:-}" ] || printf '%s' "$FAKE_MEANWHILE" > "$FAKE_BUCKET/station.json"
    exit 0 ;;
  */scripts/release-sign.ts)
    _rs_mode=$2 _rs_out=$3 _rs_build= _rs_commit= _rs_prev=
    for _rs_a in "$@"; do
      case "$_rs_prev" in --build) _rs_build=$_rs_a ;; --commit) _rs_commit=$_rs_a ;; esac
      _rs_prev=$_rs_a
    done
    case "$_rs_build" in ''|*[!0-9]*) exec "$WARM_REAL_NODE" "$@" ;; esac
    case "$_rs_commit" in ''|*[!0-9a-zA-Z._-]*) exec "$WARM_REAL_NODE" "$@" ;; esac
    printf '{"version":"0.1.%s","build":%s,"commit":"%s"}' "$_rs_build" "$_rs_build" "$_rs_commit" > "$_rs_out"
    if [ "$_rs_mode" = rescue ] && [ -n "\${FAKE_MEANWHILE:-}" ]; then
      printf '%s' "$FAKE_MEANWHILE" > "$FAKE_BUCKET/rescue.json"
    fi
    exit 0 ;;
esac
${warmNode.shimBody}`);
  // Keep the real stand-in script for fallback invocations when build/commit fail the fast-path guard.
  write("scripts/native.ts", "// handled by bin/node stand-in\n");
  write("scripts/release-deltas.ts", "// handled by bin/node stand-in\n");
  write("scripts/release-sign.ts", `import { writeFileSync } from "node:fs";
const a = process.argv, e = process.env, of = (f: string) => a[a.indexOf(f) + 1]!;
writeFileSync(a[3]!, JSON.stringify({ version: "0.1." + of("--build"), build: Number(of("--build")), commit: of("--commit") }));
// (a newer rescue feed that goes out while this one's files are put)
if (a[2] === "rescue" && e.FAKE_MEANWHILE) writeFileSync(e.FAKE_BUCKET + "/rescue.json", e.FAKE_MEANWHILE);
`);
  write("scripts/station-bundle.sh", 'echo "$2" >> "$FAKE_BUILT"\nmkdir -p "$1/stillfail"\necho "$STILLFAIL_BUILD $2" > "$1/stillfail/build"\n');
  return {
    has: (files: Record<string, string>) => { for (const [name, body] of Object.entries(files)) write(`bucket/${name}`, body); },
    release: (args: string[], env: Record<string, string> = {}) => spawnSync("sh", [join(root, "scripts/release.sh"), ...args], {
      cwd: root, encoding: "utf8",
      env: { ...warmNode.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, FAKE_BUCKET: bucket, FAKE_LOG: log,
        FAKE_BUILT: join(root, "built.log"), RELEASES: "", ...env },
    }),
    put: (dir: string) => spawnSync("sh", [join(root, "scripts/release-put.sh"), dir], {
      cwd: root, encoding: "utf8",
      env: { ...warmNode.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, FAKE_BUCKET: bucket, FAKE_LOG: log },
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

const rescueFiles = (build: number) => ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64.exe", "win32-arm64.exe"]
  .map((p) => `rescue/stillfail-rescue-0.1.${build}-${p}`);
const rescue = (b: Hand, build: number, env = {}) => b.release(["rescue"], { STILLFAIL_BUILD: `${build}`, ...env });

test("release.sh rescue: the first, a newer build and the same release again are put, the feed last", (t) => {
  const b = byHand(t);
  for (const build of [99, 100, 100]) {
    const before = b.changes().length;
    const r = rescue(b, build);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(b.object("rescue.json"), feed(build));
    assert.deepEqual(b.changes().slice(before), [...rescueFiles(build), "rescue.json"]);
  }
});

for (const [what, there, why, env] of [
  ["an older build", feed(100), /rescue\.json not put: build 99 is older than build 100/],
  ["the same build of another commit", feed(99, "other"), /rescue\.json not put: build 99 is out from commit other/],
  ["the feed in the bucket not read", feed(98), /could not read rescue\.json in the bucket \(try 3\)/, { FAKE_UNREAD: "rescue.json" }],
  ["the feed in the bucket not JSON", "not json", /rescue\.json not put: the feed in the bucket is not JSON/],
  ...[0, -1, 1.5, "98", null].map((n) => [`the feed in the bucket of build ${JSON.stringify(n)}`, feed(n), /the feed in the bucket says no build/] as const),
] as [string, string, RegExp, Record<string, string>?][]) {
  test(`release.sh rescue: ${what} is refused before its files are put`, (t) => {
    const b = byHand(t);
    b.has({ "rescue.json": there, ...Object.fromEntries(rescueFiles(99).map((n) => [n, "out"])) });
    const r = rescue(b, 99, env);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, why);
    assert.deepEqual(b.changes(), []);
    assert.deepEqual(rescueFiles(99).map((n) => b.object(n)), rescueFiles(99).map(() => "out"));
    assert.equal(b.object("rescue.json"), there);
  });
}

test("a newer rescue out while this one's files were put: its feed stays", (t) => {
  const b = byHand(t);
  b.has({ "rescue.json": feed(98) });
  const r = rescue(b, 99, { FAKE_MEANWHILE: feed(100) });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /build 99 is older than build 100/);
  assert.deepEqual(b.changes(), rescueFiles(99));
  assert.equal(b.object("rescue.json"), feed(100));
});

test("release.sh rescue into RELEASE_DIR asks the bucket nothing: release-put.sh looks", (t) => {
  const b = byHand(t);
  b.has({ "rescue.json": feed(100) });
  const dir = mkdtempSync(join(tmpdir(), "release-dir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = rescue(b, 99, { RELEASE_DIR: dir });
  assert.equal(r.status, 0, r.stderr);
  for (const name of [...rescueFiles(99), "rescue.json"]) assert.ok(existsSync(join(dir, name)), name);
  const put = b.put(dir);
  assert.equal(put.status, 2, put.stderr);
  assert.match(put.stderr, /rescue\.json not put: build 99 is older than build 100/);
  assert.deepEqual(b.changes(), []);
});

test("--check-feed takes the station's two feeds and the rescue daemon's alone", () => {
  const script = new URL("../scripts/release-put.sh", import.meta.url).pathname;
  for (const args of [["mac/latest.json", "x"], ["station.json"], []]) {
    const r = spawnSync("sh", [script, "--check-feed", ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^usage: /);
  }
});
