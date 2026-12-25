// What macOS names the station's launchd service by (the file it starts): the product's, on a Mac made up on the
// machine the test runs on (test/_install-helpers.ts), its launchctl knowing what is loaded and its osascript what a
// person turned off in 登录项与扩展.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { installScript } from "../src/install.ts";
import { cli, machine, running, stopFixture } from "./_install-helpers.ts";

const MONOID = "https://app.monoid.build";
const SAID_BY_LAUNCHD = ["launchctl bootout", "launchctl bootstrap", "launchctl enable"];

/** The installer of a release from before the services were named: the same, naming none. */
function before(origin: string): string {
  const now = installScript(origin);
  const old = now.replace(/^\[ "\$product" = stillfail \] \|\| launch_name=.*$/m, ":");
  assert.notEqual(old, now);
  return old;
}

/** A Mac with a release that holds a rescue, and a launchctl that keeps what is loaded, by label. */
function mac(folder = ".monoid") {
  const m = machine("mac");
  const release = join(m.root, "release", "stillfail");
  mkdirSync(join(release, "rescue"), { recursive: true });
  writeFileSync(join(release, "rescue", "stillfail-rescue"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const pack = (version: string) => {
    writeFileSync(join(release, "VERSION"), `${version}\n`);
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
  };
  pack("one");
  const loaded = join(m.root, "loaded");
  mkdirSync(loaded);
  writeFileSync(
    join(m.root, "stub", "launchctl"),
    `#!/bin/sh
echo "launchctl $*" >> "$HOME/said"
case "$1" in
  print) [ -e "${loaded}/\${2##*/}" ] ;;
  bootout) rm -f "${loaded}/\${2##*/}" ;;
  bootstrap) l=\${3##*/}; : > "${loaded}/\${l%.plist}" ;;
esac
`,
    { mode: 0o755 },
  );
  const off = join(m.root, "off");
  writeFileSync(join(m.root, "stub", "osascript"), `#!/bin/sh\nfor plist; do :; done\n[ -f "$plist" ] || { echo 0; exit; }\nif [ -e "${off}" ]; then echo 2; else echo 1; fi\n`, { mode: 0o755 });
  writeFileSync(join(m.root, "stub", "sync"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const data = join(m.home, folder);
  const plists = join(m.home, "Library", "LaunchAgents");
  const plist = (what: "station" | "rescue", reverse = "build.monoid") => join(plists, `${reverse}.${what}.plist`);
  const read = (what: "station" | "rescue", reverse?: string) =>
    JSON.parse(execFileSync("python3", ["-c", "import json, plistlib, sys; print(json.dumps(plistlib.load(open(sys.argv[1], 'rb'))))", plist(what, reverse)], { encoding: "utf8" }));
  const install = (installer: string, args: string[] = [], env: Record<string, string> = {}) => {
    rmSync(join(m.home, "said"), { force: true });
    const done = m.run(args, { STILLFAIL_DATA: data, ...env }, installer);
    assert.equal(done.status, 0, done.out);
    return done;
  };
  /** Handed over to: a station running, as its own update finds it. */
  const update = (installer: string, version: string, took = true) => {
    pack(version);
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), "{}");
    const pid = running(m, data, took);
    try {
      rmSync(join(m.home, "said"), { force: true });
      return m.run([], { STILLFAIL_DATA: data }, installer);
    } finally {
      stopFixture(pid);
    }
  };
  return { m, data, plists, plist, read, install, update, pack, loaded, off, named: join(data, "service", "monoid"), old: join(data, "app", "bin", "stillfail"), rescue: join(data, "rescue", "bin", "current", "stillfail-rescue") };
}

const quiet = (said: string) => assert.ok(!SAID_BY_LAUNCHD.some((word) => said.includes(word)), said);

test("a new monoid station's service is named monoid, whatever its folder is called", () => {
  for (const folder of [".monoid", "数据 盘/it's & <mine>"]) {
    const s = mac(folder);
    try {
      s.install(installScript(MONOID), ["tok"]);
      assert.deepEqual(s.read("station").ProgramArguments, [s.named, "start"]);
      assert.deepEqual(s.read("rescue").ProgramArguments, [s.rescue, "run", "--data", s.data]);
      // Run as launchd runs it, the release's command gets the path, arguments, environment, pid and exit code it got.
      writeFileSync(s.old, '#!/bin/sh\necho "$$|$0|$*|$STILLFAIL_DATA|$(env | grep -v "^_=" | sort | tr "\\n" ",")"\nexit 7\n', { mode: 0o755 });
      const by = (program: string) => execFileSync("sh", ["-c", '"$@" & p=$!; s=0; wait $p || s=$?; echo "$p|$s"', "sh", program, "start", "a b"], { env: { STILLFAIL_DATA: s.data, PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, encoding: "utf8" }).trim().split("\n");
      const [told, ended] = by(s.named) as [string, string];
      const [pid, code] = ended.split("|");
      assert.equal(code, "7");
      assert.ok(told.startsWith(`${pid}|${s.old}|start a b|${s.data}|`), told);
      assert.equal(told.replace(/^\d+/, ""), by(s.old)[0]!.replace(/^\d+/, ""));
    } finally {
      s.m.done();
    }
  }
});

test("still.fail's services stay as they were, byte for byte", () => {
  const s = mac(".stillfail");
  try {
    const all = () => ["station", "rescue"].map((what) => readFileSync(s.plist(what as "station", "fail.still"), "utf8"));
    s.install(before("https://app.still.fail"), ["tok"]);
    const was = all();
    s.install(installScript("https://app.still.fail"), ["tok"]);
    assert.deepEqual(all(), was);
    const done = s.update(installScript("https://app.still.fail"), "two");
    assert.equal(done.status, 0, done.out);
    assert.deepEqual(all(), was);
    quiet(done.said);
    assert.ok(!existsSync(join(s.data, "service")));
  } finally {
    s.m.done();
  }
});

test("a running station is named as it is updated, not restarted, its PATH kept, and once", () => {
  const s = mac(".stillfail");
  try {
    // Come from still.fail: its folder and labels are still.fail's, its app and its cloud monoid's.
    s.install(before(MONOID), ["tok"], { PATH: `${join(s.m.root, "stub")}:/opt/own:/usr/bin:/bin:/usr/sbin:/sbin` });
    const was = s.read("station", "fail.still");
    assert.equal(was.ProgramArguments[0], s.old);
    const first = s.update(installScript(MONOID), "two");
    assert.equal(first.status, 0, first.out);
    quiet(first.said);
    assert.deepEqual(s.read("station", "fail.still"), { ...was, ProgramArguments: [s.named, "start"] });
    assert.equal(s.read("rescue", "fail.still").ProgramArguments[0], s.rescue);
    // Again, on that release and on another: the files are not written, so macOS has nothing new to say.
    const inodes = () => [s.plist("station", "fail.still"), s.plist("rescue", "fail.still"), s.named].map((file) => lstatSync(file).ino);
    const kept = inodes();
    for (const version of ["two", "three"]) {
      const again = s.update(installScript(MONOID), version);
      assert.equal(again.status, 0, again.out);
      quiet(again.said);
      assert.deepEqual(inodes(), kept, version);
    }
    assert.deepEqual(readdirSync(s.plists).sort(), ["fail.still.rescue.plist", "fail.still.station.plist"]);
  } finally {
    s.m.done();
  }
});

test("one already on this release is named too", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    const done = s.update(installScript(MONOID), "one");
    assert.equal(done.status, 0, done.out);
    quiet(done.said);
    assert.equal(s.read("station").ProgramArguments[0], s.named);
  } finally {
    s.m.done();
  }
});

test("a handover that failed names nothing", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    const was = readFileSync(s.plist("station"), "utf8");
    assert.equal(s.update(installScript(MONOID), "two", false).status, 1);
    assert.equal(readFileSync(s.plist("station"), "utf8"), was);
  } finally {
    s.m.done();
  }
});

