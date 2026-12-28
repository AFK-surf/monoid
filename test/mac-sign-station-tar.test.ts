// The station a Mac app carries, signed again for Apple's notary (pion/app/scripts/mac-sign-station-tar.sh), and how the
// station's own release signs it (.github/sign-station.sh): over Mach-O headers made here and a stand-in codesign, which
// keeps a file's signature as `SIG ` lines at its end, what `codesign -dvvv` says of it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

const root = join(import.meta.dirname, "..");
const IDENTITY = "Developer ID Application: Example, Inc. (ABCDE12345)";
const HELPER = "station/still.fail Helper.app";
const MICROPHONE = join(root, "station/native/helper/entitlements.plist");
const MACOS = 1, IOS_SIMULATOR = 7;
const LC_BUILD_VERSION = 0x32, LC_VERSION_MIN_MACOSX = 0x24, LC_VERSION_MIN_IPHONEOS = 0x25;
const skip = process.platform === "win32";

/// A 64-bit arm64 executable's header with one load command that says its platform.
function machO(platform: number, cmd = LC_BUILD_VERSION): Buffer {
  const command = Buffer.alloc(cmd === LC_BUILD_VERSION ? 24 : 16);
  command.writeUInt32LE(cmd, 0);
  command.writeUInt32LE(command.length, 4);
  command.writeUInt32LE(cmd === LC_BUILD_VERSION ? platform : 12 << 16, 8);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  header.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  header.writeUInt32LE(2, 12); // MH_EXECUTE
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(command.length, 20);
  return Buffer.concat([header, command, Buffer.from("\n")]);
}

/// A universal file of one slice.
function fat(slice: Buffer): Buffer {
  const table = Buffer.alloc(64);
  table.writeUInt32BE(0xcafebabe, 0);
  table.writeUInt32BE(1, 4);
  table.writeUInt32BE(0x0100000c, 8);
  table.writeUInt32BE(64, 16);
  table.writeUInt32BE(slice.length, 20);
  return Buffer.concat([table, slice]);
}

type Signature = { identifier: string; flags?: string; timestamp?: string | null; authority?: string; team?: string; microphone?: boolean };
function signed(program: Buffer, { identifier, flags = "0x10000(runtime)", timestamp = "Dec 22, 2026 at 12:00:00", authority = IDENTITY, team = "ABCDE12345", microphone = identifier === "fail.still.helper" }: Signature): Buffer {
  return Buffer.concat([program, Buffer.from([
    `Identifier=${identifier}`,
    `CodeDirectory v=20500 size=300 flags=${flags} hashes=4+3 location=embedded`,
    `Authority=${authority}`,
    ...(timestamp === null ? [] : [`Timestamp=${timestamp}`]),
    `TeamIdentifier=${team}`,
    ...(microphone ? [`Entitlements=${readFileSync(MICROPHONE, "utf8").replaceAll("\n", "")}`] : []),
    "",
  ].map((line) => line && `SIG ${line}`).join("\n"))]);
}

