// Two installers on one machine, one of them waiting for a person: whoever waits for a code or a yes holds nothing, so
// the other installs at once. A made-up machine (_install-helpers.ts); its release's `station enroll` answers as the
// test says, by the code it is given.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { installScript } from "../src/install.ts";
import { machine, running } from "./_install-helpers.ts";

const os = process.platform === "darwin" ? "mac" : "linux";
const script = installScript("https://ember.test", "stable", "en");
const ASKS = /Enter the 6-character code/;
const WAITS = /Another installer \(pid \d+\) is at work/;

/** A terminal of its own for a command: over once that ends (python3's own spawn waits for the keys to end too, on macOS). */
const TERMINAL = `
import os, pty, sys
def says(fd):
    said = os.read(fd, 4096)
    if not said: raise OSError
    return said
sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:], says)))`;

/**
 * A machine with no station yet. Its `station enroll`: OVER42 is over (exit 3); ASK234 waits for the test's word
 * (`answer`), as it does for the yes in the app; NO2345 is refused (4); any other joins. `held` has the one that starts the service wait
 * for `letGo`, under the installer's lock. `noWaits` has an installer that sleeps (it waits for another) end there.
 */
function twoAt(context: TestContext) {
  const m = machine(os);
  const stub = join(m.root, "stub");
  const file = join(m.root, "install.sh");
  writeFileSync(file, script.replaceAll("/etc/systemd/system", m.sysEtc).replaceAll("/run/systemd/system", m.sysRun).replaceAll("/usr/lib/systemd/system", m.sysLib));
  const fifo = (name: string) => (execFileSync("mkfifo", [join(m.root, name)]), join(m.root, name));
  const [answer, go] = [fifo("answer"), fifo("go")];
  writeFileSync(
    join(m.root, "release", "stillfail", "bin", "stillfail"),
    `#!/bin/sh
echo "enroll $4 by $PPID" >> "$HOME/said"
case "$4" in
  OVER42) exit 3 ;;
  NO2345) exit 4 ;;
  ASK234) echo "confirm in the app"; read -r said < "${answer}"; [ "$said" = yes ] || exit 4 ;;
esac
mkdir -p "$STILLFAIL_DATA/mesh"
printf '{"workspace":"w1"}' > "$STILLFAIL_DATA/mesh/cloud.json"
`,
    { mode: 0o755 },
  );
  execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", join(m.root, "release"), "stillfail"]);
  const service = os === "mac" ? "launchctl" : "systemctl";
  const starts = os === "mac" ? "bootstrap*station.plist" : "restart*station.service";
  writeFileSync(
    join(stub, service),
    `#!/bin/sh
echo "${service} $*" >> "$HOME/said"
[ "$1" = print ] && exit 1
case "$*" in *${starts}) if [ -f "$HOME/hold" ]; then rm "$HOME/hold"; echo "holding the lock"; read -r said < "${go}"; fi ;; esac
exit 0
`,
    { mode: 0o755 },
  );
  const env = { HOME: m.home, PATH: `${stub}:/usr/bin:/bin:/usr/sbin:/sbin`, STILLFAIL_START_WAIT: "0" } as unknown as NodeJS.ProcessEnv;
  const under: (() => void)[] = [];
  context.after(() => { for (const end of under) end(); m.done(); });
  /** An installer in a terminal of its own; `closed` closes that terminal's window. */
  const at = (code: string) => {
    // (python3's own terminal: macOS's script takes no pipe of Node's for its keys)
    const child = spawn("/usr/bin/python3", ["-c", TERMINAL, "sh", file, code], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let heard = () => {};
    let ended = false;
    const hears = (d: Buffer) => { out += d; heard(); };
    child.stdout.on("data", hears);
    child.stderr.on("data", hears);
    const end = new Promise<number | null>((r) => child.on("close", (c) => { ended = true; heard(); r(c); }));
    under.push(() => { if (!ended) child.kill("SIGKILL"); });
    return {
      out: () => out,
      end,
      types: (line: string) => child.stdin.write(`${line}\n`),
      closed: () => { child.kill("SIGKILL"); return end; },
      says: (what: RegExp) => new Promise<void>((resolve, reject) => {
        heard = () => {
          if (what.test(out)) resolve();
          else if (ended) reject(new Error(`ended without saying ${what}: ${out}`));
        };
        heard();
      }),
    };
  };
  const said = () => (existsSync(join(m.home, "said")) ? readFileSync(join(m.home, "said"), "utf8") : "");
  const data = join(m.home, ".stillfail");
  /** One whole station: the release in place, joined, started, nothing of an installer's left. */
  const whole = () => {
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "new\n");
    assert.ok(existsSync(join(data, "app", "bin", "stillfail")));
    assert.ok(existsSync(join(data, "mesh", "cloud.json")));
    assert.deepEqual(readdirSync(data).filter((n) => /^app\.|^joining\./.test(n)), []);
    assert.ok(!existsSync(join(data, "run", "install.lock")), "the lock is let go of");
    assert.match(said(), new RegExp(`${service} .*${starts.replaceAll("*", ".*")}`));
  };
  return {
    m, data, at, said, whole, stub,
    noWaits: () => writeFileSync(join(stub, "sleep"), '#!/bin/sh\necho "waits for another"\nkill "$PPID"\n', { mode: 0o755 }),
    waits: () => rmSync(join(stub, "sleep")),
    hold: () => writeFileSync(join(m.home, "hold"), ""),
    answer: (word: string) => writeFileSync(answer, `${word}\n`),
    letGo: () => writeFileSync(go, "go\n"),
  };
}