test("back to a release from before and up again: one service each time, and it starts", () => {
  const s = mac();
  try {
    s.install(installScript(MONOID), ["tok"]);
    for (const [installer, program] of [
      [before(MONOID), s.old],
      [installScript(MONOID), s.named],
      [before(MONOID), s.old],
      [installScript(MONOID), s.named],
    ] as const) {
      s.install(installer, ["tok"]);
      assert.equal(s.read("station").ProgramArguments[0], program);
      assert.equal(s.read("rescue").ProgramArguments[0], s.rescue);
      execFileSync("test", ["-x", program]);
      assert.deepEqual(readdirSync(s.plists).sort(), ["build.monoid.rescue.plist", "build.monoid.station.plist"]);
      assert.deepEqual(readdirSync(s.loaded).sort(), ["build.monoid.rescue", "build.monoid.station"]);
    }
  } finally {
    s.m.done();
  }
});

test("one a person turned off keeps the name it has: macOS would allow a new one unasked", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    writeFileSync(s.off, "");
    // Stopped by that, and installed again by hand; then running, updated by itself.
    rmSync(join(s.loaded, "build.monoid.station"));
    s.pack("two");
    s.install(installScript(MONOID), ["tok"]);
    assert.equal(s.read("station").ProgramArguments[0], s.old);
    assert.equal(s.update(installScript(MONOID), "three").status, 0);
    assert.equal(s.read("station").ProgramArguments[0], s.old);
    // Turned on again, the next update names it.
    rmSync(s.off);
    assert.equal(s.update(installScript(MONOID), "four").status, 0);
    assert.equal(s.read("station").ProgramArguments[0], s.named);
  } finally {
    s.m.done();
  }
});

