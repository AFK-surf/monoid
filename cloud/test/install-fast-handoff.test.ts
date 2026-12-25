import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledInstallScript, installScript } from "../src/install.ts";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";
import { machine, sha256Of } from "./_install-helpers.ts";

const powershell =
  process.env.STILLFAIL_PWSH ||
  (process.platform === "win32" ? "powershell" : undefined) ||
  (() => {
    try {
      return execFileSync("sh", ["-c", "command -v pwsh"], { encoding: "utf8" }).trim() || undefined;
    } catch {
      return undefined;
    }
  })();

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

test("Unix pass 1 falls back cleanly to full extract when bundled installer is absent or lang is invalid", () => {
  for (const lang of ["zh", "*"] as const) {
    const m = machine("linux");
    const data = join(m.home, ".stillfail");
    const tarLog = join(m.root, "tar.log");
    try {
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
      makeTarSpy(m, tarLog);

      const base = makeReleaseTree(m, {
        withInstaller: lang === "*" ? bundledInstallScript("zh") : undefined,
      });
      const archive = join(m.root, "release.tar.gz");
      execFileSync("tar", ["-czf", archive, "-C", base, "stillfail"]);
      const sha = sha256Of(archive);

      const done = m.run(
        [],
        {
          STILLFAIL_ORIGIN: "https://releases.test",
          STILLFAIL_INSTALL_LANG: lang,
          STILLFAIL_RELEASE_SHA256: sha,
        },
        bundledInstallScript("zh"),
      );
      assert.equal(done.status, 0, `${lang}: ${done.out}`);
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "fast-v2\n");
      assert.equal(readFileSync(join(data, "app", "station", "sentinel.bin"), "utf8"), "payload-bytes\n");
      const lines = readFileSync(tarLog, "utf8").trim().split("\n").filter(Boolean);
      if (lang === "*") {
        assert.equal(lines.length, 1, `invalid lang must skip single-member extract: ${lines.join("\n")}`);
        assert.doesNotMatch(lines[0]!, /\*/);
      } else {
        assert.equal(lines.length, 2, `missing member must fall back to full extract: ${lines.join("\n")}`);
        assert.match(lines[0]!, /sentinel=no/);
        assert.match(lines[1]!, /sentinel=yes/);
      }
    } finally {
      m.done();
    }
  }
});

