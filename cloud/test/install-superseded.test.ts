// One update's installer still downloading when another took its place: what it finds once it has the lock.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bundledInstallScript } from "../src/install.ts";
import { machine, sha256Of } from "./_install-helpers.ts";

/**
 * A `machine()` with release `was` installed and two more on its feed, each carrying the bundled installer. `during` is
 * shell run once, as the late update's release is being downloaded: the order the two take is the test's, no clock's.
 */
function overlapping(during: (paths: { started: string; newer: string }) => string, installer = bundledInstallScript("zh")) {
  const m = machine();
  const data = join(m.home, ".stillfail");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(join(data, "run"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
  const pack = (name: string, own?: string) => {
    const release = join(m.root, `release-${name}`, "stillfail");
    mkdirSync(join(release, "bin"), { recursive: true });
    writeFileSync(join(release, "bin", "stillfail"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(release, "VERSION"), `${name}\n`);
    if (own !== undefined) writeFileSync(join(release, "bin", "install.zh.sh"), own);
    const archive = join(m.root, `${name}.tar.gz`);
    execFileSync("tar", ["-czf", archive, "-C", join(m.root, `release-${name}`), "stillfail"]);
    return archive;
  };
  const late = pack("late", installer);
  const newer = pack("newer", bundledInstallScript("zh"));
  const script = join(m.root, "station-installer.sh");
  writeFileSync(script, bundledInstallScript("zh"));
  const started = join(data, "run", "update.started");
  const env = { STILLFAIL_ORIGIN: "https://releases.test", STILLFAIL_INSTALL_LANG: "zh" };
  const update = (run: string) => `STILLFAIL_UPDATE_RUN=${run} STILLFAIL_RELEASE_SHA256=${sha256Of(newer)} sh "${script}"`;
  const once = join(m.root, "overlapped");
  writeFileSync(
    join(m.root, "stub", "curl"),
    `#!/bin/sh
from="${late}"
[ "$STILLFAIL_RELEASE_SHA256" != ${sha256Of(newer)} ] || from="${newer}"
if [ "$from" = "${late}" ] && mkdir "${once}" 2>/dev/null; then
  ( unset STILLFAIL_UPDATE_RUN STILLFAIL_UPDATE_BASE
${during({ started, newer: update("2") })}
  ) >&2
fi
while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "$from" "$2"; shift; done
`,
    { mode: 0o755 },
  );
  // Says whether what the installer starts would have the update's name.
  writeFileSync(join(m.root, "stub", "launchctl"), '#!/bin/sh\necho "launchctl $1 run=${STILLFAIL_UPDATE_RUN-none}" >> "$HOME/said"\n[ "$1" != print ]\n', { mode: 0o755 });
  // The release installed before either.
  mkdirSync(join(data, "app", "bin"), { recursive: true });
  writeFileSync(join(data, "app", "VERSION"), "was\n");
  const begin = (run: string) => writeFileSync(started, JSON.stringify({ at: Number(run), from: "was", bootId: null, to: "late", run }));
  const go = (given: Record<string, string>) => m.run([], { ...env, STILLFAIL_RELEASE_SHA256: sha256Of(late), ...given }, bundledInstallScript("zh"));
  const version = () => readFileSync(join(data, "app", "VERSION"), "utf8").trim();
  return { m, data, started, begin, go, version };
}

const say = (started: string, run: string) => `printf '{"at":${run},"from":"was","bootId":null,"to":"newer","run":"${run}"}' > "${started}"`;

test("an update's installer that ends its download after a newer update was installed leaves that one in", () => {
  const o = overlapping(({ started, newer }) => `${say(started, "2")}\n${newer} || exit 1\ncat "$HOME/.stillfail/run/update.step" > "$HOME/step-of-2"\nls -di "$HOME/.stillfail/app" > "$HOME/app-of-2"`);
  try {
    o.begin("1");
    const late = o.go({ STILLFAIL_UPDATE_RUN: "1" });
    assert.ok(existsSync(join(o.m.home, "app-of-2")), late.out);
    assert.equal(o.version(), "newer", "the late installer put its older release back over the newer one");
    assert.equal(late.status, 0, late.out);
    assert.equal(String(statSync(join(o.data, "app")).ino), readFileSync(join(o.m.home, "app-of-2"), "utf8").trim().split(" ")[0], "the app itself not touched");
    assert.equal(readFileSync(join(o.data, "run", "update.step"), "utf8"), readFileSync(join(o.m.home, "step-of-2"), "utf8"), "the newer update's step not written over");
    assert.ok(!existsSync(join(o.data, "run", "install.lock")), "and the lock let go");
  } finally {
    o.m.done();
  }
});

test("an update's installer stands down for a newer update under way, not installed yet, writing nothing of its", () => {
  const o = overlapping(({ started }) => `${say(started, "2")}\necho drain > "$HOME/.stillfail/run/update.step"`);
  try {
    o.begin("1");
    const late = o.go({ STILLFAIL_UPDATE_RUN: "1" });
    assert.equal(late.status, 0, late.out);
    assert.equal(o.version(), "was");
    assert.equal(readFileSync(join(o.data, "run", "update.step"), "utf8"), "drain\n");
  } finally {
    o.m.done();
  }
});

test("an update's installer stands down for a release a person installed meanwhile", () => {
  // The person's own run names no update: it installs, though the station's is the one under way.
  const o = overlapping(({ newer }) => newer.replace("STILLFAIL_UPDATE_RUN=2 ", ""));
  try {
    o.begin("1");
    const late = o.go({ STILLFAIL_UPDATE_RUN: "1" });
    assert.equal(late.status, 0, late.out);
    assert.equal(o.version(), "newer");
    assert.equal(readFileSync(join(o.data, "run", "update.step"), "utf8"), "superseded\n", "said to the station that follows it");
  } finally {
    o.m.done();
  }
});

test("an update's installer handed on to a release's own from before it looked stands down first", () => {
  const before = readFileSync(join(import.meta.dirname, "install-17902afdac.zh.sh"), "utf8");
  assert.ok(!before.includes("STILLFAIL_UPDATE_RUN"));
  const o = overlapping(({ started, newer }) => `${say(started, "2")}\n${newer}`, before);
  try {
    o.begin("1");
    const late = o.go({ STILLFAIL_UPDATE_RUN: "1" });
    assert.equal(late.status, 0, late.out);
    assert.equal(o.version(), "newer");
  } finally {
    o.m.done();
  }
});

test("an update's installer installs where nothing took its place, given up on by its station or not, and leaves its name to nothing it starts", () => {
  for (const during of [":", 'rm -f "$HOME/.stillfail/run/update.started"']) {
    const o = overlapping(() => during);
    try {
      o.begin("1");
      const late = o.go({ STILLFAIL_UPDATE_RUN: "1" });
      assert.equal(late.status, 0, late.out);
      assert.equal(o.version(), "late");
      assert.match(late.said, /launchctl bootstrap run=none/);
      assert.doesNotMatch(late.said, /run=1/);
    } finally {
      o.m.done();
    }
  }
});

test("an installer no update names, a person's own or a station's from before, installs whatever ran meanwhile", () => {
  const o = overlapping(({ started, newer }) => `${say(started, "2")}\n${newer}`);
  try {
    const late = o.go({});
    assert.equal(late.status, 0, late.out);
    assert.equal(o.version(), "late");
  } finally {
    o.m.done();
  }
});