test("where the script cannot be written the service stays as it was, and starts; the next update names it", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    const was = readFileSync(s.plist("station"), "utf8");
    // A full disk: nothing of the script gets there.
    const cp = join(s.m.root, "stub", "cp");
    writeFileSync(cp, '#!/bin/sh\nfor to; do :; done\ncase "$to" in */service/*) : > "$to"; exit 1 ;; esac\nexec /bin/cp "$@"\n', { mode: 0o755 });
    assert.equal(s.update(installScript(MONOID), "two").status, 0);
    assert.equal(readFileSync(s.plist("station"), "utf8"), was);
    // Restarted rather than handed over to, the same.
    s.install(installScript(MONOID), ["tok"]);
    assert.equal(s.read("station").ProgramArguments[0], s.old);
    // The plist itself: the one before stays whole, nothing left beside it.
    writeFileSync(cp, '#!/bin/sh\nfor to; do :; done\ncase "$to" in */LaunchAgents/*) echo "<plist" > "$to"; exit 0 ;; esac\nexec /bin/cp "$@"\n', { mode: 0o755 });
    const whole = readFileSync(s.plist("station"), "utf8");
    assert.equal(s.update(installScript(MONOID), "three").status, 0);
    assert.equal(readFileSync(s.plist("station"), "utf8"), whole);
    assert.deepEqual(readdirSync(s.plists).sort(), ["build.monoid.rescue.plist", "build.monoid.station.plist"]);
    assert.deepEqual(readdirSync(join(s.data, "service")).filter((name) => name.startsWith(".")), []);
    rmSync(cp);
    // One cut short or not to be run is made anew before a plist says it.
    writeFileSync(s.named, "");
    chmodSync(s.named, 0o644);
    assert.equal(s.update(installScript(MONOID), "four").status, 0);
    assert.equal(s.read("station").ProgramArguments[0], s.named);
    assert.equal(statSync(s.named).mode & 0o111, 0o111);
    assert.match(readFileSync(s.named, "utf8"), /^exec /m);
  } finally {
    s.m.done();
  }
});

/** A disk that takes nothing more where `at` (a shell pattern) is: a copy there is cut short, and says so. */
const full = (s: ReturnType<typeof mac>, at: string) => {
  const cp = join(s.m.root, "stub", "cp");
  writeFileSync(cp, `#!/bin/sh\nfor to; do :; done\ncase "$to" in ${at}) : > "$to"; exit 1 ;; esac\nexec /bin/cp "$@"\n`, { mode: 0o755 });
  return () => rmSync(cp);
};

test("one named already whose script is lost and cannot be written goes back to the old name only where it is allowed", () => {
  const s = mac();
  try {
    s.install(installScript(MONOID), ["tok"]);
    const was = readFileSync(s.plist("station"), "utf8");
    rmSync(s.named);
    full(s, "*/service/*");
    // Turned off: the old name would be a new one to macOS, and allowed. Installed again or updated, the plist stays.
    writeFileSync(s.off, "");
    s.pack("two");
    const failed = s.m.run(["tok"], { STILLFAIL_DATA: s.data }, installScript(MONOID));
    assert.equal(failed.status, 1, failed.out);
    assert.equal(readFileSync(s.plist("station"), "utf8"), was);
    assert.equal(readFileSync(join(s.data, "app", "VERSION"), "utf8"), "one\n");
    assert.equal(s.update(installScript(MONOID), "three").status, 0);
    assert.equal(readFileSync(s.plist("station"), "utf8"), was);
    // Allowed: it starts by the release's own command.
    rmSync(s.off);
    s.pack("four");
    s.install(installScript(MONOID), ["tok"]);
    assert.equal(s.read("station").ProgramArguments[0], s.old);
  } finally {
    s.m.done();
  }
});