const CODESIGN = `#!/bin/bash
set -eu
target=\${!#}
file=$target
[ ! -d "$target" ] || file="$target/Contents/MacOS/stillfail-helper"
echo "$*" >> "$CODESIGN_LOG"
case $1 in
  -d)
    LC_ALL=C grep -a '^SIG Entitlements=' "$file" | sed 's/^SIG Entitlements=//' ;;
  -dvv|-dvvv)
    LC_ALL=C grep -a '^SIG ' "$file" | sed 's/^SIG //' >&2 && LC_ALL=C grep -aq '^SIG ' "$file" ;;
  --verify)
    [ "\${REFUSED:-}" != "\${target##*/}" ] || { echo "$target: invalid signature" >&2; exit 1; } ;;
  --force)
    identifier= flags='0x0(none)' timestamp=none entitlements=
    while [ $# -gt 1 ]; do
      case $1 in
        --identifier) identifier=$2; shift ;;
        --options) [ "$2" != runtime ] || flags='0x10000(runtime)'; shift ;;
        --sign) authority=$2; shift ;;
        --timestamp) timestamp='Dec 22, 2026 at 13:00:00' ;;
        --entitlements) entitlements=$(tr -d '\\n' < "$2"); shift ;;
      esac
      shift
    done
    # (one that signs with something else than it was told)
    [ -z "\${WRONG_IDENTIFIER:-}" ] || identifier=$WRONG_IDENTIFIER
    [ -z "\${WRONG_TEAM:-}" ] || authority="Developer ID Application: Example, Inc. ($WRONG_TEAM)"
    [ -z "\${NO_ENTITLEMENTS:-}" ] || entitlements=
    team=\${authority##*(}
    rest=$(mktemp "$CODESIGN_LOG.XXXXXX")
    LC_ALL=C grep -av '^SIG ' "$file" > "$rest" || true
    printf 'SIG %s\\n' "Identifier=$identifier" "CodeDirectory v=20500 size=300 flags=$flags hashes=4+3 location=embedded" \\
      "Authority=$authority" "Timestamp=$timestamp" "TeamIdentifier=\${team%)}" >> "$rest"
    [ -z "$entitlements" ] || printf 'SIG Entitlements=%s\\n' "$entitlements" >> "$rest"
    cat "$rest" > "$file"
    rm -f "$rest" ;;
  *) exit 64 ;;
esac
`;

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mac-sign-station-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (path: string, data: string | Buffer, mode = 0o644) => {
    const at = join(dir, path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, data);
    chmodSync(at, mode);
    return at;
  };
  file("bin/codesign", CODESIGN, 0o755);
  mkdirSync(join(dir, "scratch"));
  const log = file("codesign.log", "");
  const run = (args: string[], env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> => spawnSync(args[0]!, args.slice(1), {
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}`, RUNNER_TEMP: join(dir, "scratch"), CODESIGN_LOG: log, MAC_SIGN_IDENTITY: IDENTITY, ...env },
  });
  const said = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { dir, file, run, said };
}

/// carried/station.tar as an app has it: every program of a released station, each signed as `how` says (null: not at all).
function carried(t: TestContext, how: (name: string) => Partial<Signature> | null = () => ({})) {
  const box = sandbox(t);
  const programs: Array<[path: string, identifier: string, program?: Buffer]> = [
    ["mesh/target/release/stillfail-station", "fail.still.station"],
    ["rescue/stillfail-rescue", "fail.still.rescue"],
    ["station/stillfail-runner", "fail.still.runner", fat(machO(MACOS))],
    ["station/stillfail-station-pion", "fail.still.station-pion"],
    ["station/mar", "fail.still.mar", machO(MACOS, LC_VERSION_MIN_MACOSX)],
    [`${HELPER}/Contents/MacOS/agent-desktop`, "fail.still.agent-desktop"],
    [`${HELPER}/Contents/MacOS/agent-desktop-macos-helper`, "fail.still.agent-desktop-macos-helper"],
    [`${HELPER}/Contents/MacOS/stillfail-helper`, "fail.still.helper"],
  ];
  for (const [path, identifier, program = machO(MACOS)] of programs) {
    const signature = how(path.split("/").at(-1)!);
    box.file(`release/stillfail/${path}`, signature ? signed(program, { identifier, ...signature }) : program, 0o755);
  }
  const adhoc: Signature = { identifier: "stillfail-duo-hid", flags: "0x20002(adhoc,linker-signed)", timestamp: null, authority: "" };
  box.file(`release/stillfail/${HELPER}/Contents/Resources/stillfail-duo-hid`, signed(machO(IOS_SIMULATOR), adhoc), 0o755);
  box.file(`release/stillfail/${HELPER}/Contents/Resources/old-ios`, signed(machO(0, LC_VERSION_MIN_IPHONEOS), adhoc), 0o755);
  box.file(`release/stillfail/${HELPER}/Contents/Info.plist`, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>stillfail-helper</string>
<key>CFBundleIdentifier</key><string>fail.still.helper</string></dict></plist>
`);
  box.file("release/stillfail/station/Main.class", Buffer.from("cafebabe00000041", "hex"));
  box.file("release/stillfail/APP_DOOR", "1\n");
  box.file("release/stillfail/empty", "");
  symlinkSync("stillfail-station-pion", join(box.dir, "release/stillfail/station/stillfail-pion"));
  mkdirSync(join(box.dir, "carried"));
  const tar = join(box.dir, "carried/station.tar");
  execFileSync("tar", ["-C", join(box.dir, "release"), "-cf", tar, "stillfail"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const sha = () => createHash("sha256").update(readFileSync(tar)).digest("hex");
  const sign = (env: NodeJS.ProcessEnv = {}, ...flags: string[]) => box.run(["bash", join(root, "pion/app/scripts/mac-sign-station-tar.sh"), ...flags, tar], env);
  const nothingLeft = () => {
    assert.deepEqual(readdirSync(join(box.dir, "scratch")), []);
    assert.deepEqual(readdirSync(join(box.dir, "carried")), ["station.tar"]);
  };
  return { ...box, tar, sha, sign, nothingLeft, programs };
}

const forced = (lines: string[]) => lines.filter((line) => line.startsWith("--force "));
const targetOf = (line: string) => line.slice(line.indexOf("/root/stillfail/") + "/root/stillfail/".length);

test("a station signed for notarization is left byte for byte as it is", { skip }, (t) => {
  const { sha, sign, said, nothingLeft, programs } = carried(t);
  const before = sha();
  const result = sign();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /signed for notarization: left as they are/);
  assert.equal(sha(), before);
  assert.deepEqual(forced(said()), []);
  assert.equal(said().filter((line) => line.startsWith("--verify --strict ")).length, programs.length);
  nothingLeft();
});

for (const [what, how] of [
  ["no hardened runtime", { flags: "0x0(none)" }],
  ["no timestamp", { timestamp: null }],
  ["Timestamp=none", { timestamp: "none" }],
  ["another authority", { authority: "Apple Development: Example" }],
  ["no signature", null],
] as const) {
  test(`one program with ${what} has the station signed again`, { skip }, (t) => {
    const { sha, sign, said, nothingLeft, programs } = carried(t, (name) => name === "mar" ? how : {});
    const before = sha();
    const result = sign();
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(sha(), before);
    const again = forced(said());
    assert.equal(again.length, programs.length);
    assert.ok(again.some((line) => line.includes("--identifier fail.still.mar ")));
    nothingLeft();
  });
}

test("a station from before is signed again, its bundle last, under the identifiers it had", { skip }, (t) => {
  const { dir, tar, sha, sign, said, nothingLeft } = carried(t, () => ({ flags: "0x0(none)", timestamp: null }));
  chmodSync(tar, 0o640);
  const result = sign();
  assert.equal(result.status, 0, result.stderr);

  const again = forced(said());
  assert.deepEqual(again.map((line) => [targetOf(line), line.match(/ --identifier (\S+) /)?.[1]]), [
    [`${HELPER}/Contents/MacOS/agent-desktop`, "fail.still.agent-desktop"],
    [`${HELPER}/Contents/MacOS/agent-desktop-macos-helper`, "fail.still.agent-desktop-macos-helper"],
    ["mesh/target/release/stillfail-station", "fail.still.station"],
    ["rescue/stillfail-rescue", "fail.still.rescue"],
    ["station/mar", "fail.still.mar"],
    ["station/stillfail-runner", "fail.still.runner"],
    ["station/stillfail-station-pion", "fail.still.station-pion"],
    [HELPER, "fail.still.helper"],
  ]);
  // (the Helper alone with an entitlement, the microphone's: without it QCC, which it runs, hears nothing)
  for (const line of again) {
    const entitled = targetOf(line) === HELPER ? `--entitlements ${root}/pion/app/scripts/../../../station/native/helper/entitlements.plist ` : "";
    assert.ok(line.startsWith(`--force --options runtime --timestamp ${entitled}--sign ${IDENTITY} --identifier `), line);
  }
  // each held to the strict check right after it is signed
  const lines = said();
  for (const line of again) {
    assert.equal(targetOf(lines[lines.indexOf(line) + 1]!), targetOf(line));
    assert.ok(lines[lines.indexOf(line) + 1]!.startsWith("--verify --strict "));
  }
  for (const other of ["stillfail-duo-hid", "old-ios", "stillfail-pion", "Main.class", "APP_DOOR"]) {
    assert.ok(!lines.some((line) => line.endsWith(`/${other}`)), `${other} is left alone`);
  }

  // what is in the new tar: the same names, modes, symlink and untouched bytes
  assert.equal(statSync(tar).mode & 0o777, 0o640);
  mkdirSync(join(dir, "after"));
  execFileSync("tar", ["-C", join(dir, "after"), "-xpf", tar]);
  const walk = (at: string): string[] => readdirSync(at, { recursive: true, encoding: "utf8" }).sort();
  assert.deepEqual(walk(join(dir, "after")), walk(join(dir, "release")));
  assert.ok(!execFileSync("tar", ["-tf", tar], { encoding: "utf8" }).split("\n").some((name) => name.split("/").at(-1)!.startsWith("._")));
  for (const name of walk(join(dir, "release"))) {
    assert.equal(lstatSync(join(dir, "after", name)).mode, lstatSync(join(dir, "release", name)).mode, name);
  }
  assert.equal(readlinkSync(join(dir, "after/stillfail/station/stillfail-pion")), "stillfail-station-pion");
  for (const same of [`${HELPER}/Contents/Resources/stillfail-duo-hid`, `${HELPER}/Contents/Info.plist`, "station/Main.class"]) {
    assert.deepEqual(readFileSync(join(dir, "after/stillfail", same)), readFileSync(join(dir, "release/stillfail", same)), same);
  }
  nothingLeft();

  // and it is what the first check takes: the second app made of this one changes nothing
  const once = sha();
  assert.equal(sign().status, 0);
  assert.equal(sha(), once);
  assert.equal(forced(said()).length, again.length);
});

for (const [what, how] of [
  ["without the microphone", { microphone: false }],
  ["of another identifier", { identifier: "stillfail-helper", microphone: true }],
  ["of another team", { team: "ZZZZZ99999" }],
] as const) {
  test(`a Helper ${what} is signed again as the one macOS knows, all else about it being right`, { skip }, (t) => {
    const { dir, sha, sign, said, run, nothingLeft, tar } = carried(t, (name) => name === "stillfail-helper" ? how : {});
    const shaFile = join(dir, "verified.sha256");
    const before = sha();
    // (the check before both products' apps are signed takes it no more than the signing does)
    const checked = sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: shaFile }, "--check-only");
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /need signing for notarization \(1 are not signed for it\)/);
    assert.equal(existsSync(shaFile), false);
    const result = sign();
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(sha(), before);
    assert.ok(forced(said()).at(-1)!.includes(" --identifier fail.still.helper "));
    mkdirSync(join(dir, "after"));
    execFileSync("tar", ["-C", join(dir, "after"), "-xpf", tar]);
    const helper = run(["codesign", "-dvv", join(dir, "after/stillfail", HELPER)]).stderr;
    for (const line of ["Identifier=fail.still.helper", "TeamIdentifier=ABCDE12345", "Entitlements="]) {
      assert.ok(helper.split("\n").some((at) => at === line || (line.endsWith("=") && at.startsWith(line) && at.includes("audio-input"))), line);
    }
    const once = sha();
    assert.equal(sign().status, 0);
    assert.equal(sha(), once);
    nothingLeft();
  });
}

