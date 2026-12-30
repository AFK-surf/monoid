import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { promisify } from "node:util";
import { windowsInstallScript } from "../src/install-windows.ts";

const execFileAsync = promisify(execFile);
const repoRoot = join(import.meta.dirname, "..", "..");
const ps1Path = join(repoRoot, "bin", "stillfail.ps1");
const cmdPath = join(repoRoot, "bin", "stillfail.cmd");
const isWin = process.platform === "win32";
const psExe = isWin ? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "";
const sysModules = `${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\Modules`;

interface PsResult {
  status: number;
  stdout: string;
  stderr: string;
}

function winEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "PATH",
    "Path",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "ProgramFiles",
    "ProgramData",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "PROCESSOR_ARCHITECTURE",
    "SystemDrive",
    "OS",
    "NUMBER_OF_PROCESSORS",
  ]) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  base.PSModulePath = sysModules;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base as unknown as NodeJS.ProcessEnv;
}

function safeRm(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
}

async function execPs(args: string[], env: Record<string, string | undefined>, timeout = 90_000): Promise<PsResult> {
  try {
    const { stdout, stderr } = await execFileAsync(psExe, ["-InputFormat", "None", ...args], {
      env: winEnv(env),
      encoding: "utf8",
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; killed?: boolean; signal?: string; message?: string; stdout?: string; stderr?: string };
    let stderr = e.stderr ?? "";
    if (e.killed || e.signal) {
      stderr = `${stderr}${stderr ? "\n" : ""}[execPs timeout/killed signal=${e.signal ?? ""} code=${e.code ?? ""}] ${e.message ?? ""}`.trim();
    }
    return {
      status: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr,
    };
  }
}

function runPs1(script: string, args: string[], env: Record<string, string | undefined>): Promise<PsResult> {
  return execPs(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args], env, 90_000);
}

