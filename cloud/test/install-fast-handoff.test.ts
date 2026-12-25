import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bundledInstallScript } from "../src/install.ts";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";
import { machine, sha256Of } from "./_install-helpers.ts";

function realTool(name: string): string {
  return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
}

function makeTarSpy(m: ReturnType<typeof machine>, logPath: string) {
  const realTar = realTool("tar");
  writeFileSync(
    join(m.root, "stub", "tar"),
    `#!/bin/sh
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-C" ]; then dest="$a"; break; fi
  prev="$a"
done
rc=0
"${realTar}" "$@" || rc=$?
sentinel=no
if [ -n "$dest" ] && [ -e "$dest/stillfail/station/sentinel.bin" ]; then sentinel=yes; fi
printf 'rc=%s sentinel=%s args=%s\\n' "$rc" "$sentinel" "$*" >> "${logPath}"
exit "$rc"
`,
    { mode: 0o755 },
  );
}

function makeReleaseTree(
  m: ReturnType<typeof machine>,
  opts: { withInstaller?: string; name?: string } = {},
) {
  const name = opts.name ?? "release-fast";
  const base = join(m.root, name);
  const rel = join(base, "stillfail");
  mkdirSync(join(rel, "bin"), { recursive: true });
  mkdirSync(join(rel, "station"), { recursive: true });
  writeFileSync(join(rel, "bin", "stillfail"), '#!/bin/sh\necho "stillfail $*" >> "$HOME/said"\n', { mode: 0o755 });
  writeFileSync(join(rel, "VERSION"), "fast-v2\n");
  writeFileSync(join(rel, "station", "sentinel.bin"), "payload-bytes\n");
  if (opts.withInstaller !== undefined) {
    writeFileSync(join(rel, "bin", "install.zh.sh"), opts.withInstaller, { mode: 0o755 });
  }
  return base;
}

function stripPsComments(src: string): string {
  return src
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

function setupHandoffFixture() {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const runDir = join(data, "run");
  const sleepLog = join(m.root, "sleep.log");
  const realSleep = realTool("sleep");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
  const base = makeReleaseTree(m, { name: "rel-init" });
  execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
  assert.equal(m.run().status, 0);
  writeFileSync(join(data, "app", "VERSION"), "old-v1\n");
  mkdirSync(runDir, { recursive: true });
  return { m, data, runDir, sleepLog, realSleep };
}

function startFakeStation(
  m: ReturnType<typeof machine>,
  data: string,
  runDir: string,
  realSleep: string,
  respondToUsr2: boolean,
): number {
  const listening = join(m.root, "listening");
  const fake = join(m.root, "stillfail-station");
  const handler = respondToUsr2 ? "took() { say 1700000000099; }" : "took() { :; }";
  writeFileSync(
    fake,
    `#!/bin/sh
say() { printf '{"pid": %s, "startedAt": %s, "handoff": 1, "drain": 1, "renew": 1}' $$ "$1" > "${runDir}/station.json"; }
${handler}
say 1700000000000
trap took USR2
touch "${listening}"
while :; do "${realSleep}" 0.05; done
`,
    { mode: 0o755 },
  );
  const pid = Number(
    execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], {
      encoding: "utf8",
    }),
  );
  while (!existsSync(listening)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  return pid;
}