for (const [env, why] of [
  [{ WRONG_IDENTIFIER: "stillfail-helper" }, /does not say Identifier=fail\.still\.helper after signing/],
  [{ WRONG_TEAM: "ZZZZZ99999" }, /does not say TeamIdentifier=ABCDE12345 after signing/],
  [{ NO_ENTITLEMENTS: "1" }, /does not say its microphone entitlement after signing/],
] as const) {
  test(`a Helper signed with ${Object.keys(env)[0]} fails the build and leaves the station as it was`, { skip }, (t) => {
    const { sha, sign, nothingLeft } = carried(t, () => ({ flags: "0x0(none)" }));
    const before = sha();
    const result = sign(env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, why);
    assert.equal(sha(), before);
    nothingLeft();
  });
}

test("a program with no identifier gets its bundle's, or one by its name", { skip }, (t) => {
  const { sign, said } = carried(t, () => null);
  const result = sign();
  assert.equal(result.status, 0, result.stderr);
  const again = forced(said());
  assert.ok(again.some((line) => line.includes("--identifier fail.still.mar ")));
  assert.ok(again.at(-1)!.includes("--identifier fail.still.helper "));
});

test("a signature that does not verify fails the build and leaves the station as it was", { skip }, (t) => {
  const { sha, sign, nothingLeft } = carried(t, () => ({ flags: "0x0(none)" }));
  const before = sha();
  const result = sign({ REFUSED: "still.fail Helper.app" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /invalid signature/);
  assert.equal(sha(), before);
  nothingLeft();
});

test("a tar that is no station, or a cut one, fails the build", { skip }, (t) => {
  const { dir, tar, sign, file, nothingLeft } = carried(t);
  writeFileSync(tar, readFileSync(tar).subarray(0, 700));
  assert.notEqual(sign().status, 0);
  file("other/stillfail/APP_DOOR", "1\n");
  execFileSync("tar", ["-C", join(dir, "other"), "-cf", tar, "stillfail"]);
  const result = sign();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no macOS program/);
  nothingLeft();
});