test("an installer asking for another code holds up no other, and once given one leaves one whole station", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  t.noWaits();
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  assert.doesNotMatch(second.out(), WAITS);
  t.whole();
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("one given its code after another put its own release in leaves that one in place, joined", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  // The other's was a later release, and its station runs.
  writeFileSync(join(t.data, "app", "VERSION"), "later\n");
  const pid = running(t.m, t.data, true);
  at.after(() => process.kill(pid, "SIGKILL"));
  const before = t.said();
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  assert.match(t.said().slice(before.length), /^enroll K7M4X3 by \d+\n/);
  assert.equal(readFileSync(join(t.data, "app", "VERSION"), "utf8"), "later\n", "never written over by what was downloaded before it");
  assert.doesNotThrow(() => process.kill(pid, 0), "runs on");
});

test("an installer waiting for a yes in the app holds up no other", async (at) => {
  const t = twoAt(at);
  const first = t.at("ASK234");
  await first.says(/confirm in the app/);
  t.noWaits();
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  t.whole();
  t.answer("yes");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("an installer whose window was closed holds up no other", async (at) => {
  const t = twoAt(at);
  for (const [code, says] of [["OVER42", ASKS], ["ASK234", /confirm in the app/]] as const) {
    const first = t.at(code);
    await first.says(says);
    await first.closed();
    const second = t.at("K7M4X2");
    assert.equal(await second.end, 0, second.out());
    assert.doesNotMatch(second.out(), WAITS);
    t.whole();
  }
});

test("while one puts the station in place, one given its code meanwhile says it waits, touches nothing and then goes on", async (at) => {
  const t = twoAt(at);
  const first = t.at("OVER42");
  await first.says(ASKS);
  t.hold();
  t.noWaits();
  const second = t.at("K7M4X2");
  await second.says(/holding the lock/);
  const holder = readFileSync(join(t.data, "run", "install.lock", "pid"), "utf8").trim();
  const before = t.said();
  t.waits();
  first.types("K7M4X3");
  await first.says(WAITS);
  assert.ok(first.out().includes(`(pid ${holder})`), first.out());
  // Its own joining alone: no service, no release touched, and the lock still the holder's.
  assert.match(t.said().slice(before.length), /^enroll K7M4X3 by \d+\n$/);
  assert.equal(readFileSync(join(t.data, "run", "install.lock", "pid"), "utf8").trim(), holder);
  t.letGo();
  assert.equal(await second.end, 0, second.out());
  assert.equal(await first.end, 0, first.out());
  assert.equal(first.out().match(new RegExp(WAITS, "g"))!.length, 1, "said once");
  t.whole();
});

test("a machine whose code was refused is left as it was", async (at) => {
  const t = twoAt(at);
  const first = t.at("NO2345");
  assert.notEqual(await first.end, 0, first.out());
  assert.ok(!existsSync(join(t.data, "app")) && !existsSync(join(t.data, "run", "install.lock")), first.out());
  assert.doesNotMatch(t.said(), /launchctl|systemctl .*(stop|start|enable)/);
});

test("a run directory that cannot be written ends the install and says whose it is, never a wait", { skip: process.getuid?.() === 0 && "root writes anywhere" }, async (at) => {
  const t = twoAt(at);
  const run = join(t.data, "run");
  mkdirSync(run, { recursive: true });
  chmodSync(run, 0o555);
  t.noWaits();
  const only = t.at("K7M4X2");
  assert.equal(await only.end, 1, only.out());
  assert.match(only.out(), /Can't write to .*\/\.stillfail\/run: it belongs to /);
  assert.doesNotMatch(t.said(), /enroll/, "said before anything is joined");
});

test("a lock that cannot be made says why, and one let go of between two looks is no such thing", async (at) => {
  const t = twoAt(at);
  const mkdir = (body: string) => writeFileSync(join(t.stub, "mkdir"), `#!/bin/sh\ncase "$*" in *install.lock) ${body} ;; esac\nexec /bin/mkdir "$@"\n`, { mode: 0o755 });
  t.noWaits();
  mkdir('echo "mkdir: $1: No space left on device" >&2; exit 1');
  const full = t.at("K7M4X2");
  assert.equal(await full.end, 1, full.out());
  assert.match(full.out(), /can't make or clear the install lock in .*No space left on device/);
  // Held as this one asked, gone as it looked.
  mkdir('if [ ! -f "$HOME/seen" ]; then : > "$HOME/seen"; echo "mkdir: $1: File exists" >&2; exit 1; fi');
  const next = t.at("K7M4X2");
  assert.equal(await next.end, 0, next.out());
  assert.doesNotMatch(next.out(), /install lock/);
  t.whole();
});

test("a Node made ready while a person is asked goes among the kept ones under the lock alone, never over another's", async (at) => {
  const t = twoAt(at);
  writeFileSync(join(t.m.root, "release", "stillfail", "NODE_VERSION"), "1.2.3\n");
  execFileSync("tar", ["-czf", join(t.m.root, "release.tar.gz"), "-C", join(t.m.root, "release"), "stillfail"]);
  writeFileSync(join(t.stub, "node"), "#!/bin/sh\necho v1.2.3\n", { mode: 0o755 });
  const kept = () => readdirSync(join(t.data, "node")).filter((n) => n.startsWith("v"));
  const first = t.at("OVER42");
  await first.says(ASKS);
  assert.deepEqual(kept(), []);
  // (one that was cut off)
  const gone = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(join(t.data, "node", `.part-v1.2.3.${gone}`));
  const second = t.at("K7M4X2");
  assert.equal(await second.end, 0, second.out());
  assert.deepEqual(kept(), ["v1.2.3"]);
  assert.equal(readdirSync(join(t.data, "node")).length, 2, "the first one's own is left to it");
  const inode = statSync(join(t.data, "node", "v1.2.3")).ino;
  first.types("K7M4X3");
  assert.equal(await first.end, 0, first.out());
  assert.deepEqual(readdirSync(join(t.data, "node")), ["v1.2.3"]);
  assert.equal(statSync(join(t.data, "node", "v1.2.3")).ino, inode);
  t.whole();
});

test("what an installer cut off left behind, not this user's to remove, ends no install", { skip: process.getuid?.() === 0 && "root removes anything" }, async (at) => {
  const t = twoAt(at);
  // (a temporary directory whose mount runs no programs: the release joins from a copy beside the data)
  writeFileSync(join(t.stub, "chmod"), '#!/bin/sh\ncase "$*" in *can-run) exit 0 ;; esac\nexec /bin/chmod "$@"\n', { mode: 0o755 });
  const gone = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const left = join(t.data, `joining.${gone}`);
  mkdirSync(join(left, "bin"), { recursive: true });
  writeFileSync(join(left, "bin", "stillfail"), "");
  chmodSync(join(left, "bin"), 0o555);
  const only = t.at("K7M4X2");
  assert.equal(await only.end, 0, only.out());
  assert.ok(existsSync(join(left, "bin", "stillfail")));
  chmodSync(join(left, "bin"), 0o755);
  rmSync(left, { recursive: true });
  t.whole();
});