test("a plist that is a link is replaced whole where it is kept, and stays a link", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    const kept = join(s.m.home, "dot files");
    mkdirSync(kept);
    renameSync(s.plist("station"), join(kept, "real.plist"));
    // A link to a link, each said from where it is.
    symlinkSync("real.plist", join(kept, "station.plist"));
    symlinkSync("../../dot files/station.plist", s.plist("station"));
    const was = readFileSync(join(kept, "real.plist"), "utf8");
    const freed = full(s, "*/'dot files'/*|*/LaunchAgents/*");
    assert.equal(s.update(installScript(MONOID), "two").status, 0);
    assert.equal(readFileSync(join(kept, "real.plist"), "utf8"), was);
    freed();
    assert.equal(s.update(installScript(MONOID), "three").status, 0);
    assert.equal(s.read("station").ProgramArguments[0], s.named);
    for (const link of [s.plist("station"), join(kept, "station.plist")]) assert.ok(lstatSync(link).isSymbolicLink(), link);
    assert.ok(lstatSync(join(kept, "real.plist")).isFile());
    assert.deepEqual(readdirSync(kept).sort(), ["real.plist", "station.plist"]);
  } finally {
    s.m.done();
  }
});

test("a plist that says it already is not written: a full disk does not make a station put back one that is not", () => {
  const s = mac();
  try {
    s.install(installScript(MONOID), ["tok"]);
    const { ino } = lstatSync(s.plist("station"));
    full(s, "*/LaunchAgents/*");
    s.pack("two");
    s.install(installScript(MONOID), ["tok"]);
    assert.equal(lstatSync(s.plist("station")).ino, ino);
    // Another definition (its PATH) cannot be written: the release before is back, and started.
    s.pack("three");
    const failed = s.m.run(["tok"], { STILLFAIL_DATA: s.data, PATH: `${join(s.m.root, "stub")}:/opt/own:/usr/bin:/bin:/usr/sbin:/sbin` }, installScript(MONOID));
    assert.equal(failed.status, 1, failed.out);
    assert.ok(!failed.out.includes(`${s.data}/app`), failed.out);
    assert.equal(readFileSync(join(s.data, "app", "VERSION"), "utf8"), "two\n");
    assert.equal(lstatSync(s.plist("station")).ino, ino);
    assert.ok(existsSync(join(s.loaded, "build.monoid.station")));
  } finally {
    s.m.done();
  }
});

test("a directory where the script is to be is no script: the service keeps the name it has", () => {
  const s = mac();
  try {
    s.install(before(MONOID), ["tok"]);
    mkdirSync(s.named, { recursive: true });
    for (const version of ["two", "three"]) {
      assert.equal(s.update(installScript(MONOID), version).status, 0);
      assert.equal(s.read("station").ProgramArguments[0], s.old);
      assert.deepEqual(readdirSync(s.named), []);
    }
    s.install(installScript(MONOID), ["tok"]);
    assert.equal(s.read("station").ProgramArguments[0], s.old);
    assert.deepEqual(readdirSync(join(s.data, "service")), ["monoid"]);
  } finally {
    s.m.done();
  }
});

test("uninstall takes the script away with the service", async () => {
  const s = mac();
  try {
    s.install(installScript(MONOID), ["tok"]);
    writeFileSync(s.old, readFileSync(join(import.meta.dirname, "..", "..", "bin", "stillfail")), { mode: 0o755 });
    const done = await cli(s.m, join(s.m.home, ".local", "bin", "monoid"), ["uninstall"]);
    assert.equal(done.status, 0, done.out);
    assert.deepEqual(readdirSync(s.plists), []);
    assert.ok(!existsSync(join(s.data, "service")));
    assert.ok(existsSync(join(s.data, "uninstalled")));
  } finally {
    s.m.done();
  }
});