function installSleepStub(
  m: ReturnType<typeof machine>,
  runDir: string,
  sleepLog: string,
  opts: { rejectFractional?: boolean; clockFile?: string; clockMode?: "normal" | "backward" } = {},
) {
  const tickFile = join(m.root, "sleep.ticks");
  writeFileSync(tickFile, "0\n");
  const body = opts.clockFile
    ? `n=$(cat "${tickFile}" 2>/dev/null || echo 0)
  if [ "$1" = "0.2" ]; then n=$((n + 1)); else n=$((n + 5)); fi
  printf '%s\\n' "$n" > "${tickFile}"
  if [ "${opts.clockMode ?? "normal"}" = "backward" ]; then
    printf '%s\\n' "$((1700000000 - 3600))" > "${opts.clockFile}"
  else
    printf '%s\\n' "$((1700000000 + n / 5))" > "${opts.clockFile}"
  fi`
    : ":";
  const fracGuard = opts.rejectFractional ? '[ "$1" != "0.2" ] || exit 1' : ":";
  writeFileSync(
    join(m.root, "stub", "sleep"),
    `#!/bin/sh
step=$(cat "${runDir}/update.step" 2>/dev/null || true)
if [ "$step" = "handoff" ]; then
  printf '%s\\n' "$*" >> "${sleepLog}"
  ${fracGuard}
  ${body}
fi
exit 0
`,
    { mode: 0o755 },
  );
}