function runPsCmd(command: string, env: Record<string, string | undefined> = {}): Promise<PsResult> {
  const full = `Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility; ${command}`;
  return execPs(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", full], env, 90_000);
}

function makeJunction(linkPath: string, targetPath: string) {
  symlinkSync(targetPath, linkPath, "junction");
  assert.ok(lstatSync(linkPath).isSymbolicLink(), `expected junction at ${linkPath}`);
}

describe("Windows station move", { concurrency: 1 }, () => {
  test("bin/stillfail.ps1, bin/stillfail.cmd, and install-windows.ts wire move, private ACL, shared file lock, and same-volume temp", () => {
    const ps1Buf = readFileSync(ps1Path);
    assert.equal(ps1Buf[0], 0xef, "stillfail.ps1 keeps UTF-8 BOM");
    assert.equal(ps1Buf[1], 0xbb);
    assert.equal(ps1Buf[2], 0xbf);
    const ps1 = ps1Buf.toString("utf8");
    assert.match(ps1, /Import-Module \$_/);
    assert.match(ps1, /function Move-StationData\(\[string\] \$pick\)/);
    assert.match(ps1, /function Test-StationEvidence\(\[string\] \$dir\)/);
    assert.match(ps1, /function Assert-SafeStationTarget\(\[string\] \$full,\s*\[string\] \$context\)/);
    assert.match(ps1, /function Test-ForbiddenStationRoot\(\[string\] \$checkTarget\)/);
    assert.match(ps1, /function Test-PathInText\(\[string\] \$text,\s*\[string\] \$prefix\)/);
    assert.match(ps1, /function Repair-GitWorktrees\(/);
    assert.match(ps1, /function Purge-StationData\(\[string\] \$full\)/);
    assert.match(ps1, /function Remove-ReparseNode\(\[string\] \$p\)/);
    assert.match(ps1, /function Set-PrivateAclTree\(\[string\] \$root\)/);
    assert.match(ps1, /GetFinalPathNameByHandleW/);
    assert.match(ps1, /CreateDirectoryExclusive/);
    assert.match(ps1, /IsCloudReparsePoint/);
    assert.match(ps1, /IsMountPoint/);
    assert.match(ps1, /IsAfUnixSocket/);
    assert.match(ps1, /\[IO\.Directory\]::Move\(/);
    assert.match(ps1, /stillfail-locks/);
    assert.match(ps1, /\[IO\.FileMode\]::OpenOrCreate,\s*\[IO\.FileAccess\]::ReadWrite,\s*\[IO\.FileShare\]::None/);
    assert.match(ps1, /\$a\[0\] -eq 'move'/);
    assert.match(ps1, /SetAccessRuleProtection\(\$true,\s*\$false\)/);
    assert.match(ps1, /S-1-5-18/);
    assert.match(ps1, /S-1-5-32-544/);
    assert.match(ps1, /robocopy\.exe/);
    assert.match(ps1, /\/XJ/);
    assert.doesNotMatch(ps1, /\/XF['",\s]+\*\.sock/i, "must not exclude workspace *.sock files globally");
    assert.match(ps1, /New-Item -ItemType Junction/);
    assert.match(ps1, /disk-low\.json/);
    assert.match(ps1, /\[IO\.Directory\]::Delete\(\$p,\s*\$false\)/);

    // Ensure no PowerShell 6.2+ unsigned hex literal suffixes outside embedded C# here-strings.
    const ps1NoCSharp = ps1.replace(/@'[\s\S]*?'@/g, "");
    assert.doesNotMatch(ps1NoCSharp, /0x[0-9A-Fa-f]+u\b/, "PowerShell 5.1 does not support 0x...u literals");

    // Ensure Move-StationData and its helpers never trigger slow PS 5.1 module auto-discovery (Security/CimCmdlets/ScheduledTasks).
    const moveAreaIdx = ps1.indexOf("function Set-PrivateAcl");
    assert.ok(moveAreaIdx > 0, "expected function Set-PrivateAcl in bin/stillfail.ps1");
    const moveArea = ps1.slice(moveAreaIdx);
    for (const forbidden of [
      /\bGet-Acl\b/,
      /\bSet-Acl\b/,
      /\bGet-CimInstance\b/,
      /\bGet-ScheduledTask\b/,
      /\bStop-ScheduledTask\b/,
      /\bRegister-ScheduledTask\b/,
    ]) {
      assert.doesNotMatch(moveArea, forbidden, `Move-StationData area must not call ${forbidden}`);
    }

    const cmd = readFileSync(cmdPath, "utf8");
    assert.ok(cmd.includes("\r\n"), "stillfail.cmd keeps CRLF line endings");
    assert.match(cmd, /if \/i "%~1"=="move" goto aside/i);
    assert.match(cmd, /if \/i "%~1"=="move" goto uninstall/i);
    assert.match(cmd, /%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe/i);

    const installer = windowsInstallScript("https://ember.test", "stable", "en");
    assert.match(installer, /stillfail-locks/);
    assert.match(installer, /\[IO\.FileMode\]::OpenOrCreate,\s*\[IO\.FileAccess\]::Write,\s*\[IO\.FileShare\]::Write/);
    assert.match(installer, /Join-Path \$run \('install-tmp-' \+ \[guid\]::NewGuid\(\)\.ToString\('N'\)\)/);
    assert.match(installer, /Split-Path -Parent \$file/);
    assert.match(installer, /Split-Path -Parent \$tmp/);
    assert.match(installer, /\[IO\.Path\]::GetTempPath\(\)/);
  });

  test("PowerShell parses bin/stillfail.ps1 without syntax errors", { skip: !isWin && "Windows only" }, async () => {
    const res = await runPsCmd(
      `$errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`,
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });

  test("moves station data across volumes with private NTFS ACL, preserves *.sock, clears disk-low.json, creates junction, and moves back", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-move-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "disk-d");
      mkdirSync(join(data, "app", "bin"), { recursive: true });
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(join(data, "run"), { recursive: true });
      mkdirSync(join(data, "sessions", "s1"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      const installedPs1 = join(data, "app", "bin", "stillfail.ps1");
      copyFileSync(ps1Path, installedPs1);
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-1","name":"test"}');
      writeFileSync(join(data, "run", "disk-low.json"), '{"low":true}');
      writeFileSync(join(data, "sessions", "s1", "work.sock"), "regular-workspace-file");

      const moved = await runPs1(installedPs1, ["move", targetParent], {
        USERPROFILE: home,
        STILLFAIL_MOVE_APART: "1",
      });
      assert.equal(moved.status, 0, `stdout:\n${moved.stdout}\nstderr:\n${moved.stderr}`);
      assert.match(moved.stdout, /^100%$/m);

      const dest = join(targetParent, "stillfail");
      assert.ok(existsSync(join(dest, "mesh", "cloud.json")));
      assert.equal(readFileSync(join(dest, "sessions", "s1", "work.sock"), "utf8"), "regular-workspace-file");
      assert.ok(!existsSync(join(dest, "run", "disk-low.json")), "disk-low.json must be removed");
      assert.ok(lstatSync(data).isSymbolicLink(), "home .stillfail must be a junction");

      const aclCheck = await runPsCmd(
        `$a = [IO.Directory]::GetAccessControl('${dest.replace(/'/g, "''")}'); ` +
          `if (-not $a.AreAccessRulesProtected) { throw 'inheritance not disabled' }; ` +
          `$sids = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); ` +
          `foreach ($bad in 'S-1-1-0','S-1-5-11','S-1-5-32-545') { if ($sids -contains $bad) { throw "forbidden SID $bad" } }; ` +
          `foreach ($req in 'S-1-5-18','S-1-5-32-544') { if ($sids -notcontains $req) { throw "missing SID $req" } }; ` +
          `'OK'`,
      );
      assert.equal(aclCheck.status, 0, aclCheck.stderr || aclCheck.stdout);
      assert.equal(aclCheck.stdout.trim(), "OK");

      const same = await runPs1(join(data, "app", "bin", "stillfail.ps1"), ["move", targetParent], {
        USERPROFILE: home,
        STILLFAIL_MOVE_APART: "1",
      });
      assert.equal(same.status, 0, same.stderr);
      assert.match(same.stdout, /already in/);

      const back = await runPs1(join(data, "app", "bin", "stillfail.ps1"), ["move", home], {
        USERPROFILE: home,
        STILLFAIL_MOVE_APART: "1",
      });
      assert.equal(back.status, 0, `stdout:\n${back.stdout}\nstderr:\n${back.stderr}`);
      assert.ok(!lstatSync(data).isSymbolicLink(), "home .stillfail restored as real directory");
      assert.ok(!existsSync(dest), "old external copy removed");
      assert.ok(existsSync(join(data, "mesh", "cloud.json")));
      assert.equal(readFileSync(join(data, "sessions", "s1", "work.sock"), "utf8"), "regular-workspace-file");
    } finally {
      safeRm(root);
    }
  });

  test("same-volume move out and back tightens NTFS ACL and supports .monoid product directory", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-samevol-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".monoid");
      const targetParent = join(root, "same-vol-target");
      mkdirSync(join(data, "app", "bin"), { recursive: true });
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      const installedPs1 = join(data, "app", "bin", "stillfail.ps1");
      copyFileSync(ps1Path, installedPs1);
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-monoid"}');

      const env = { USERPROFILE: home };
      const moved = await runPs1(installedPs1, ["move", targetParent], env);
      assert.equal(moved.status, 0, `stdout:\n${moved.stdout}\nstderr:\n${moved.stderr}`);
      const dest = join(targetParent, "monoid");
      assert.ok(existsSync(join(dest, "mesh", "cloud.json")));
      assert.ok(lstatSync(data).isSymbolicLink(), "home .monoid must be a junction");

      const aclCheck = await runPsCmd(
        `$da = [IO.Directory]::GetAccessControl('${dest.replace(/'/g, "''")}'); ` +
          `$fa = [IO.File]::GetAccessControl('${join(dest, "mesh", "cloud.json").replace(/'/g, "''")}'); ` +
          `foreach ($a in $da, $fa) { ` +
          `$sids = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }); ` +
          `foreach ($bad in 'S-1-1-0','S-1-5-11','S-1-5-32-545') { if ($sids -contains $bad) { throw "forbidden SID $bad" } } ` +
          `}; 'OK'`,
      );
      assert.equal(aclCheck.status, 0, aclCheck.stderr || aclCheck.stdout);
      assert.equal(aclCheck.stdout.trim(), "OK");

      const back = await runPs1(join(data, "app", "bin", "stillfail.ps1"), ["move", home], env);
      assert.equal(back.status, 0, `stdout:\n${back.stdout}\nstderr:\n${back.stderr}`);
      assert.ok(!lstatSync(data).isSymbolicLink());
      assert.ok(existsSync(join(data, "mesh", "cloud.json")));
      assert.ok(!existsSync(dest));
    } finally {
      safeRm(root);
    }
  });

  test("enforces exit codes 2, 3, 8 for invalid args, occupied targets, and missing/dangling source", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-move-e238-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "target");
      const env = { USERPROFILE: home };
      mkdirSync(home, { recursive: true });
      mkdirSync(targetParent, { recursive: true });

      const e8Missing = await runPs1(ps1Path, ["move", targetParent], env);
      assert.equal(e8Missing.status, 8, e8Missing.stderr);

      const ghost = join(root, "ghost");
      mkdirSync(ghost, { recursive: true });
      makeJunction(data, ghost);
      safeRm(ghost);
      const e8Dangling = await runPs1(ps1Path, ["move", targetParent], env);
      assert.equal(e8Dangling.status, 8, e8Dangling.stderr);
      rmdirSync(data);
      assert.throws(() => lstatSync(data), "dangling junction must be removed");

      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-2"}');

      for (const badArg of ["relative\\path", "C:drive-relative", "\\\\server\\share", join(root, "no-such-dir"), data]) {
        const r = await runPs1(ps1Path, ["move", badArg], env);
        assert.equal(r.status, 2, `arg=${badArg} stderr=${r.stderr}`);
      }
      const nonOwn = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_DATA: join(root, "custom") });
      assert.equal(nonOwn.status, 2, nonOwn.stderr);
      const oneDrive = await runPs1(ps1Path, ["move", targetParent], { ...env, OneDrive: targetParent });
      assert.equal(oneDrive.status, 2, oneDrive.stderr);

      const occupied = join(targetParent, "stillfail");
      mkdirSync(occupied, { recursive: true });
      writeFileSync(join(occupied, "keep.txt"), "busy");
      const e3 = await runPs1(ps1Path, ["move", targetParent], env);
      assert.equal(e3.status, 3, e3.stderr);
    } finally {
      safeRm(root);
    }
  });

  test("enforces exit codes 4, 5, and 6 for insufficient space, process query failure, and copy failure", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-move-e46-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "target");
      const env = { USERPROFILE: home, STILLFAIL_MOVE_APART: "1" };
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-46"}');

      const e4 = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_MOVE_FREE_BYTES: "1024" });
      assert.equal(e4.status, 4, e4.stderr);

      const e5Proc = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_MOVE_FAIL_PROC_QUERY: "1" });
      assert.equal(e5Proc.status, 5, e5Proc.stderr);
      assert.ok(existsSync(join(data, "mesh", "cloud.json")), "source must remain untouched on process query failure");

      const e6 = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_MOVE_FAIL_COPY: "1" });
      assert.equal(e6.status, 6, e6.stderr);
      assert.ok(existsSync(join(data, "mesh", "cloud.json")));
    } finally {
      safeRm(root);
    }
  });

  test("enforces exit code 7 on idle startedAt=0, rolls back with live restart, and preserves quarantine when rollback restart also fails", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-move-e7-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "target");
      const occupied = join(targetParent, "stillfail");
      const logFile = join(root, "start-log.txt");
      const startHelper = join(root, "start-helper.ps1");
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-7"}');

      // Case 1: 1st call writes idle startedAt=0; rollback call writes fresh startedAt -> clean rollback & quarantine deleted.
      writeFileSync(
        startHelper,
        [
          `Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility`,
          `$data = '${data.replace(/'/g, "''")}'`,
          `$log = '${logFile.replace(/'/g, "''")}'`,
          `$runDir = Join-Path $data 'run'`,
          `New-Item -ItemType Directory -Force -Path $runDir | Out-Null`,
          `$item = Get-Item -LiteralPath $data -Force`,
          `if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {`,
          `  (@{ startedAt = 0; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `  Add-Content -LiteralPath $log -Value 'first'`,
          `} else {`,
          `  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000`,
          `  (@{ startedAt = $nowMs; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `  Add-Content -LiteralPath $log -Value 'rollback'`,
          `}`,
          `exit 0`,
        ].join("\r\n"),
      );

      const startCmd = `"${psExe}" -InputFormat None -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${startHelper}"`;
      const e7 = await runPs1(ps1Path, ["move", targetParent], {
        USERPROFILE: home,
        STILLFAIL_MOVE_APART: "1",
        STILLFAIL_MOVE_START_CMD: startCmd,
        STILLFAIL_MOVE_WAIT: "2",
      });
      assert.equal(e7.status, 7, `stdout:\n${e7.stdout}\nstderr:\n${e7.stderr}`);
      const logLines = readFileSync(logFile, "utf8").trim().split(/\r?\n/);
      assert.deepEqual(logLines, ["first", "rollback"], "must run start at target (rejected for startedAt=0) and restart after rollback");
      const rolledStation = JSON.parse(readFileSync(join(data, "run", "station.json"), "utf8")) as { startedAt: number; pid: number };
      assert.ok(rolledStation.startedAt > 0, "rollback restart must have written fresh startedAt");
      assert.equal(rolledStation.pid, process.pid);
      assert.ok(!lstatSync(data).isSymbolicLink(), "rolled back to real directory");
      assert.ok(existsSync(join(data, "mesh", "cloud.json")));
      assert.ok(!existsSync(occupied), "failed target copy cleaned up");

      // Case 2: Both target start AND rollback restart write startedAt=0 -> exit 7 and .rollback-* quarantine preserved.
      const failBothHelper = join(root, "start-fail-both.ps1");
      writeFileSync(
        failBothHelper,
        [
          `Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility`,
          `$data = '${data.replace(/'/g, "''")}'`,
          `$runDir = Join-Path $data 'run'`,
          `New-Item -ItemType Directory -Force -Path $runDir | Out-Null`,
          `(@{ startedAt = 0; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `exit 0`,
        ].join("\r\n"),
      );
      const failBothCmd = `"${psExe}" -InputFormat None -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${failBothHelper}"`;
      const e7Keep = await runPs1(ps1Path, ["move", targetParent], {
        USERPROFILE: home,
        STILLFAIL_MOVE_APART: "1",
        STILLFAIL_MOVE_START_CMD: failBothCmd,
        STILLFAIL_MOVE_WAIT: "1",
      });
      assert.equal(e7Keep.status, 7, `stdout:\n${e7Keep.stdout}\nstderr:\n${e7Keep.stderr}`);
      const quarantineEntries = readdirSync(targetParent).filter((name) => name.startsWith("stillfail.rollback-"));
      assert.ok(quarantineEntries.length > 0, `expected preserved quarantine dir in ${targetParent}, got: ${readdirSync(targetParent).join(", ")}`);
      for (const q of quarantineEntries) safeRm(join(targetParent, q));

      // Case 3: Quarantine rename of $to fails (locked file in $to) -> original $fullOwn STILL restored, $to preserved & named in stderr.
      // Spawn the file-lock holder from Node (not as a child of start-lock-target.ps1) so stillfail.ps1's cmd.exe pipe never inherits handles.
      const lockHolderRef: { proc: ReturnType<typeof spawn> | null } = { proc: null };
      const lockSrv = createServer(async (req, res) => {
        if (req.url === "/lock") {
          try {
            const holdTarget = join(occupied, "mesh", "cloud.json");
            const proc = spawn(
              psExe,
              [
                "-InputFormat",
                "None",
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                `$fs = [IO.File]::Open('${holdTarget.replace(/'/g, "''")}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); ` +
                  `[Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); ` +
                  `[Threading.Thread]::Sleep(60000); $fs.Dispose()`,
              ],
              { env: winEnv({}), stdio: ["ignore", "pipe", "pipe"] },
            );
            lockHolderRef.proc = proc;
            const [chunk] = (await once(proc.stdout!, "data")) as [Buffer];
            if (!/locked/.test(chunk.toString("utf8"))) {
              throw new Error(`unexpected lockHolder output: ${chunk.toString("utf8")}`);
            }
            res.writeHead(200);
            res.end("ok");
          } catch (err) {
            res.writeHead(500);
            res.end(String(err));
          }
          return;
        }
        res.writeHead(404);
        res.end();
      });
      lockSrv.listen(0, "127.0.0.1");
      await once(lockSrv, "listening");
      const lockPort = (lockSrv.address() as { port: number }).port;

      const lockTargetHelper = join(root, "start-lock-target.ps1");
      writeFileSync(
        lockTargetHelper,
        [
          `Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility`,
          `$data = '${data.replace(/'/g, "''")}'`,
          `$runDir = Join-Path $data 'run'`,
          `New-Item -ItemType Directory -Force -Path $runDir | Out-Null`,
          `$item = Get-Item -LiteralPath $data -Force`,
          `if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {`,
          `  [Net.WebRequest]::Create('http://127.0.0.1:${lockPort}/lock').GetResponse().Close()`,
          `  (@{ startedAt = 0; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `} else {`,
          `  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000`,
          `  (@{ startedAt = $nowMs; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `}`,
          `exit 0`,
        ].join("\r\n"),
      );
      try {
        const lockTargetCmd = `"${psExe}" -InputFormat None -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${lockTargetHelper}"`;
        const e7Locked = await runPs1(ps1Path, ["move", targetParent], {
          USERPROFILE: home,
          STILLFAIL_MOVE_APART: "1",
          STILLFAIL_MOVE_START_CMD: lockTargetCmd,
          STILLFAIL_MOVE_WAIT: "1",
        });
        assert.equal(e7Locked.status, 7, `stdout:\n${e7Locked.stdout}\nstderr:\n${e7Locked.stderr}`);
        assert.ok(!lstatSync(data).isSymbolicLink(), "original home .stillfail must still be restored when quarantine rename fails");
        assert.ok(existsSync(join(data, "mesh", "cloud.json")), "original data must be intact");
        assert.ok(existsSync(occupied), "un-quarantined moved copy must remain preserved");
        const lockedRestartStation = JSON.parse(readFileSync(join(data, "run", "station.json"), "utf8")) as { startedAt: number; pid: number };
        assert.ok(lockedRestartStation.startedAt > 0, "restored original station must have fresh startedAt");
        assert.equal(lockedRestartStation.pid, process.pid);
        const occNative = realpathSync.native(occupied).toLowerCase();
        const preservedLine = e7Locked.stderr.match(/^stillfail move: rollback incomplete; preserved copies:.*$/m);
        assert.ok(preservedLine, `stderr must include preserved copies line:\n${e7Locked.stderr}`);
        assert.ok(
          preservedLine[0].toLowerCase().includes(occNative) || preservedLine[0].toLowerCase().includes(occupied.toLowerCase()),
          `preserved copies line must name target copy (${occNative}):\n${preservedLine[0]}`,
        );
      } finally {
        const lh = lockHolderRef.proc;
        if (lh && lh.exitCode === null) {
          const closed = once(lh, "close");
          try {
            lh.kill();
          } catch {}
          await closed;
        }
        lockSrv.close();
      }
      safeRm(occupied);

      // Case 4: Original $fullOwn is occupied by a newly created directory during rollback -> must not overwrite intruder,
      // must not start station inside intruder, and must preserve & list both .moved-* and .rollback-* copies.
      const home4 = join(root, "home4");
      const data4 = join(home4, ".stillfail");
      const target4 = join(root, "target4");
      mkdirSync(join(data4, "mesh"), { recursive: true });
      mkdirSync(target4, { recursive: true });
      writeFileSync(join(data4, "mesh", "cloud.json"), '{"workspace":"ws-7-case4"}');
      const helper4 = join(root, "start-helper-4.ps1");
      writeFileSync(
        helper4,
        [
          `Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility`,
          `$data = '${data4.replace(/'/g, "''")}'`,
          `$runDir = Join-Path $data 'run'`,
          `New-Item -ItemType Directory -Force -Path $runDir | Out-Null`,
          `$item = Get-Item -LiteralPath $data -Force`,
          `if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {`,
          `  (@{ startedAt = 0; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `} else {`,
          `  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000`,
          `  (@{ startedAt = $nowMs; pid = ${process.pid} } | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $runDir 'station.json')`,
          `}`,
          `exit 0`,
        ].join("\r\n"),
      );
      const cmd4 = `"${psExe}" -InputFormat None -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${helper4}"`;
      const e7Occ = await runPs1(ps1Path, ["move", target4], {
        USERPROFILE: home4,
        STILLFAIL_MOVE_APART: "1",
        STILLFAIL_MOVE_START_CMD: cmd4,
        STILLFAIL_MOVE_WAIT: "1",
        STILLFAIL_MOVE_OCCUPY_ON_ROLLBACK: "1",
      });
      assert.equal(e7Occ.status, 7, `stdout:\n${e7Occ.stdout}\nstderr:\n${e7Occ.stderr}`);
      assert.equal(readFileSync(join(data4, "intruder.txt"), "utf8"), "occupied", "intruder directory must not be overwritten");
      assert.ok(!existsSync(join(data4, "run", "station.json")), "must not restart station inside intruder directory");
      const movedEntries = readdirSync(home4).filter((name) => name.startsWith(".stillfail.moved-"));
      const rollbackEntries = readdirSync(target4).filter((name) => name.startsWith("stillfail.rollback-"));
      assert.equal(movedEntries.length, 1, `expected preserved .moved-* dir in ${home4}, got: ${readdirSync(home4).join(", ")}`);
      assert.equal(rollbackEntries.length, 1, `expected preserved .rollback-* dir in ${target4}, got: ${readdirSync(target4).join(", ")}`);
      assert.ok(existsSync(join(home4, movedEntries[0], "mesh", "cloud.json")), "original data must be intact in .moved-*");
      const preservedLine4 = e7Occ.stderr.match(/^stillfail move: rollback incomplete; preserved copies:.*$/m);
      assert.ok(preservedLine4, `stderr must include preserved copies line:\n${e7Occ.stderr}`);
      const lowerLine4 = preservedLine4[0].toLowerCase();
      assert.ok(lowerLine4.includes(movedEntries[0].toLowerCase()), `preserved copies line must list ${movedEntries[0]}:\n${preservedLine4[0]}`);
      assert.ok(lowerLine4.includes(rollbackEntries[0].toLowerCase()), `preserved copies line must list ${rollbackEntries[0]}:\n${preservedLine4[0]}`);
    } finally {
      safeRm(root);
    }
  });

  test("preserves external nested junction and remaps internal nested junction across cross-volume and same-volume moves", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-nested-junc-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "disk-f");
      const externalDir = join(root, "external-keep");
      const env = { USERPROFILE: home };
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(join(data, "sessions", "s1"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      mkdirSync(externalDir, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-nested"}');
      writeFileSync(join(data, "sessions", "s1", "inside.txt"), "internal-ok");
      writeFileSync(join(externalDir, "hello.txt"), "external-ok");
      makeJunction(join(data, "ext-link"), externalDir);
      makeJunction(join(data, "in-link"), join(data, "sessions", "s1"));

      // Cross-volume move out
      const moved = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_MOVE_APART: "1" });
      assert.equal(moved.status, 0, `stdout:\n${moved.stdout}\nstderr:\n${moved.stderr}`);
      const dest = join(targetParent, "stillfail");
      assert.ok(lstatSync(join(dest, "ext-link")).isSymbolicLink());
      assert.equal(readFileSync(join(dest, "ext-link", "hello.txt"), "utf8"), "external-ok");
      assert.ok(lstatSync(join(dest, "in-link")).isSymbolicLink());
      assert.equal(readFileSync(join(dest, "in-link", "inside.txt"), "utf8"), "internal-ok");
      assert.equal(
        realpathSync.native(join(dest, "in-link")).toLowerCase(),
        realpathSync.native(join(dest, "sessions", "s1")).toLowerCase(),
        "cross-volume internal junction must resolve to new dest sessions/s1",
      );

      // Same-volume move back
      const back = await runPs1(ps1Path, ["move", home], env);
      assert.equal(back.status, 0, `stdout:\n${back.stdout}\nstderr:\n${back.stderr}`);
      assert.ok(lstatSync(join(data, "in-link")).isSymbolicLink());
      assert.equal(readFileSync(join(data, "in-link", "inside.txt"), "utf8"), "internal-ok");
      assert.equal(
        realpathSync.native(join(data, "in-link")).toLowerCase(),
        realpathSync.native(join(data, "sessions", "s1")).toLowerCase(),
        "same-volume move-back internal junction must resolve to home .stillfail/sessions/s1",
      );
    } finally {
      safeRm(root);
    }
  });

  test("post-commit old copy cleanup failure warns and exits 0 without rolling back", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-postcommit-"));
    let holder: ReturnType<typeof spawn> | null = null;
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const diskB = join(root, "disk-b");
      const diskC = join(root, "disk-c");
      const env = { USERPROFILE: home, STILLFAIL_MOVE_APART: "1" };
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(diskB, { recursive: true });
      mkdirSync(diskC, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-postcommit"}');
      writeFileSync(join(data, "mesh", "hold.txt"), "held-file");

      const toB = await runPs1(ps1Path, ["move", diskB], env);
      assert.equal(toB.status, 0, toB.stderr);
      const bDest = join(diskB, "stillfail");
      const heldPath = join(bDest, "mesh", "hold.txt");

      // Hold FileShare.Read on B's hold.txt; signal readiness via stdout (event-driven, zero setTimeout).
      holder = spawn(
        psExe,
        [
          "-InputFormat",
          "None",
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `$fs = [IO.File]::Open('${heldPath.replace(/'/g, "''")}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); ` +
            `[Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); ` +
            `[Threading.Thread]::Sleep(30000); $fs.Dispose()`,
        ],
        { env: winEnv({}), stdio: ["ignore", "pipe", "pipe"] },
      );
      const [chunk] = (await once(holder.stdout!, "data")) as [Buffer];
      assert.match(chunk.toString("utf8"), /locked/);

      const toC = await runPs1(ps1Path, ["move", diskC], env);
      assert.equal(toC.status, 0, `expected exit 0 after commit, got ${toC.status}\nstdout:\n${toC.stdout}\nstderr:\n${toC.stderr}`);
      assert.match(toC.stderr, /warning:.*could not remove old copy/i);
      const cDest = join(diskC, "stillfail");
      assert.ok(existsSync(join(cDest, "mesh", "cloud.json")), "C copy must remain intact");
      assert.equal(readFileSync(join(cDest, "mesh", "hold.txt"), "utf8"), "held-file");
      assert.ok(lstatSync(data).isSymbolicLink());
      assert.equal(realpathSync.native(data).toLowerCase(), realpathSync.native(cDest).toLowerCase(), "junction must point to C");
    } finally {
      if (holder && holder.exitCode === null) {
        const closed = once(holder, "close");
        try {
          holder.kill();
        } catch {}
        await closed;
      }
      safeRm(root);
    }
  });

  test("uninstall --purge removes read-only junction and moved target, refuses unverified or offline targets", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-purge-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "disk-e");
      const outside = join(root, "outside-keep");
      const env = { USERPROFILE: home };
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-3"}');
      writeFileSync(join(outside, "keep.txt"), "do-not-delete");

      const moved = await runPs1(ps1Path, ["move", targetParent], { ...env, STILLFAIL_MOVE_APART: "1" });
      assert.equal(moved.status, 0, moved.stderr);
      const dest = join(targetParent, "stillfail");
      const nested = join(dest, "nested-link");
      makeJunction(nested, outside);
      const ro = await runPsCmd(
        `foreach ($p in '${data.replace(/'/g, "''")}','${nested.replace(/'/g, "''")}') { ` +
          `$i = [IO.DirectoryInfo]::new($p); $i.Attributes = $i.Attributes -bor [IO.FileAttributes]::ReadOnly }`,
      );
      assert.equal(ro.status, 0, ro.stderr);

      const purged = await runPs1(ps1Path, ["uninstall", "--purge"], { ...env, STILLFAIL_DATA: data });
      assert.equal(purged.status, 0, purged.stderr);
      assert.throws(() => lstatSync(data), "junction node itself must be completely removed");
      assert.ok(!existsSync(dest), "moved data removed");
      assert.ok(existsSync(join(outside, "keep.txt")), "nested junction target must not be deleted");

      // Unverified bystander junction -> exit 2, untouched
      const bystander = join(root, "important-docs");
      mkdirSync(bystander, { recursive: true });
      writeFileSync(join(bystander, "secret.txt"), "must-survive");
      makeJunction(data, bystander);
      const refused = await runPs1(ps1Path, ["uninstall", "--purge"], { ...env, STILLFAIL_DATA: data });
      assert.equal(refused.status, 2, refused.stderr);
      assert.ok(lstatSync(data).isSymbolicLink());
      assert.equal(readFileSync(join(bystander, "secret.txt"), "utf8"), "must-survive");
      rmdirSync(data);

      // Offline / dangling junction -> exit 2, junction kept untouched
      const offline = join(root, "offline-disk", "stillfail");
      mkdirSync(offline, { recursive: true });
      makeJunction(data, offline);
      safeRm(offline);
      const offlineRes = await runPs1(ps1Path, ["uninstall", "--purge"], { ...env, STILLFAIL_DATA: data });
      assert.equal(offlineRes.status, 2, offlineRes.stderr);
      assert.ok(lstatSync(data).isSymbolicLink(), "offline junction must remain untouched");
    } finally {
      safeRm(root);
    }
  });

  test("out-of-tree shared/exclusive file lock coordinates move and concurrent installers", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-lock-"));
    try {
      const home = join(root, "home");
      const data = join(home, ".stillfail");
      const targetParent = join(root, "target");
      mkdirSync(join(data, "mesh"), { recursive: true });
      mkdirSync(targetParent, { recursive: true });
      writeFileSync(join(data, "mesh", "cloud.json"), '{"workspace":"ws-lock"}');

      // 1) Move side: both Write/Write (installer) and ReadWrite/None (move) block stillfail move with exit 5.
      for (const mode of [
        { access: "Write", share: "Write" },
        { access: "ReadWrite", share: "None" },
      ]) {
        const res = await runPsCmd(
          `$norm = [IO.Path]::GetFullPath('${data.replace(/'/g, "''")}').TrimEnd('\\','/').ToLowerInvariant(); ` +
            `$sha = [Security.Cryptography.SHA256]::Create(); ` +
            `$b = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($norm)); $sha.Dispose(); ` +
            `$lockBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }; ` +
            `$lockDir = Join-Path $lockBase 'stillfail-locks'; ` +
            `New-Item -ItemType Directory -Force -Path $lockDir | Out-Null; ` +
            `$lockFile = Join-Path $lockDir ('data-' + ([BitConverter]::ToString($b).Replace('-','').ToLowerInvariant().Substring(0,32)) + '.lock'); ` +
            `$fs = New-Object IO.FileStream($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::${mode.access}, [IO.FileShare]::${mode.share}); ` +
            `try { ` +
            `  $env:USERPROFILE = '${home.replace(/'/g, "''")}'; ` +
            `  & '${psExe.replace(/'/g, "''")}' -InputFormat None -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${ps1Path.replace(/'/g, "''")}' move '${targetParent.replace(/'/g, "''")}'; ` +
            `  exit $LASTEXITCODE ` +
            `} finally { $fs.Dispose() }`,
        );
        assert.equal(res.status, 5, `mode=${mode.access}/${mode.share} expected exit 5, got ${res.status}: ${res.stderr || res.stdout}`);
        assert.ok(existsSync(join(data, "mesh", "cloud.json")));
      }

      // 2) Installer side: extract the real lock snippet from windowsInstallScript() and verify:
      //    - Exclusive ReadWrite/None (move running) -> Fail 'a station move is currently running for this station'
      //    - Shared Write/Write (another installer running) -> succeeds immediately without blocking
      const installer = windowsInstallScript("https://ember.test", "stable", "en");
      const lockMatch = installer.match(/if \(-not \$env:STILLFAIL_INSTALLER_HANDED\) \{[\s\S]*?Fail \('cannot open station lock '[\s\S]*?\r?\n\s*\}\r?\n\s*\}\r?\n\s*\}\r?\n\}/);
      assert.ok(lockMatch, "could not locate installer lock block in windowsInstallScript()");
      const snippet = lockMatch[0];

      const blockedInstaller = await runPsCmd(
        `$data = '${data.replace(/'/g, "''")}'; $tells = @{ why = '' }; $moveLock = $null; ` +
          `function Fail([string]$m) { [Console]::Error.WriteLine($m); exit 9 }; ` +
          `$norm = [IO.Path]::GetFullPath($data).TrimEnd('\\','/').ToLowerInvariant(); ` +
          `$sha = [Security.Cryptography.SHA256]::Create(); $b = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($norm)); $sha.Dispose(); ` +
          `$lockBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }; ` +
          `$lockDir = Join-Path $lockBase 'stillfail-locks'; New-Item -ItemType Directory -Force -Path $lockDir | Out-Null; ` +
          `$lockFile = Join-Path $lockDir ('data-' + ([BitConverter]::ToString($b).Replace('-','').ToLowerInvariant().Substring(0,32)) + '.lock'); ` +
          `$holder = New-Object IO.FileStream($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); ` +
          `try { ${snippet} } finally { if ($moveLock) { $moveLock.Dispose() }; $holder.Dispose() }`,
      );
      assert.equal(blockedInstaller.status, 9, `expected Fail exit 9, got ${blockedInstaller.status}: ${blockedInstaller.stderr}`);
      assert.match(blockedInstaller.stderr, /a station move is currently running for this station/);

      const concurrentInstaller = await runPsCmd(
        `$data = '${data.replace(/'/g, "''")}'; $tells = @{ why = '' }; $moveLock = $null; ` +
          `function Fail([string]$m) { [Console]::Error.WriteLine($m); exit 9 }; ` +
          `$norm = [IO.Path]::GetFullPath($data).TrimEnd('\\','/').ToLowerInvariant(); ` +
          `$sha = [Security.Cryptography.SHA256]::Create(); $b = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($norm)); $sha.Dispose(); ` +
          `$lockBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }; ` +
          `$lockDir = Join-Path $lockBase 'stillfail-locks'; New-Item -ItemType Directory -Force -Path $lockDir | Out-Null; ` +
          `$lockFile = Join-Path $lockDir ('data-' + ([BitConverter]::ToString($b).Replace('-','').ToLowerInvariant().Substring(0,32)) + '.lock'); ` +
          `$holder = New-Object IO.FileStream($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::Write, [IO.FileShare]::Write); ` +
          `try { ${snippet}; if (-not $moveLock) { throw 'lock not acquired' }; Write-Output 'SHARED_OK' } finally { if ($moveLock) { $moveLock.Dispose() }; $holder.Dispose() }`,
      );
      assert.equal(concurrentInstaller.status, 0, concurrentInstaller.stderr || concurrentInstaller.stdout);
      assert.equal(concurrentInstaller.stdout.trim(), "SHARED_OK");
    } finally {
      safeRm(root);
    }
  });

  test("install-windows.ts places temp dir on data volume when TEMP is unwritable", { skip: !isWin && "Windows only" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-win-inst-tmp-"));
    try {
      const data = join(root, ".stillfail");
      const badTemp = join(root, "not-a-dir");
      mkdirSync(data, { recursive: true });
      writeFileSync(badTemp, "file-blocking-temp");

      const installer = windowsInstallScript("https://ember.test", "stable", "en");
      const m = installer.match(/if \(Test-Path -LiteralPath \$data -PathType Container\) \{[\s\S]*?New-Item -ItemType Directory -Force \$tmp \| Out-Null\r?\n\}/);
      assert.ok(m, "could not locate $tmp selection block in windowsInstallScript()");
      const snippet =
        `$data = '${data.replace(/'/g, "''")}'; $run = Join-Path $data 'run'; $tmp = $null;\n` +
        `${m[0]}\n` +
        `Write-Output $tmp; Remove-Item -LiteralPath $tmp -Recurse -Force`;
      const res = await runPsCmd(snippet, { TEMP: badTemp, TMP: badTemp });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.ok(res.stdout.trim().startsWith(join(data, "run", "install-tmp-")), `unexpected tmp: ${res.stdout}`);
    } finally {
      safeRm(root);
    }
  });
});