test("check-only records a verified tar's sha256 without modifying it and matching runs skip codesign", { skip }, (t) => {
  const { dir, tar, sha, sign, said, nothingLeft, programs } = carried(t);
  const shaFile = join(dir, "verified.sha256");
  const before = sha();
  const checked = sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: shaFile }, "--check-only");
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /signed for notarization: left as they are/);
  assert.equal(sha(), before);
  assert.equal(readFileSync(shaFile, "utf8").trim(), before);
  assert.equal(said().filter((line) => line.startsWith("--verify --strict ")).length, programs.length);

  // Matching SHA-256 skips unpack and every codesign call.
  const hit = sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: shaFile });
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /match verified sha256: left as they are/);
  assert.equal(said().filter((line) => line.startsWith("--verify --strict ")).length, programs.length);

  // A tampered tar or bogus digest falls through to full verification and re-signing.
  writeFileSync(shaFile, "0".repeat(64) + "\n");
  const miss = sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: shaFile });
  assert.equal(miss.status, 0, miss.stderr);
  assert.match(miss.stdout, /signed for notarization: left as they are/);
  assert.equal(readFileSync(shaFile, "utf8").trim(), before);
  assert.equal(said().filter((line) => line.startsWith("--verify --strict ")).length, programs.length * 2);

  // Invalid multiline digest is rejected rather than trusted.
  writeFileSync(shaFile, `${before}\nextra\n`);
  const badFmt = sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: shaFile });
  assert.equal(badFmt.status, 0, badFmt.stderr);
  assert.equal(said().filter((line) => line.startsWith("--verify --strict ")).length, programs.length * 3);
  nothingLeft();

  // Unsigned tar under --check-only is never modified and writes no sha256 file.
  const unsigned = carried(t, (name) => name === "mar" ? { flags: "0x0(none)" } : {});
  const uShaFile = join(unsigned.dir, "verified.sha256");
  const uBefore = unsigned.sha();
  const uChecked = unsigned.sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: uShaFile }, "--check-only");
  assert.equal(uChecked.status, 0, uChecked.stderr);
  assert.match(uChecked.stdout, /need signing for notarization/);
  assert.equal(unsigned.sha(), uBefore);
  assert.equal(existsSync(uShaFile), false);
  assert.deepEqual(forced(unsigned.said()), []);
  // Real invocation re-signs and writes the new tar's SHA-256.
  const uSigned = unsigned.sign({ SF_STATION_TAR_VERIFIED_SHA_FILE: uShaFile });
  assert.equal(uSigned.status, 0, uSigned.stderr);
  assert.notEqual(unsigned.sha(), uBefore);
  assert.equal(readFileSync(uShaFile, "utf8").trim(), unsigned.sha());
  unsigned.nothingLeft();
});