for (const format of ["tar.gz", "raw.tar"] as const) {
  test(`Unix pass 1 extracts only bin/install.<lang>.sh from ${format} before handoff; pass 2 unpacks full archive`, () => {
    const m = machine("linux");
    const decoy = join(m.root, "decoy-station");
    mkdirSync(join(decoy, "app"), { recursive: true });
    writeFileSync(join(decoy, "app", "VERSION"), "decoy-untouched\n");
    const data = join(m.home, ".stillfail");
    const tarLog = join(m.root, "tar.log");
    const pass2Snapshot = join(m.root, "pass2-tar.log");
    try {
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      makeTarSpy(m, tarLog);

      const own = bundledInstallScript("zh").replace(
        "set -eu\n",
        `set -eu\ncp "${tarLog}" "${pass2Snapshot}" 2>/dev/null || true\necho "pass2 handed=\${STILLFAIL_INSTALLER_HANDED:-}" >> "$HOME/said"\n`,
      );
      const base = makeReleaseTree(m, { withInstaller: own });
      const archive = join(m.root, "release.tar.gz");
      execFileSync("tar", [format === "tar.gz" ? "-czf" : "-cf", archive, "-C", base, "stillfail"]);
      const sha = sha256Of(archive);

      const env: Record<string, string> = {
        STILLFAIL_ORIGIN: "https://releases.test",
        STILLFAIL_INSTALL_LANG: "zh",
        STILLFAIL_RELEASE_SHA256: sha,
      };
      if (format === "raw.tar") {
        const handed = mkdtempSync(join(m.root, "stillfail-handed."));
        const handedArchive = join(handed, "stillfail.tar.gz");
        writeFileSync(handedArchive, readFileSync(archive));
        env.STILLFAIL_ARCHIVE = handedArchive;
      }

      const done = m.run([], env, bundledInstallScript("zh"));
      assert.equal(done.status, 0, done.out);
      assert.match(done.said, /pass2 handed=1/);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "fast-v2\n");
      assert.equal(readFileSync(join(data, "app", "station", "sentinel.bin"), "utf8"), "payload-bytes\n");

      const pass1Lines = readFileSync(pass2Snapshot, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(pass1Lines.length, 1, `pass 1 should call tar once:\n${pass1Lines.join("\n")}`);
      assert.match(pass1Lines[0]!, /sentinel=no/, `pass 1 must not extract other files: ${pass1Lines[0]}`);
      assert.match(pass1Lines[0]!, /stillfail\/bin\/install\.zh\.sh/, `pass 1 must target installer member: ${pass1Lines[0]}`);

      const allLines = readFileSync(tarLog, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(allLines.length, 2, `expected pass 1 + pass 2 tar calls:\n${allLines.join("\n")}`);
      assert.match(allLines[1]!, /sentinel=yes/, `pass 2 must unpack full archive: ${allLines[1]}`);
      assert.equal(readFileSync(join(decoy, "app", "VERSION"), "utf8"), "decoy-untouched\n");
    } finally {
      m.done();
    }
  });
}

test("Unix pass 1 falls back cleanly to full extract when bundled installer is absent, truncated, or lang is invalid", () => {
  for (const mode of ["missing", "invalid-lang", "truncated-empty"] as const) {
    const m = machine("linux");
    const data = join(m.home, ".stillfail");
    const tarLog = join(m.root, "tar.log");
    try {
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      if (mode === "truncated-empty") {
        const realTar = realTool("tar");
        writeFileSync(
          join(m.root, "stub", "tar"),
          `#!/bin/sh
dest=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-C" ]; then dest="$a"; break; fi
  prev="$a"
done
case "$*" in
  *"stillfail/bin/install.zh.sh"*)
    mkdir -p "$dest/stillfail/bin"
    : > "$dest/stillfail/bin/install.zh.sh"
    printf 'rc=2 sentinel=no args=%s\\n' "$*" >> "${tarLog}"
    exit 2 ;;
esac
rc=0
"${realTar}" "$@" || rc=$?
sentinel=no
if [ -n "$dest" ] && [ -e "$dest/stillfail/station/sentinel.bin" ]; then sentinel=yes; fi
printf 'rc=%s sentinel=%s args=%s\\n' "$rc" "$sentinel" "$*" >> "${tarLog}"
exit "$rc"
`,
          { mode: 0o755 },
        );
      } else {
        makeTarSpy(m, tarLog);
      }

      const base = makeReleaseTree(m, {
        withInstaller: mode === "missing" ? undefined : bundledInstallScript("zh"),
      });
      const archive = join(m.root, "release.tar.gz");
      execFileSync("tar", ["-czf", archive, "-C", base, "stillfail"]);
      const sha = sha256Of(archive);

      const done = m.run(
        [],
        {
          STILLFAIL_ORIGIN: "https://releases.test",
          STILLFAIL_INSTALL_LANG: mode === "invalid-lang" ? "*" : "zh",
          STILLFAIL_RELEASE_SHA256: sha,
        },
        bundledInstallScript("zh"),
      );
      assert.equal(done.status, 0, `${mode}: ${done.out}`);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "fast-v2\n");
      assert.equal(readFileSync(join(data, "app", "station", "sentinel.bin"), "utf8"), "payload-bytes\n");
      const lines = readFileSync(tarLog, "utf8").trim().split("\n").filter(Boolean);
      if (mode === "invalid-lang") {
        assert.equal(lines.length, 1, `invalid lang must skip single-member extract: ${lines.join("\n")}`);
        assert.doesNotMatch(lines[0]!, /\*/);
      } else if (mode === "missing") {
        assert.equal(lines.length, 2, `missing member must fall back to full extract: ${lines.join("\n")}`);
        assert.match(lines[0]!, /sentinel=no/);
        assert.match(lines[1]!, /sentinel=yes/);
      } else {
        assert.equal(lines.length, 2, `truncated installer must NOT be handed off: ${lines.join("\n")}`);
        assert.match(lines[0]!, /rc=2 sentinel=no/);
        assert.match(lines[1]!, /rc=0 sentinel=yes/);
      }
    } finally {
      m.done();
    }
  }
});

