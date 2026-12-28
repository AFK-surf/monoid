// install-waiting.test.ts's rules on Windows: the whole installer in a real PowerShell, twice at once, one of them
// waiting for a person. What it would do to the machine (its scheduled task, a person at the console) is this test's
// to answer: each asks the test's server, and goes on as that says.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { windowsInstallScript } from "../src/install-windows.ts";

const skip = (process.platform !== "win32" || process.arch !== "x64") && "Windows x64 alone";
const WAITS = /Another installer \(pid \d+\) is at work/;

/** The release: a station whose `enroll` asks the server how it goes, by its code (its answer the exit code), and joins on 0. */
const STATION = `
using System; using System.IO; using System.Net;
static class Station {
  static int Main(string[] a) {
    if (a.Length < 3 || a[0] != "enroll") return 0;
    int code = int.Parse(new WebClient().DownloadString(a[1] + "/enroll?" + a[2]));
    if (code != 0) return code;
    string mesh = Path.Combine(a[Array.IndexOf(a, "--data") + 1], "mesh");
    Directory.CreateDirectory(mesh);
    File.WriteAllText(Path.Combine(mesh, "cloud.json"), "{\\"workspace\\":\\"w1\\"}");
    return 0;
  }
}`;
let made: string | undefined;
function release(): string {
  if (made) return made;
  made = mkdtempSync(join(tmpdir(), "install-waiting-release-"));
  const bin = join(made, "stillfail", "mesh", "target", "release");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(made, "stillfail", "bin"));
  writeFileSync(join(made, "stillfail", "VERSION"), "newnewnew\n");
  // (this very Node, which the installer finds on PATH)
  writeFileSync(join(made, "stillfail", "NODE_VERSION"), `${process.versions.node}\n`);
  writeFileSync(join(made, "stillfail", "bin", "stillfail.cmd"), "@exit /b 0\r\n");
  writeFileSync(join(made, "station.cs"), STATION);
  for (const name of ["stillfail-station.exe", "stillfail-station-w.exe"])
    execFileSync(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", "/platform:x64", `/out:${join(bin, name)}`, join(made, "station.cs")]);
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Import-Module Microsoft.PowerShell.Utility; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${join(made, "stillfail")}', '${join(made, "release.zip")}', 'Optimal', $true)`]);
  return made;
}
after(() => { if (made) rmSync(made, { recursive: true, force: true }); });

/** What stands for the machine and the person: the cmdlets of tasks, the console's question, a sleep (of whole
 * seconds: over as the test answers; a shorter one at once). */
const AROUND = `
param([string]$Script, [string]$Code)
# (by name, before the first cmdlet, as the installer does: else PowerShell searches every module of the machine for it)
Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility
$say = { param($what) (New-Object Net.WebClient).DownloadString("$env:TEST_SERVER/$what") }
function Nothing { }
# (its station says it started, by a process that runs: this one)
function Started {
  & $say "start?$PID" | Out-Null
  [IO.File]::WriteAllText("$env:STILLFAIL_DATA\\run\\station.json", (@{ pid = $PID; startedAt = [DateTime]::UtcNow.Ticks } | ConvertTo-Json -Compress))
}
# (aliases: the installer imports the tasks' module, whose functions would go before these)
foreach ($name in 'Get', 'Export', 'Stop', 'Unregister', 'Register') { Set-Alias "$name-ScheduledTask" Nothing -Scope Global }
foreach ($name in 'Action', 'Trigger', 'SettingsSet', 'Principal') { Set-Alias "New-ScheduledTask$name" Nothing -Scope Global }
Set-Alias Start-ScheduledTask Started -Scope Global
function Read-Host { & $say "code?$env:TEST_NAME" }
function Start-Sleep([int]$Seconds, [int]$Milliseconds) {
  if ($Seconds -and (& $say "sleep?$env:TEST_NAME") -eq 'end') { [Console]::Out.WriteLine('waits for another'); [Environment]::Exit(99) }
}
if ($env:TEST_FULL) {
  function New-Item([string]$ItemType, [switch]$Force, [string]$Path) {
    if ($Path -like '*install.lock') { throw (New-Object IO.IOException 'There is not enough space on the disk.') }
    Microsoft.PowerShell.Management\\New-Item -ItemType $ItemType -Force:$Force -Path $Path
  }
}
& $Script $Code
exit $LASTEXITCODE
`;

