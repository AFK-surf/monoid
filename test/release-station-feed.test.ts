import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The station's feeds (station.json, station-beta.json) only go forward: a superseded main run made again would put its
// older station over the newer one, its packages first (their names are the same each release). scripts/release-put.sh
// reads the feed in the bucket before it puts anything.

const root = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE = "beta/stillfail-station-linux-x64.tar.gz";
const feed = (build: unknown, commit = `commit-${build}`) => JSON.stringify({ version: `0.1.${build}`, build, commit });

/** A bucket in a directory behind a fake curl (Cloudflare's API) and a fake wrangler. FAKE_API=down: the API answers 503
 * to a read; FAKE_WRANGLER: `bucket` reads the same bucket, else the words it fails with. */
function fakeBucket(t: { after(fn: () => void): void }) {
  const tmp = mkdtempSync(join(tmpdir(), "release-station-feed-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), bucket = join(tmp, "bucket"), release = join(tmp, "release"), log = join(tmp, "puts.log");
  for (const dir of [bin, bucket]) mkdirSync(dir);
  const tool = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}`); chmodSync(join(bin, name), 0o755); };
  tool("curl", `out= upload= status= url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -w) shift; status=yes ;; https://*) url=$1 ;; esac
  shift
done
key=\${url#*/objects/}
obj="$FAKE_BUCKET/$key"
if [ -n "$upload" ]; then
  mkdir -p "$(dirname "$obj")"; cp "$upload" "$obj"; echo "$key" >> "$FAKE_LOG"; echo '{"success":true}'
elif [ -n "$status" ]; then
  [ "\${FAKE_API:-}" != down ] || { printf 503; exit 0; }
  [ -f "$obj" ] || { printf 404; exit 0; }
  cp "$obj" "$out"; printf 200
fi
`);
  // (pnpm exec wrangler r2 object get stillfail-releases/<key> --file <into> --remote)
  tool("pnpm", `[ "\${FAKE_WRANGLER:-}" = bucket ] || { echo "\${FAKE_WRANGLER:-fetch failed}" >&2; exit 1; }
obj="$FAKE_BUCKET/\${6#stillfail-releases/}"
[ -f "$obj" ] || { echo "X [ERROR] The specified key does not exist." >&2; exit 1; }
cp "$obj" "$8"
`);
  tool("sleep", "exit 0\n");
  const write = (dir: string, files: Record<string, string>) => {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
  };
  return {
    has: (files: Record<string, string>) => write(bucket, files),
    put: (files: Record<string, string>, env: Record<string, string> = {}, ...mode: string[]) => {
      rmSync(release, { recursive: true, force: true });
      write(release, files);
      return spawnSync("sh", [join(root, "scripts/release-put.sh"), ...mode, release], {
        cwd: root, encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
          STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, FAKE_LOG: log, ...env },
      });
    },
    object: (name: string) => (existsSync(join(bucket, name)) ? readFileSync(join(bucket, name), "utf8") : null),
    puts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

for (const FEED of ["station.json", "station-beta.json"]) {
  test(`${FEED}: a channel's first feed, a newer build and the same release again are put`, (t) => {
    const b = fakeBucket(t);
    // (99 to 100: by number, never as text)
    for (const build of [99, 100, 100]) {
      const r = b.put({ [PACKAGE]: `package ${build}`, [FEED]: feed(build) });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(b.object(FEED), feed(build));
    }
    assert.deepEqual(b.puts(), [PACKAGE, FEED, PACKAGE, FEED, PACKAGE, FEED]);
  });

  test(`${FEED}: an older build is refused before its packages are put`, (t) => {
    const b = fakeBucket(t);
    b.has({ [PACKAGE]: "package 100", [FEED]: feed(100) });
    for (const mode of [[], ["--feeds"]]) {
      const r = b.put({ [PACKAGE]: "package 99", [FEED]: feed(99) }, {}, ...mode);
      assert.equal(r.status, 2, r.stderr);
      assert.ok(r.stderr.includes(`${FEED} not put: build 99 is older than build 100`), r.stderr);
    }
    assert.deepEqual(b.puts(), [], "nothing put");
    assert.equal(b.object(PACKAGE), "package 100");
  });
}

test("the same build of another commit is refused", (t) => {
  const b = fakeBucket(t);
  b.has({ "station.json": feed(100, "a") });
  const r = b.put({ "station.json": feed(100, "b") });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /build 100 is out from commit a, and this one is from b/);
  assert.deepEqual(b.puts(), []);
});

test("the feed in the bucket not read: never put blind", (t) => {
  const b = fakeBucket(t);
  // (a put job installs no packages: pnpm's own "not found" is no answer about the key)
  for (const words of ["fetch failed", 'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "wrangler" not found', "The specified bucket does not exist."]) {
    const r = b.put({ [PACKAGE]: "package", "station-beta.json": feed(100) }, { FAKE_API: "down", FAKE_WRANGLER: words });
    assert.equal(r.status, 2, `${words}: ${r.stderr}`);
    assert.match(r.stderr, /could not read station-beta\.json in the bucket \(try 3\)/);
  }
  assert.deepEqual(b.puts(), []);
});

test("Cloudflare's API down: wrangler's answer decides", (t) => {
  const b = fakeBucket(t);
  const env = { FAKE_API: "down", FAKE_WRANGLER: "bucket" };
  assert.equal(b.put({ "station.json": feed(100) }, env).status, 0, "no such key: the first");
  assert.equal(b.put({ "station.json": feed(99) }, env).status, 2, "older");
  assert.equal(b.object("station.json"), feed(100));
});

test("a feed with no valid build is refused, the new one and the one in the bucket", (t) => {
  const bad = ["", "not json", "null", "{}", ...[0, -1, 1.5, "100", null].map((n) => feed(n))];
  const b = fakeBucket(t);
  for (const body of bad) {
    const r = b.put({ "station.json": body });
    assert.equal(r.status, 2, `new ${body}: ${r.stderr}`);
    assert.match(r.stderr, /station\.json not put: the new feed (is not JSON|says no build)/);
  }
  for (const body of bad) {
    b.has({ "station.json": body });
    const r = b.put({ "station.json": feed(100) });
    assert.equal(r.status, 2, `there ${body}: ${r.stderr}`);
    assert.match(r.stderr, /station\.json not put: the feed in the bucket (is not JSON|says no build)/);
  }
  assert.deepEqual(b.puts(), []);
});