test("Unix handoff wait polls at 200ms deterministically and handles zero and leading-zero waits", () => {
  const { m, data, runDir, sleepLog, realSleep } = setupHandoffFixture();
  let pid = 0;
  try {
    pid = startFakeStation(m, data, runDir, realSleep, true);
    const realSleepPath = realTool("sleep");
    writeFileSync(
      join(m.root, "stub", "sleep"),
      `#!/bin/sh
step=$(cat "${runDir}/update.step" 2>/dev/null || true)
[ "$step" != "handoff" ] || printf '%s\\n' "$*" >> "${sleepLog}"
exec "${realSleepPath}" "$@"
`,
      { mode: 0o755 },
    );

    const update = m.run([], { STILLFAIL_HANDOFF_WAIT: "5" });
    assert.equal(update.status, 0, update.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "fast-v2\n");
    const handoffSleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(handoffSleeps.length >= 1, "handoff loop slept at least once");
    assert.ok(handoffSleeps.length <= 15, `expected bounded handoff sleeps (<= 15), got ${handoffSleeps.length}`);
    assert.ok(handoffSleeps.every((arg) => arg === "0.2"), `expected 0.2s sleeps, got: ${handoffSleeps.join(", ")}`);

    for (const zero of ["0", "00"]) {
      writeFileSync(sleepLog, "");
      writeFileSync(join(data, "app", "VERSION"), "old-v1\n");
      writeFileSync(join(runDir, "station.json"), `{"pid": ${pid}, "startedAt": 1700000000099, "handoff": 1, "drain": 1, "renew": 1}`);
      const zeroWait = m.run([], { STILLFAIL_HANDOFF_WAIT: zero });
      assert.equal(zeroWait.status, 0, `${zero}: ${zeroWait.out}`);
      assert.equal(readFileSync(sleepLog, "utf8").trim(), "", `STILLFAIL_HANDOFF_WAIT=${zero} must not sleep`);
    }
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    m.done();
  }
});