/**
 * A machine with no station yet. An ask waits for its answer (`answers`) where the test gave none beforehand. Its cloud
 * takes how an installer gets on by the key it gives each `arrived` (`1`, `2` … as hex), never answering that where
 * `silent`; one `old` gives none.
 */
async function twoAt(context: TestContext, cloud: "new" | "old" | "silent" = "old") {
  const zip = readFileSync(join(release(), "release.zip"));
  const dir = mkdtempSync(join(tmpdir(), "install-waiting-"));
  const data = join(dir, "data");
  const answers = new Map<string, string>();
  const asked: string[] = [];
  const open = new Map<string, (text: string) => void>();
  const heard = new Map<string, () => void>();
  const told: { slot: string; install: string; k: number; step: string; reason?: string }[] = [];
  let arrived = 0;
  let look = () => {};
  const steps = (run: number) => told.filter((t) => Number(t.install) === run).sort((a, b) => a.k - b.k).map((t) => [t.slot, t.k, t.step, ...(t.reason ? [t.reason] : [])].join(" "));
  const server = createServer((req, res) => {
    if (req.url === "/v1/pair/arrived" && cloud !== "old") {
      req.resume();
      return void res.end(JSON.stringify({ ok: true, install: `${++arrived}`.padStart(32, "0") }));
    }
    if (req.url === "/v1/pair/install") {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        told.push(JSON.parse(body));
        look();
        if (cloud !== "silent") res.end('{"ok":true}');
      });
      return;
    }
    const what = decodeURIComponent(req.url!.slice(1));
    if (what.startsWith("releases/")) return void res.end(zip);
    if (what.startsWith("v1/")) return void res.end("{}");
    asked.push(what);
    const known = answers.get(what) ?? answers.get(what.split("?")[0]!);
    if (known !== undefined) return void res.end(known);
    open.set(what, (text) => res.end(text));
    heard.get(what)?.();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const file = join(dir, "install.ps1");
  const around = join(dir, "around.ps1");
  writeFileSync(file, `\ufeff${windowsInstallScript(url, "stable", "en")}`);
  writeFileSync(around, AROUND);
  const under: (() => void)[] = [];
  const said: (() => string)[] = [];
  context.after(() => {
    // (one that timed out says nothing by itself)
    if (!(context as TestContext & { passed?: boolean }).passed) console.error([`asked: ${asked.join(", ")}`, ...said.map((of) => of())].join("\n"));
    for (const end of under) end();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const kept = Object.fromEntries(["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "PATH", "Path", "PATHEXT", "ComSpec", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "PROCESSOR_ARCHITECTURE", "ProgramFiles", "ProgramData"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  /** An installer, named for what it asks by; `closed` ends it as closing its window does. */
  const at = (name: string, code: string, more: Record<string, string> = {}) => {
    const env = {
      ...kept, USERPROFILE: dir, LOCALAPPDATA: join(dir, "local"), APPDATA: join(dir, "roaming"), TEST_SERVER: url, TEST_NAME: name,
      STILLFAIL_DATA: data, STILLFAIL_TASK: "stillfail install-waiting test", STILLFAIL_BIN: join(dir, "bin"), STILLFAIL_NO_RESCUE: "1", ...more,
    } as unknown as NodeJS.ProcessEnv;
    const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", around, file, code], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let ended = false;
    let look = () => {};
    const hears = (d: Buffer) => { out += d; look(); };
    child.stdout.on("data", hears);
    child.stderr.on("data", hears);
    const end = new Promise<number | null>((r) => child.on("exit", (c) => { ended = true; look(); r(c); }));
    const hearing = (ok: () => boolean, what: string, on: (again: () => void) => void) => new Promise<void>((resolve, reject) => {
      const again = () => { if (ok()) resolve(); else if (ended) reject(new Error(`ended before ${what}: ${out}`)); };
      look = again;
      on(again);
      again();
    });
    said.push(() => `${name}, ${ended ? "ended" : "running"}: ${out}`);
    under.push(() => { if (!ended) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)]); });
    return {
      pid: child.pid!, end, out: () => out,
      closed: () => { child.kill(); return end; },
      says: (what: RegExp) => hearing(() => what.test(out), String(what), () => {}),
      asks: (what: string) => hearing(() => open.has(what), what, (again) => heard.set(what, again)),
    };
  };
  return {
    data, at, asked, told,
    /** What run `run` said of how it gets on, once it said `count` things. */
    said: (run: number, count: number) => new Promise<string[]>((resolve) => {
      look = () => { if (steps(run).length >= count) resolve(steps(run)); };
      look();
    }),
    /** What an ask is answered from now on, one open already at once. */
    answers: (what: string, text: string) => { answers.set(what, text); open.get(what)?.(text); open.delete(what); },
    /** One whole station: the release in place, joined, started, nothing of an installer's left. */
    whole: () => {
      assert.equal(readFileSync(join(data, "app", "VERSION"), "utf8"), "newnewnew\n");
      assert.ok(existsSync(join(data, "app", "mesh", "target", "release", "stillfail-station-w.exe")));
      assert.ok(existsSync(join(data, "app", "node", "node.exe")));
      assert.deepEqual(readdirSync(join(data, "node")), [`v${process.versions.node}`]);
      assert.ok(existsSync(join(data, "mesh", "cloud.json")));
      assert.ok(!existsSync(join(data, "run", "install.lock")), "the lock is let go of");
      assert.ok(asked.some((a) => a.startsWith("start?")), "started");
      assert.deepEqual(readdirSync(data).filter((n) => /^app\.(?!old)/.test(n)), []);
    },
  };
}

test("a Windows installer asking for another code holds up no other, and once given one leaves one whole station", { skip }, async (context) => {
  const t = await twoAt(context);
  t.answers("enroll?OVER42", "3");
  t.answers("enroll", "0");
  t.answers("start", "");
  t.answers("sleep", "end");
  const first = t.at("first", "OVER42");
  await first.asks("code?first");
  assert.ok(!existsSync(join(t.data, "node")), "its Node goes among the kept ones under the lock alone");
  const second = t.at("second", "K7M4X2");
  assert.equal(await second.end, 0, second.out());
  assert.doesNotMatch(second.out(), WAITS);
  t.whole();
  t.answers("code?first", "K7M4X3");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("a Windows installer waiting for a yes in the app holds up no other", { skip }, async (context) => {
  const t = await twoAt(context);
  t.answers("enroll?K7M4X2", "0");
  t.answers("start", "");
  t.answers("sleep", "end");
  const first = t.at("first", "ASK234");
  await first.asks("enroll?ASK234");
  const second = t.at("second", "K7M4X2");
  assert.equal(await second.end, 0, second.out());
  t.whole();
  t.answers("enroll?ASK234", "0");
  assert.equal(await first.end, 0, first.out());
  t.whole();
});

test("a Windows installer whose window was closed holds up no other", { skip }, async (context) => {
  const t = await twoAt(context);
  t.answers("enroll?K7M4X2", "0");
  t.answers("start", "");
  t.answers("sleep", "end");
  const first = t.at("first", "ASK234");
  await first.asks("enroll?ASK234");
  await first.closed();
  const second = t.at("second", "K7M4X2");
  assert.equal(await second.end, 0, second.out());
  t.whole();
});

test("while one puts the Windows station in place, one given its code meanwhile says it waits and then goes on", { skip }, async (context) => {
  const t = await twoAt(context);
  t.answers("enroll?OVER42", "3");
  t.answers("enroll", "0");
  t.answers("sleep?second", "end");
  const first = t.at("first", "OVER42");
  await first.asks("code?first");
  const second = t.at("second", "K7M4X2");
  await second.asks(`start?${second.pid}`);
  const before = t.asked.length;
  t.answers("code?first", "K7M4X3");
  await first.says(WAITS);
  assert.ok(first.out().includes(`(pid ${second.pid})`), first.out());
  assert.deepEqual(t.asked.slice(before).filter((a) => !a.startsWith("sleep?")), ["enroll?K7M4X3"], "its own joining alone");
  t.answers("start", "");
  t.answers(`start?${second.pid}`, "");
  assert.equal(await second.end, 0, second.out());
  t.answers("sleep?first", "");
  assert.equal(await first.end, 0, first.out());
  assert.equal(first.out().match(new RegExp(WAITS, "g"))!.length, 1, "said once");
  t.whole();
});

test("a Windows install lock that cannot be made says why, never a wait", { skip }, async (context) => {
  const t = await twoAt(context);
  t.answers("enroll", "0");
  t.answers("start", "");
  t.answers("sleep", "");
  const full = t.at("full", "K7M4X2", { TEST_FULL: "1" });
  assert.equal(await full.end, 1, full.out());
  assert.match(full.out(), /can't make or clear the install lock in [\s\S]*not enough space on the disk/);
  // Another's handle is no such thing; a directory in its place, nobody's, is.
  mkdirSync(join(t.data, "run", "install.lock", "pid"), { recursive: true });
  const odd = t.at("odd", "K7M4X2");
  assert.equal(await odd.end, 1, odd.out());
  assert.match(odd.out(), /can't make or clear the install lock in /);
});

test("a run directory a Windows installer cannot write in is said before the code is used up", { skip }, async (context) => {
  const t = await twoAt(context, "new");
  const run = join(t.data, "run");
  mkdirSync(run, { recursive: true });
  const me = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  execFileSync("icacls", [run, "/deny", `${me}:(WD)`]);
  const only = t.at("only", "K7M4X2");
  assert.equal(await only.end, 1, only.out());
  execFileSync("icacls", [run, "/remove:d", me]);
  assert.match(only.out(), /can't make or clear the install lock in /);
  assert.deepEqual(t.asked, []);
  assert.deepEqual(await t.said(1, 1), ["K7 1 failed unwritable"]);
  // (nor can one be made where a file has its place)
  rmSync(run, { recursive: true });
  writeFileSync(run, "");
  const odd = t.at("odd", "K7M4X2");
  assert.notEqual(await odd.end, 0, odd.out());
  assert.deepEqual(t.asked, []);
  assert.deepEqual(await t.said(2, 1), ["K7 1 failed unwritable"]);
});

test("a Windows installer tells the app that it waits for another, goes on, and is done", { skip }, async (context) => {
  const t = await twoAt(context, "new");
  t.answers("enroll", "0");
  t.answers("sleep?second", "end");
  const second = t.at("second", "K7M4X2");
  await second.asks(`start?${second.pid}`);
  const first = t.at("first", "H3M4X3");
  await first.says(WAITS);
  assert.deepEqual(await t.said(2, 1), ["H3 1 waiting"]);
  t.answers("start", "");
  t.answers(`start?${second.pid}`, "");
  assert.equal(await second.end, 0, second.out());
  t.answers("sleep?first", "");
  assert.equal(await first.end, 0, first.out());
  assert.deepEqual(await t.said(1, 1), ["K7 1 done"]);
  assert.deepEqual(await t.said(2, 3), ["H3 1 waiting", "H3 2 installing", "H3 3 done"]);
  t.whole();
});

test("a Windows installer that fails tells the app, its last word sent before it ends", { skip }, async (context) => {
  const t = await twoAt(context, "new");
  t.answers("enroll", "0");
  t.answers("start", "");
  t.answers("sleep", "");
  const full = t.at("full", "K7M4X2", { TEST_FULL: "1" });
  assert.equal(await full.end, 1, full.out());
  assert.deepEqual(await t.said(1, 1), ["K7 1 failed unwritable"]);
});

test("a cloud that never answers how a Windows install gets on leaves it whole, and one from before is told nothing", { skip }, async (context) => {
  for (const [cloud, said] of [["silent", ["K7 1 done"]], ["old", []]] as const) {
    const t = await twoAt(context, cloud);
    t.answers("enroll", "0");
    t.answers("start", "");
    t.answers("sleep", "end");
    const only = t.at("only", "K7M4X2");
    assert.equal(await only.end, 0, only.out());
    assert.deepEqual(await t.said(1, said.length), said);
    assert.equal(t.told.length, said.length);
    t.whole();
  }
});