test("Unix handoff wait polls at 200ms, honors wall-clock timeout, and returns in under 1s", () => {
  const m = machine("linux");
  const data = join(m.home, ".stillfail");
  const sleepLog = join(m.root, "sleep.log");
  const realSleep = realTool("sleep");
  let pid = 0;
  try {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), '{"origin": "https://app.still.fail"}');
    const base = makeReleaseTree(m, { name: "rel-init" });
    execFileSync("tar", ["-czf", join(m.root, "release.tar.gz"), "-C", base, "stillfail"]);
    assert.equal(m.run().status, 0);
    writeFileSync(join(data, "app", "VERSION"), "old-v1\n");

    const runDir = join(data, "run");
    mkdirSync(runDir, { recursive: true });
    const listening = join(m.root, "listening");
    const fake = join(m.root, "stillfail-station");
    writeFileSync(
      fake,
      `#!/bin/sh
say() { printf '{"pid": %s, "startedAt": %s, "handoff": 1, "drain": 1, "renew": 1}' $$ "$1" > "${runDir}/station.json"; }
took() { say 1700000000099; }
say 1700000000000
trap took USR2
touch "${listening}"
while :; do "${realSleep}" 0.05; done
`,
      { mode: 0o755 },
    );
    pid = Number(
      execFileSync("sh", ["-c", `"${fake}" --data "${data}" </dev/null >/dev/null 2>&1 & echo $!`], {
        encoding: "utf8",
      }),
    );
    while (!existsSync(listening)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);

    writeFileSync(
      join(m.root, "stub", "sleep"),
      `#!/bin/sh
step=$(cat "${runDir}/update.step" 2>/dev/null || true)
[ "$step" != "handoff" ] || printf '%s\\n' "$*" >> "${sleepLog}"
exec "${realSleep}" "$@"
`,
      { mode: 0o755 },
    );

    const t0 = Date.now();
    const update = m.run([], { STILLFAIL_HANDOFF_WAIT: "5" });
    const elapsedMs = Date.now() - t0;
    assert.equal(update.status, 0, update.out);
    assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "fast-v2\n");
    const handoffSleeps = readFileSync(sleepLog, "utf8").trim().split("\n").filter(Boolean);
    assert.ok(handoffSleeps.length >= 1, "handoff loop slept at least once");
    assert.ok(handoffSleeps.every((arg) => arg === "0.2"), `expected 0.2s sleeps, got: ${handoffSleeps.join(", ")}`);
    assert.ok(elapsedMs < 1000, `expected handoff update < 1000ms, got ${elapsedMs}ms`);

    // Zero wait performs zero handoff sleeps.
    writeFileSync(sleepLog, "");
    writeFileSync(join(data, "app", "VERSION"), "old-v1\n");
    writeFileSync(join(runDir, "station.json"), `{"pid": ${pid}, "startedAt": 1700000000099, "handoff": 1, "drain": 1, "renew": 1}`);
    const zeroWait = m.run([], { STILLFAIL_HANDOFF_WAIT: "0" });
    assert.equal(zeroWait.status, 0, zeroWait.out);
    assert.equal(readFileSync(sleepLog, "utf8").trim(), "", "STILLFAIL_HANDOFF_WAIT=0 must not sleep");
  } finally {
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    m.done();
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

test(
  "Windows Extract-ZipMember and Expand-ZipFast handle single-member handoff and reject ZipSlip entries",
  { skip: !powershell && "no PowerShell here" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "win-zip-fast-"));
    try {
      const script = windowsInstallScript("https://ember.test", "stable", "en");
      const extractFn = /^function Extract-ZipMember\(.*?^\}$/ms.exec(script)?.[0];
      const expandFn = /^function Expand-ZipFast\(.*?^\}$/ms.exec(script)?.[0];
      assert.ok(extractFn && expandFn);

      const py = `
import sys, zipfile
out = sys.argv[1]
mode = sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    if mode == "good":
        z.writestr("stillfail/bin/install.en.ps1", "Write-Output ok\\n")
        z.writestr("stillfail/station/sentinel.bin", "payload")
        z.writestr("stillfail/empty/", "")
    elif mode == "winsep":
        z.writestr("stillfail\\\\bin\\\\install.EN.ps1", "winsep-ok")
    else:
        z.writestr(mode, "evil")
`;
      const makeZip = (name: string, mode: string) => {
        const p = join(dir, name);
        execFileSync("python3", ["-c", py, p, mode]);
        return p;
      };
      const goodZip = makeZip("good.zip", "good");
      const winsepZip = makeZip("winsep.zip", "winsep");
      const badEntries = [
        "../escape.txt",
        "stillfail/../../escape.txt",
        "stillfail\\..\\..\\escape.txt",
        "/abs-evil.txt",
        "C:/drive-evil.txt",
        "C:drive-rel.txt",
        "stillfail/file.txt:ads",
      ];
      const badZips = badEntries.map((entry, idx) => ({ entry, path: makeZip(`bad-${idx}.zip`, entry) }));
      const q = (s: string) => s.replaceAll("'", "''");
      const dest = join(dir, "dest");
      const single = join(dir, "single.ps1");
      const single2 = join(dir, "single2.ps1");
      const psFile = join(dir, "run.ps1");
      writeFileSync(
        psFile,
        "\ufeff" +
          [
            "$ErrorActionPreference = 'Stop'",
            extractFn,
            expandFn,
            `if (-not (Extract-ZipMember '${q(goodZip)}' 'stillfail/bin/install.en.ps1' '${q(single)}')) { throw 'missing member' }`,
            `if (Extract-ZipMember '${q(goodZip)}' 'stillfail/bin/missing.ps1' '${q(join(dir, "nope.ps1"))}') { throw 'unexpected hit' }`,
            `if (-not (Extract-ZipMember '${q(winsepZip)}' 'stillfail/bin/install.en.ps1' '${q(single2)}')) { throw 'winsep miss' }`,
            `Expand-ZipFast '${q(goodZip)}' '${q(dest)}'`,
            ...badZips.map(
              ({ entry, path }, idx) =>
                `$bad${idx} = $false; try { Expand-ZipFast '${q(path)}' '${q(join(dir, "bad-dest"))}' } catch { $bad${idx} = $true }; if (-not $bad${idx}) { throw 'accepted ZipSlip: ${q(entry)}' }`,
            ),
            "Write-Output 'ZIP_OK'",
          ].join("\n") +
          "\n",
      );
      const env: Record<string, string> = {};
      for (const k of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
        if (process.env[k]) env[k] = process.env[k]!;
      }
      const res = await new Promise<{ code: number; out: string }>((resolve) =>
        execFile(
          powershell!,
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile],
          { env: env as unknown as NodeJS.ProcessEnv, timeout: 60_000 },
          (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: stdout + stderr }),
        ),
      );
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /ZIP_OK/);
      assert.equal(readFileSync(single, "utf8"), "Write-Output ok\n");
      assert.equal(readFileSync(single2, "utf8"), "winsep-ok");
      assert.equal(readFileSync(join(dest, "stillfail", "station", "sentinel.bin"), "utf8"), "payload");
      assert.equal(existsSync(join(dest, "stillfail", "empty")), true);
      assert.equal(existsSync(join(dir, "escape.txt")), false);
      assert.equal(existsSync(join(dir, "bad-dest")), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