test("Unix handoff wait times out cleanly across leading zeros, sleep 1 fallback, missing date, and backward clock jump", () => {
  const cases = [
    { name: "leading-zero-08", wait: "08", rejectFractional: false, dateMode: "fake", clockMode: "normal" as const, wantSleeps: Array(40).fill("0.2") },
    { name: "sleep-1-fallback", wait: "2", rejectFractional: true, dateMode: "fake", clockMode: "normal" as const, wantSleeps: ["0.2", "1", "0.2", "1"] },
    { name: "missing-date-tick-cap", wait: "2", rejectFractional: false, dateMode: "fail", clockMode: "normal" as const, wantSleeps: Array(10).fill("0.2") },
    { name: "backward-clock-tick-cap", wait: "2", rejectFractional: false, dateMode: "fake", clockMode: "backward" as const, wantSleeps: Array(10).fill("0.2") },
  ];
  for (const tc of cases) {
    const { m, data, runDir, sleepLog, realSleep } = setupHandoffFixture();
    let pid = 0;
    try {
      pid = startFakeStation(m, data, runDir, realSleep, false);
      const clockFile = join(m.root, "fake-clock");
      writeFileSync(clockFile, "1700000000\n");
      if (tc.dateMode === "fail") {
        writeFileSync(join(m.root, "stub", "date"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      } else {
        writeFileSync(join(m.root, "stub", "date"), `#!/bin/sh\ncat "${clockFile}"\n`, { mode: 0o755 });
      }
      installSleepStub(m, runDir, sleepLog, {
        rejectFractional: tc.rejectFractional,
        clockFile: tc.dateMode === "fail" ? undefined : clockFile,
        clockMode: tc.clockMode,
      });

      const done = m.run([], { STILLFAIL_HANDOFF_WAIT: tc.wait });
      assert.equal(done.status, 0, `${tc.name}: ${done.out}`);
      assert.match(done.out, /未响应交接|no response/, `${tc.name}: ${done.out}`);
      const sleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(sleeps, tc.wantSleeps, `${tc.name}: unexpected sleep sequence`);
    } finally {
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      m.done();
    }
  }
});

test("Windows installer replaces Expand-Archive with ZipFile helpers, guards ZipSlip, skips full extract in pass 1, and polls handoff at 200ms", () => {
  for (const script of [
    windowsInstallScript("https://ember.test", "stable", "en"),
    bundledWindowsInstallScript("en"),
    bundledWindowsInstallScript("zh"),
  ]) {
    const code = stripPsComments(script);
    assert.doesNotMatch(code, /\bExpand-Archive\b/, "no Expand-Archive calls remain");
    assert.match(code, /^function Extract-ZipMember\(\[string\]\$ZipPath, \[string\]\$EntryPath, \[string\]\$DestFile\) \{/m);
    assert.match(code, /^function Expand-ZipFast\(\[string\]\$ZipPath, \[string\]\$DestDir\) \{/m);
    const extractFn = /^function Extract-ZipMember\(.*?^\}$/ms.exec(code)?.[0] ?? "";
    const expandFn = /^function Expand-ZipFast\(.*?^\}$/ms.exec(code)?.[0] ?? "";
    for (const [name, fn] of [["Extract-ZipMember", extractFn], ["Expand-ZipFast", expandFn]] as const) {
      assert.match(fn, /\$arc\.get_Entries\(\)/, `${name} must use explicit get_Entries()`);
      assert.match(fn, /\$null -eq \$entries/, `${name} must guard null entries`);
      assert.match(fn, /\$entry\.get_FullName\(\)/, `${name} must use explicit get_FullName()`);
      assert.doesNotMatch(fn, /\$arc\.Entries\b/, `${name} must not use bare $arc.Entries`);
      assert.doesNotMatch(fn, /\$entry\.(?:FullName|Name)\b/, `${name} must not use bare $entry.FullName or $entry.Name`);
    }
    assert.match(extractFn, /\$null -eq \$rawName/);
    assert.match(expandFn, /\$null -eq \$raw\b/);
    assert.match(code, /Add-Type -AssemblyName System\.IO\.Compression\.FileSystem/);
    assert.match(code, /\[IO\.Compression\.ZipFile\]::OpenRead\(\$ZipPath\)/);
    assert.doesNotMatch(code, /ExtractToDirectory\([^)]*,[^)]*,/, "no .NET Core-only 3-arg ExtractToDirectory");
    assert.doesNotMatch(code, /\.EndsWith\(\[(?:char|IO\.Path)\]/i, "PS 5.1 lacks string.EndsWith(char)");
    assert.doesNotMatch(code, /::Join\(\[IO\.Path\]::DirectorySeparatorChar/, "PS 5.1 lacks string.Join(char, ...)");
    assert.match(code, /\$norm\.StartsWith\('\/'\)/);
    assert.match(code, /\$norm\.Contains\(':'\)/);
    assert.match(code, /\$part -eq '\.\.'/);
    assert.match(code, /GetFullPath\(/);
    assert.match(code, /StartsWith\(\$destRootWithSep, \[StringComparison\]::OrdinalIgnoreCase\)/);
    assert.match(code, /\$lang -match '\\A\[A-Za-z0-9_-\]\+\\z'/);

    const hashIdx = code.indexOf("STILLFAIL_RELEASE_SHA256 -and (Get-FileHash -Algorithm SHA256 $zip)");
    const memberIdx = code.indexOf('Extract-ZipMember $zip "stillfail/bin/install.$lang.ps1"');
    const fastIdx = code.indexOf("Expand-ZipFast $zip $tmp");
    const nodeIdx = code.indexOf("Expand-ZipFast (Join-Path $tmp $nodeFile) (Join-Path $tmp 'node')");
    assert.ok(hashIdx > 0 && hashIdx < memberIdx, "hash verified before single-member extract");
    assert.ok(memberIdx < fastIdx, "single-member handoff runs before full extract");
    assert.ok(nodeIdx > fastIdx, "Node zip also uses Expand-ZipFast");

    const handoffStart = code.indexOf("if (Ask 'handover')");
    const handoffBlock = code.slice(handoffStart, code.indexOf("if (-not $handed)", handoffStart));
    assert.ok(handoffStart > 0 && handoffBlock.length > 0, "handoff block found");
    assert.match(handoffBlock, /Start-Sleep -Milliseconds 200/);
    assert.doesNotMatch(handoffBlock, /Start-Sleep 1\b/);
    assert.deepEqual(script.match(/\$(script|global):\w+/gi) ?? [], []);
  }
});