test("the station's release signs each program for notarization and checks it", { skip }, (t) => {
  const { file, run, said } = sandbox(t);
  const [one, two] = [file("one", machO(MACOS), 0o755), file("two words", machO(MACOS), 0o755)];
  const script = join(root, ".github/sign-station.sh");
  const env = { STILLFAIL_SIGN_P12: "", STILLFAIL_SIGN_RECORD: "" };
  const result = run(["sh", script, one, "fail.still.one", two, "fail.still.two"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(said(), [[one, "fail.still.one"], [two, "fail.still.two"]].flatMap(([path, identifier]) => [
    `--force --options runtime --timestamp --sign ${IDENTITY} --identifier ${identifier} ${path}`,
    `--verify --strict ${path}`,
  ]));
  assert.notEqual(run(["sh", script, one, "fail.still.one"], { ...env, REFUSED: "one" }).status, 0);
  assert.ok(existsSync(one));
});

test("each product's Helper is held to one identity and the microphone as it is signed, by either signer", { skip }, (t) => {
  const { dir, file, run } = sandbox(t);
  const helpers = ["still.fail Helper.app", "monoid Helper.app"].map((name) => {
    file(`${name}/Contents/MacOS/stillfail-helper`, machO(MACOS), 0o755);
    return join(dir, name);
  });
  const beside = file("beside.sh", `set -euo pipefail\n. "${join(root, "pion/app/scripts/helper-signature.sh")}"\nhelper_signature "$1" || exit 1\n`);
  const station = (env: NodeJS.ProcessEnv = {}) => run(["sh", join(root, ".github/sign-station.sh"), ...helpers.flatMap((h) => [h, "fail.still.helper"])], { STILLFAIL_SIGN_P12: "", STILLFAIL_SIGN_RECORD: "", ...env });
  const good = station();
  assert.equal(good.status, 0, good.stderr);
  for (const helper of helpers) {
    const said = run(["bash", beside, helper]);
    assert.equal(said.status, 0, said.stderr);
  }
  for (const [env, why] of [
    [{ WRONG_IDENTIFIER: "stillfail-helper" }, /does not say Identifier=fail\.still\.helper after signing/],
    [{ WRONG_TEAM: "ZZZZZ99999" }, /does not say TeamIdentifier=ABCDE12345 after signing/],
    [{ NO_ENTITLEMENTS: "1" }, /does not say its microphone entitlement after signing/],
  ] as const) {
    const bad = station(env);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, why);
    // (what the station's signer refused, the Mac app's does)
    const said = run(["bash", beside, helpers[0]!]);
    assert.notEqual(said.status, 0);
    assert.match(said.stderr, why);
  }
});

test("a program the release holds twice is signed once: both are the same file, timestamp and all", { skip }, (t) => {
  const { file, run, said } = sandbox(t);
  const [one, again, other] = ["a/tool", "b/tool", "c/tool"].map((path) => file(path, machO(MACOS), 0o755)) as [string, string, string];
  const script = join(root, ".github/sign-station.sh");
  const args = ["sh", script, one, "fail.still.tool", again, "fail.still.tool", other, "fail.still.other"];
  const env = { STILLFAIL_SIGN_P12: "", STILLFAIL_SIGN_RECORD: "" };
  const result = run(args, env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(forced(said()).map((line) => line.split(" ").at(-1)), [one, other]);
  assert.deepEqual(said().filter((line) => line.startsWith("--verify ")).map((line) => line.split(" ").at(-1)), [one, again, other]);
  assert.deepEqual(readFileSync(again), readFileSync(one));
  assert.notDeepEqual(readFileSync(other), readFileSync(one));
  assert.ok(statSync(again).mode & 0o100);
});
