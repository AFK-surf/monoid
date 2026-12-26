# The real installers with a real release on a real Windows (a CI runner's, never a person's): the station of still.fail's
# home taken from still.fail's name to its product's.   e2e.ps1 <dir with old-sf.ps1 old-mo.ps1 new-mo.ps1 st.zip>
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$in = (Resolve-Path $args[0]).Path; $H = Join-Path $env:RUNNER_TEMP 'home 数据'; New-Item -ItemType Directory -Force $H | Out-Null
$real = $env:USERPROFILE; $D = Join-Path $H '.stillfail'; $bad = 0
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
function Check([string]$what, $ok) { if ($ok) { "  ok   $what" } else { $script:bad++; "  FAIL $what" } }
# The release under another VERSION (the same programs)
function Release([string]$v, [switch]$Broken) {
  $f = Join-Path $env:RUNNER_TEMP "rel-$v.zip"; Copy-Item (Join-Path $in 'st.zip') $f -Force
  $z = [IO.Compression.ZipFile]::Open($f, 'Update')
  $e = $z.Entries | Where-Object { $_.FullName.Replace('\', '/') -match '^(stillfail/)?VERSION$' }; $n = $e.FullName; $e.Delete()
  $w = New-Object IO.StreamWriter($z.CreateEntry($n).Open()); $w.Write(($v * 40).Substring(0, 40) + "`n"); $w.Dispose()
  if ($Broken) { foreach ($x in @($z.Entries | Where-Object { $_.FullName -match 'stillfail-station-pion\.exe$|main\.js$' })) { $m = $x.FullName; $x.Delete(); $w = New-Object IO.StreamWriter($z.CreateEntry($m).Open()); $w.Write('broken'); $w.Dispose() } }
  $z.Dispose(); return $f
}
function Install([string]$script, [string]$rel, [hashtable]$more = @{}) {
  $hand = Join-Path $env:RUNNER_TEMP ('stillfail-handed-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory $hand | Out-Null
  Copy-Item $rel (Join-Path $hand 'stillfail.zip')
  $env:USERPROFILE = $H; $env:STILLFAIL_ARCHIVE = Join-Path $hand 'stillfail.zip'; $env:STILLFAIL_BIN = Join-Path $H 'bin'; $env:STILLFAIL_HANDOFF_WAIT_SEC = '60'; $env:STILLFAIL_START_WAIT_SEC = '60'
  foreach ($k in $more.Keys) { Set-Item "Env:$k" $more[$k] }
  $t = [Diagnostics.Stopwatch]::StartNew()
  $ErrorActionPreference = 'Continue'
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $in "$script.ps1") 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE; $ErrorActionPreference = 'Stop'
  foreach ($k in @($more.Keys) + 'STILLFAIL_ARCHIVE') { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }; $env:USERPROFILE = $real
  "--- $script <- $(Split-Path -Leaf $rel): exit $code in $([int]$t.Elapsed.TotalSeconds)s"; $out | Where-Object { $_ } | Select-Object -Last 14 | ForEach-Object { "      | $_" }
}
function Tasks { @(Get-ScheduledTask | Where-Object { $_.TaskName -match '^(still\.fail|monoid) station' }) }
function Names { (Tasks | ForEach-Object { $_.TaskName } | Sort-Object) -join ', ' }
function Said { try { Get-Content (Join-Path $D 'run\station.json') -Raw | ConvertFrom-Json } catch {} }
function Procs { @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($D) -and $_.Name -match '^stillfail-(station|station-w|rescue)\.exe$' }) }
function Show {
  Tasks | Sort-Object TaskName | ForEach-Object { "      task '$($_.TaskName)' $($_.State) enabled=$($_.Settings.Enabled) user=$($_.Principal.UserId -ne '') level=$($_.Principal.RunLevel) logon=$($_.Principal.LogonType) triggers=$(@($_.Triggers).Count)" }
  Procs | ForEach-Object { "      proc $($_.Name) $($_.ProcessId) parent $($_.ParentProcessId)" }
  $j = Join-Path $D 'windows.json'; "      windows.json $(if (Test-Path $j) { ((Get-Content -Raw $j) -replace '\s+', ' ') } else { 'none' }); version $(try { (Get-Content (Join-Path $D 'app\VERSION')).Substring(0,4) } catch {}); station $((Said).pid) $((Said).startedAt)"
}
function Shape([string]$n) { ((Export-ScheduledTask -TaskName $n) -replace '<URI>[^<]*</URI>', '' -replace '<Date>[^<]*</Date>', '') }
function One([string]$what, [string]$name) {
  Check "$what`: the tasks are '$name' and its rescue" ((Names) -eq "$name, $name rescue")
  $w = @(Procs | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).Count; $l = @(Procs | Where-Object { $_.Name -eq 'stillfail-station.exe' }).Count
  Check "$what`: one station runs" ($w -eq 1 -and $l -eq 1 -and (Get-Process -Id (Said).pid -ErrorAction SilentlyContinue))
  Check "$what`: one rescue runs" (@(Procs | Where-Object { $_.Name -eq 'stillfail-rescue.exe' }).Count -eq 1)
}
function Pids { (Procs | Where-Object { $_.Name -in 'stillfail-station-w.exe', 'stillfail-rescue.exe' } | ForEach-Object { $_.ProcessId } | Sort-Object) -join ' ' }
function Rev { try { (Get-Content -Raw (Join-Path $D 'run\service-template-rev')).Trim() } catch { 'none' } }
function Json { try { [string](Get-Content -Raw (Join-Path $D 'windows.json') | ConvertFrom-Json).task } catch { '' } }
# (a folder of the scheduler's by a task's name: Windows refuses to register that task)
function Folder([string]$name, [switch]$Away) { $svc = New-Object -ComObject Schedule.Service; $svc.Connect(); $root = $svc.GetFolder('\'); if ($Away) { $root.DeleteFolder($name, 0) } else { [void]$root.CreateFolder($name) } }
function Away { foreach ($t in Tasks) { Stop-ScheduledTask -TaskName $t.TaskName; Unregister-ScheduledTask -TaskName $t.TaskName -Confirm:$false }; Procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 3
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($D) -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 1; Remove-Item -Recurse -Force $H -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force (Join-Path $D 'mesh') | Out-Null; Set-Content (Join-Path $D 'mesh\cloud.json') '{}' }
"machine: $((Get-CimInstance Win32_OperatingSystem).Caption) $env:PROCESSOR_ARCHITECTURE (GitHub Actions)"
$part = $args[1]
# e5, f6, g7: this change's task program with #16512's station and runner; o8: the task program of the stable before
if ($part -notlike 'reg-*') {
$N = Release 'e5'; $M = Release 'f6'; $G = Release 'g7'; $O = Release '08'
foreach ($f in $N, $M, $G, $O) { $z = [IO.Compression.ZipFile]::Open($f, 'Update')
  foreach ($exe in @('stillfail-station-pion.exe', 'stillfail-runner.exe') + $(if ($f -ne $O) { 'stillfail-station-w.exe' })) { foreach ($e in @($z.Entries | Where-Object { $_.Name -eq $exe })) { $at = $e.FullName; $e.Delete(); $from = if ($exe -like '*-w.exe') { "zz\w-$env:ZZ_ARCH.exe" } else { "new\$exe" }; [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, (Join-Path $env:GITHUB_WORKSPACE $from), $at); "      $(Split-Path -Leaf $f) $at replaced" } }
  $z.Dispose() }
}
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Tok {
  [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint a, bool i, uint p);
  [DllImport("advapi32", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
  [DllImport("advapi32", SetLastError=true)] static extern bool GetTokenInformation(IntPtr t, int c, out uint v, uint n, out uint r);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll")] static extern int NtSuspendProcess(IntPtr p); [DllImport("ntdll")] static extern int NtResumeProcess(IntPtr p);
  public static string Elevated(uint pid) { IntPtr p = OpenProcess(0x1000, false, pid), t; uint v, r; if (p == IntPtr.Zero || !OpenProcessToken(p, 8, out t)) return "unknown"; bool ok = GetTokenInformation(t, 20, out v, 4, out r); CloseHandle(t); CloseHandle(p); return ok ? (v != 0 ? "elevated" : "limited") : "unknown"; }
  public static string Split() { IntPtr p = OpenProcess(0x1000, false, (uint)System.Diagnostics.Process.GetCurrentProcess().Id), t; uint v = 0, r; if (OpenProcessToken(p, 8, out t)) { GetTokenInformation(t, 18, out v, 4, out r); CloseHandle(t); } CloseHandle(p); return v == 1 ? "one token, never split" : v == 2 ? "full of two" : v == 3 ? "limited of two" : "unknown"; }
  [DllImport("kernel32")] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  public static string InJob(int pid) { IntPtr p = OpenProcess(0x1000, false, (uint)pid); bool r; string s = p != IntPtr.Zero && IsProcessInJob(p, IntPtr.Zero, out r) ? (r ? "yes" : "no") : "unknown"; CloseHandle(p); return s; }
  [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr p, uint c);
  public static bool Crash(int pid, uint code) { IntPtr p = OpenProcess(1, false, (uint)pid); bool r = TerminateProcess(p, code); CloseHandle(p); return r; }
  public static int Freeze(uint pid, bool on) { IntPtr p = OpenProcess(0x800, false, pid); int r = on ? NtSuspendProcess(p) : NtResumeProcess(p); CloseHandle(p); return r; }
}
'@
function OwnUpdate([string]$script, [string]$rel, [string]$level, [string]$more = '') {
  $hand = Join-Path $env:RUNNER_TEMP ('stillfail-handed-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory $hand | Out-Null; Copy-Item $rel (Join-Path $hand 'stillfail.zip')
  $o = Join-Path $env:RUNNER_TEMP 'own.txt'; Remove-Item $o, "$o.code" -ErrorAction SilentlyContinue; $f = Join-Path $env:RUNNER_TEMP 'own.ps1'
  [IO.File]::WriteAllText($f, "$more; `$env:USERPROFILE = '$H'; `$env:STILLFAIL_DATA = '$D'; `$env:STILLFAIL_ARCHIVE = '$(Join-Path $hand 'stillfail.zip')'; `$env:STILLFAIL_BIN = '$(Join-Path $H 'bin')'; `$env:STILLFAIL_HANDOFF_WAIT_SEC = '60'; `$env:STILLFAIL_START_WAIT_SEC = '60'`n& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$(Join-Path $in "$script.ps1")' *> '$o'; Set-Content '$o.code' `$LASTEXITCODE", (New-Object Text.UTF8Encoding($true)))
  $a = New-ScheduledTaskAction -Execute (Get-Command powershell.exe).Source -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$f`""
  Register-ScheduledTask -TaskName 'zz own update' -Action $a -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $level) -Force | Out-Null; Start-ScheduledTask 'zz own update'
  $c = [Diagnostics.Stopwatch]::StartNew(); while (-not (Test-Path "$o.code") -and $c.Elapsed.TotalSeconds -lt 200) { Start-Sleep 1 }; Start-Sleep 2
  $script:own = if (Test-Path "$o.code") { (Get-Content "$o.code").Trim() } else { 'none' }; "--- own update ($level $more) ${script} <- $(Split-Path -Leaf $rel): exit $own in $([int]$c.Elapsed.TotalSeconds)s"; Get-Content $o -ErrorAction SilentlyContinue | Where-Object { $_ } | Select-Object -Last 12 | ForEach-Object { "      | $_" }; Unregister-ScheduledTask 'zz own update' -Confirm:$false
}
function At { $l = @(L); "launcher $(if ($l) { [Tok]::Elevated($l[0]) } else { 'none' }) x$($l.Count), programs x$(@(W).Count), task '$((Names).Split(',')[0])' $((Get-ScheduledTask ((Names).Split(',')[0])).Principal.RunLevel) $([string](Get-ScheduledTask ((Names).Split(',')[0])).State), version $((Get-Content (Join-Path $D 'app\VERSION')).Substring(0,2)), rev $(Rev), windows.json admin=$((Get-Content -Raw -Encoding UTF8 (Join-Path $D 'windows.json') | ConvertFrom-Json).admin) begins $('{0:x2}' -f [IO.File]::ReadAllBytes((Join-Path $D 'windows.json'))[0])" }
$T = 'monoid station'; $svc = New-Object -ComObject Schedule.Service; $svc.Connect()
function Look { $t = Get-ScheduledTask $T; $i = Get-ScheduledTaskInfo $T
  $ps = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($D) -and $_.Name -match '^(stillfail-|node)' } | Sort-Object Name | ForEach-Object { "$($_.Name -replace '^stillfail-|\.exe$')=$($_.ProcessId)<$($_.ParentProcessId)" }
  $port = try { (Get-Content -Raw (Join-Path $D 'run\mcp.json') | ConvertFrom-Json).port } catch { 0 }
  $up = try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $c.Close(); 'answers' } catch { 'silent' }
  "task $($t.State) last=0x$('{0:x}' -f $i.LastTaskResult) run=$($i.LastRunTime.ToString('HH:mm:ss')) | station $up | $($ps -join ' ')" }
function Watch([int]$for) { $c = [Diagnostics.Stopwatch]::StartNew(); $was = ''; while ($c.Elapsed.TotalSeconds -lt $for) { $l = Look; if ($l -ne $was) { "      +$([int]$c.Elapsed.TotalSeconds)s $l"; $was = $l }; Start-Sleep 3 }; "      +$([int]$c.Elapsed.TotalSeconds)s (end) $(Look)" }
function Of([string]$exe) { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq $exe -and $_.CommandLine -and $_.CommandLine.Contains($D) } | ForEach-Object { [int]$_.ProcessId }) }
function W { Of 'stillfail-station-w.exe' }
function L { Of 'stillfail-station.exe' }
# (its own children, the builder of its indexes, are no station)
function P { $a = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'stillfail-station-pion.exe' -and $_.CommandLine -and $_.CommandLine.Contains($D) }); $i = @($a | ForEach-Object { [int]$_.ProcessId }); @($a | Where-Object { $i -notcontains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId }) }
function End([int[]]$ids) { foreach ($i in $ids) { Stop-Process -Id $i -Force -ErrorAction SilentlyContinue } }
function Up([string]$what, [int]$for = 60) { $c = [Diagnostics.Stopwatch]::StartNew(); while ($c.Elapsed.TotalSeconds -lt $for) { $l = @(L); if ($l.Count -eq 1 -and @(P).Count -eq 1 -and (Look) -match 'station answers' -and (Said).pid -eq $l[0]) { break }; Start-Sleep -Milliseconds 500 }; $k = Look; Check "$what`: one launcher and one station, answering ($([int]$c.Elapsed.TotalSeconds)s)" ($c.Elapsed.TotalSeconds -lt $for); "      $k" }
function Down([string]$what, [int]$for = 70) { $c = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep 5; $seen = 0; while ($c.Elapsed.TotalSeconds -lt $for) { if (@(L).Count + @(P).Count) { $seen++ }; Start-Sleep 1 }; Check "$what`: nothing started again in $for s, no program left waiting" ($seen -eq 0 -and @(W).Count -eq 0); "      $(Look)" }
function Off { Disable-ScheduledTask -TaskName $T | Out-Null; Stop-ScheduledTask -TaskName $T }
function On { Enable-ScheduledTask -TaskName $T | Out-Null; Start-ScheduledTask -TaskName $T }
function Waits { @(Get-Content (Join-Path $D 'stillfail.log') -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { if ($_ -match 'looked at again in (\d+) ms') { [int]$Matches[1] } }) }
# A station whose task was renamed under it: its task's program is out of the new task's reach
function Orphan { Away; Install 'old-sf' $N; $script:w0 = @(W); Install 'ren-mo' $M; Check 'renamed, its program the old task''s' ((Names) -eq "$T, $T rescue" -and "$(W)" -eq "$w0" -and [string](Get-ScheduledTask $T).State -eq 'Ready'); Up 'renamed' }
Away
if ($part -eq 'stop') {
"## the app's stop (the task off and ended, then the launcher)"; Orphan
Off; End (L); Down 'stopped'; On; Up 'started by hand after'
"## the other order: the launcher first"
End (L); Off; Down 'stopped' 40; On; Up 'started by hand after'
"## stopped just as the launcher is started again (off and ended, then the launcher that station.json names)"
foreach ($ms in 1500, 1900, 2000, 2050, 2100, 2150, 2200, 2300, 2450, 2700, 3200) { $was = @(L)[0]; $c = [Diagnostics.Stopwatch]::StartNew(); End $was; while ($c.ElapsedMilliseconds -lt $ms) { Start-Sleep -Milliseconds 5 }; $svc.GetFolder('\').GetTask($T).Enabled = $false; $svc.GetFolder('\').GetTask($T).Stop(0); $at = $c.ElapsedMilliseconds; $told = (Said).pid; End @($told); Start-Sleep 6; $left = @(L).Count + @(W).Count; Check "at $at ms (it named $(if ($told -eq $was) { 'the one before' } else { 'the new one' })): none left" ($left -eq 0); End (@(L) + @(W)); On; Up 'again' }
"## as the launcher keeps ending: each wait longer; turned off during one"; Orphan; $n0 = @(Waits).Count
foreach ($i in 1..4) { $c = [Diagnostics.Stopwatch]::StartNew(); while (-not @(L).Count -and $c.Elapsed.TotalSeconds -lt 40) { Start-Sleep -Milliseconds 100 }; End (L); while (@(L).Count) { Start-Sleep -Milliseconds 50 }; Start-Sleep -Milliseconds 300
  if ($i -eq 1) { "      $(Look)" } }
$ws = @(Waits | Select-Object -Skip $n0); "      waits: $($ws -join ' ')"
Check 'longer each time' ($ws.Count -ge 4 -and $ws[-1] -gt $ws[-2]); Off; Check 'turned off with no launcher there' (-not @(L).Count); Down 'stopped as it waited' 40
On; Up 'started by hand after'
} elseif ($part -eq 'restart') {
"## the app's restart (the launcher ended, the task on, ended, run)"; Orphan
End (L); Enable-ScheduledTask -TaskName $T | Out-Null; Stop-ScheduledTask -TaskName $T; Start-ScheduledTask -TaskName $T; Up 'restarted'; Start-Sleep 15; Up 'still'
$l = L; End $l; Up 'its launcher killed'; Check 'another launcher' ("$(L)" -ne "$l")
Off; End (L); Down 'stopped' 40
"## the orphan's launcher killed alone: it hands over to its task"; Orphan; End (L); Up 'started again'; Check 'by the task, the orphan gone' ([string](Get-ScheduledTask $T).State -eq 'Running' -and @(W).Count -eq 1 -and "$(W)" -ne "$w0")
} elseif ($part -eq 'uninstall') {
foreach ($u in 'stillfail', 'stillfail-old') { "## uninstalled ($u.ps1)"; Orphan
  $env:USERPROFILE = $H; $env:STILLFAIL_DATA = $D; Copy-Item (Join-Path $in "$u.ps1") (Join-Path $D 'app\bin\stillfail.ps1') -Force
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $D 'app\bin\stillfail.ps1') uninstall; $env:USERPROFILE = $real; Remove-Item Env:STILLFAIL_DATA
  $c = [Diagnostics.Stopwatch]::StartNew(); $seen = 0; while ($c.Elapsed.TotalSeconds -lt 40) { $seen += @(L).Count + @(W).Count; Start-Sleep 1 }
  Check "$u`: no task, no process, none back in 40 s" ((Names) -eq '' -and $seen -eq 0) }
} elseif ($part -eq 'update') {
"## the next update, handed over"; Orphan; $p = (Said).startedAt
Install 'new-mo' $G; Show; One 'updated' $T; Check 'the task''s program is another, the task running' ("$(W)" -ne "$w0" -and [string](Get-ScheduledTask $T).State -eq 'Running'); Check 'the template as 3' ((Rev) -eq '3'); Up 'updated'
$w = "$(W)"; $l = "$(L)"; Install 'new-mo' $G; Check 'the same release again: nothing stopped' ("$(W)" -eq $w -and "$(L)" -eq $l)
End (L); Up 'its launcher killed'; Check 'by the same program' ("$(W)" -eq $w)
"## cut off between ending the program and running the task"
Remove-Item (Join-Path $D 'run\service-template-rev'); $l = "$(L)"; $pp = "$(P)"; Stop-ScheduledTask $T; End (W); Start-Sleep 5; Check 'the station goes on' ("$(L)" -eq $l -and "$(P)" -eq $pp)
Install 'new-mo' $G; Up 'gone on with'; Check 'its launcher and station the same, watched again' ("$(L)" -eq $l -and "$(P)" -eq $pp -and @(W).Count -eq 1 -and [string](Get-ScheduledTask $T).State -eq 'Running' -and (Rev) -eq '3')
"## the update that restarts"; Orphan; $l = L
Install 'new-mo' $G @{ STILLFAIL_FORCE_RESTART = '1' }; Show; One 'restarted' $T; Up 'restarted'; Check 'the release is the new one, the launcher another' ((Get-Content (Join-Path $D 'app\VERSION')).StartsWith('g7') -and "$(L)" -ne "$l"); Start-Sleep 10; Check 'one still' (@(L).Count -eq 1 -and @(W).Count -eq 1)
"## installed before this: the task's program of the stable before"; Away; Install 'old-sf' $O; $l = L; $w0 = W
Install 'new-mo' $N; One 'updated' $T; Up 'updated'; Check 'its program is this one' ("$(W)" -ne "$w0"); End (L); Up 'its launcher killed'
"## still.fail's own cloud"; Away; $T = 'still.fail station'; Install 'old-sf' $O; Install 'new-sf' $N; One 'updated' $T; End (L); Up 'its launcher killed'
} elseif ($part -eq 'dead') {
"## the launcher killed, its station not gone yet"; Orphan; On; Start-Sleep 5; "      $(Look)"
$old = @(P)[0]; "      frozen: $([Tok]::Freeze($old, $true))"; End (L); Start-Sleep 12; "      $(Look)"; Check 'the one before is there still' (@(P) -contains $old); [void][Tok]::Freeze($old, $false); Up 'it let go'; Check 'the one before ended' (-not (@(P) -contains $old))
"## the task's program killed alone, the task run again, then the launcher killed"
$l = "$(L)"; End (W); Start-Sleep 3; Check 'the station goes on' ("$(L)" -eq $l); Start-ScheduledTask $T; Start-Sleep 5; Check 'the task goes on with it' ("$(L)" -eq $l -and [string](Get-ScheduledTask $T).State -eq 'Running'); End (L); Up 'its launcher killed'
"## the station's own process killed"; $l = "$(L)"; End (P); Up 'started again'; Check 'by the same launcher' ("$(L)" -eq $l)
} elseif ($part -eq 'talk') {
"## a turn and a terminal under way, all from the scheduled task"
$fake = Join-Path $env:RUNNER_TEMP 'fake'; $out = Join-Path $env:RUNNER_TEMP 'fakeout'; New-Item -ItemType Directory -Force $fake, $out | Out-Null
Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $fake 'claude.exe') -TypeDefinition @'
using System; using System.IO; using System.Diagnostics; using System.Threading; using System.Text;
class P { static int Main(string[] a) {
  string o = Environment.GetEnvironmentVariable("FAKE_OUT"); if (o == null) o = @"OUTDIR"; string pid = Process.GetCurrentProcess().Id.ToString();
  if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
  if (a.Length > 0 && a[0] == "auth") { File.AppendAllText(Path.Combine(o, "asked"), pid + " " + string.Join(" ", a) + "\n"); return 0; }
  int i = Array.IndexOf(a, "--session-id"); if (i < 0) i = Array.IndexOf(a, "--resume"); string sid = i >= 0 ? a[i + 1] : "none";
  File.AppendAllText(Path.Combine(o, "started"), pid + " " + string.Join(" ", a).Length + (Array.IndexOf(a, "--resume") >= 0 ? " resume" : " new") + "\n");
  Stream so = Console.OpenStandardOutput(); Action<string> say = delegate(string s) { byte[] b = new UTF8Encoding(false).GetBytes(s + "\n"); so.Write(b, 0, b.Length); so.Flush(); };
  StreamReader si = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)); string l; int n = 0;
  while ((l = si.ReadLine()) != null) { if (l.IndexOf("\"type\":\"user\"") < 0) continue; n++;
    File.AppendAllText(Path.Combine(o, "prompts"), pid + " " + (l.IndexOf("hello-e2e") >= 0 ? "person" : "station") + "\n");
    say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
    say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
    while (!File.Exists(Path.Combine(o, "go"))) Thread.Sleep(100);
    File.AppendAllText(Path.Combine(o, "ended"), pid + "\n");
    say("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"num_turns\":1,\"session_id\":\"" + sid + "\",\"result\":\"done\"}"); }
  return 0; } }
'@.Replace('OUTDIR', $out)
[Environment]::SetEnvironmentVariable('STILLFAIL_LOCAL_ADMIN', '1', 'User'); [Environment]::SetEnvironmentVariable('FAKE_OUT', $out, 'User')
[Environment]::SetEnvironmentVariable('Path', "$fake;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User'); $env:STILLFAIL_LOCAL_ADMIN = '1'; $env:FAKE_OUT = $out; $env:Path = "$fake;$env:Path"
New-Item -ItemType Directory -Force (Join-Path $D 'homes\cc') | Out-Null
[IO.File]::WriteAllText((Join-Path $D 'config.json'), '{"language":"en","profiles":[{"id":"cc","name":"Claude","runtime":"claude","home":"homes/cc","access":{"kind":"anthropic-api","key":"sk-ant-fixture-key"},"models":["claude-opus-5-5"]}]}')
foreach ($e in @{ STILLFAIL_NO_DISCOVERY = '1'; STILLFAIL_NO_DHT = '1'; STILLFAIL_MESH_BIND_ADDR = '127.0.0.1:47990' }.GetEnumerator()) { [Environment]::SetEnvironmentVariable($e.Key, $e.Value, 'User'); Set-Item "Env:$($e.Key)" $e.Value }
Install 'new-mo' $M; Show; Check 'the task runs it' ([string](Get-ScheduledTask $T).State -eq 'Running'); Up 'installed'
$keep = Join-Path $env:RUNNER_TEMP 'keep.json'; $pion = (Get-ChildItem (Join-Path $D 'app') -Recurse -Filter stillfail-station-pion.exe | Select-Object -First 1).FullName; Copy-Item $pion (Join-Path $env:RUNNER_TEMP 'pion.exe')
Get-ChildItem (Split-Path $pion) -Filter *.dll | Copy-Item -Destination $env:RUNNER_TEMP
function Term([string]$mode) { $ErrorActionPreference = 'Continue'; $o = @(& node --no-warnings (Join-Path $env:GITHUB_WORKSPACE 'pion\station-host\tests\zz_talk.mjs') $mode $D (Join-Path $env:RUNNER_TEMP 'pion.exe') (Join-Path $env:GITHUB_WORKSPACE 'new\mesh.node') '127.0.0.1:47990' $keep 2>&1 | ForEach-Object { "$_" }); $ErrorActionPreference = 'Stop'; $o | ForEach-Object { Write-Host "      terminal: $_" }; if ("$o" -match 'SHELL (\d+)') { return [int]$Matches[1] }; return 0 }
Off; End (L); Start-Sleep 5; [void](Term 'keys'); On; Up 'started in its workspace'
# (so the launcher is one its program started again, in the job of its own)
$l = "$(L)"; $w = "$(W)"; End (L); Up 'its launcher killed'; Check 'another launcher, by the same program' ("$(L)" -ne $l -and "$(W)" -eq $w)
function Ask([string]$method, [string]$path, $body) {
  $port = (Get-Content -Raw (Join-Path $D 'run\mcp.json') | ConvertFrom-Json).port
  try { $r = Invoke-WebRequest -UseBasicParsing -Method $method -Uri "http://127.0.0.1:$port/admin-api$path" -ContentType 'application/json' -Body $(if ($body) { $body | ConvertTo-Json -Compress }) -TimeoutSec 30; $c = if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { [string]$r.Content }; Write-Host "      $method $path : $($r.StatusCode) $($c.Substring(0, [Math]::Min(300, $c.Length)))"; return ($c | ConvertFrom-Json) }
  catch { $t = ''; try { $t = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}; Write-Host "      $method $path : $($_.Exception.Message) $t"; return $null }
}
function Lines([string]$f) { @(Get-Content (Join-Path $out $f) -ErrorAction SilentlyContinue) }
function Turns { $q = Join-Path $env:RUNNER_TEMP 'q.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{readOnly:true,timeout:5000}); for (const t of d.prepare('SELECT * FROM turns').all()) console.log('      turn '+JSON.stringify(t).slice(0,400))"; $ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop' }
$made = Ask 'POST' '/sessions' @{ runtime = 'claude'; profile = 'cc'; model = 'claude-opus-5-5'; title = 'e2e' }; $th = if ($made.thread.id) { $made.thread.id } else { $made.thread.thread.id }; "      session $($made.key) thread $th"
# (a chat of this machine's own person: this station is in no workspace, whose chats it would not run)
$q = Join-Path $env:RUNNER_TEMP 'ws.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{timeout:5000}); console.log('      own chats: '+d.prepare('UPDATE sessions SET ws=?').run('0'.repeat(26)).changes)"
$ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop'
Ask 'POST' "/threads/$th/messages" @{ text = 'hello-e2e' } | Out-Null
$sw = [Diagnostics.Stopwatch]::StartNew(); while (-not (Lines 'prompts') -and $sw.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 300 }
"      asked: $((Lines 'asked') -join '; ')  started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn is under way' (@(Lines 'prompts').Count -eq 1)
$agent = @(Lines 'prompts')[0].Split(' ')[0]
$shell = Term 'open'; Check 'the terminal opened' ($shell -gt 0)
$rs = { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'stillfail-runner*' -and $_.CommandLine -and $_.CommandLine.Contains($D) } | ForEach-Object { [int]$_.ProcessId } | Sort-Object) }
$runners = "$(& $rs)"; "      agent $agent, shell $shell, runners $runners; in a job: launcher $([Tok]::InJob((L)[0])), station $([Tok]::InJob((P)[0])), runners $(@(& $rs | ForEach-Object { [Tok]::InJob($_) }) -join ' ')"
function Same([string]$what) { Check "$what`: the agent goes on, the same one, asked once" ([bool](Get-Process -Id $agent -ErrorAction SilentlyContinue) -and @(Lines 'prompts').Count -eq 1 -and @(Lines 'started').Count -eq 1); Check "$what`: its runners the same" ("$(& $rs)" -eq $runners); Check "$what`: the terminal answers in the shell it had" ((Term 'again') -eq $shell) }
if ($bad) { "      (not begun)" } else {
$v = { (Get-Content (Join-Path $D 'app\VERSION')).Substring(0, 2) }
"## updated, handed over"; $p = "$(P)"; Install 'new-mo' $G; Up 'updated'; Check 'the station another, of the new release' ("$(P)" -ne $p -and (& $v) -eq 'g7'); Same 'updated'
"## its launcher killed, started again by the task's program"; $l = "$(L)"; End (L); Up 'its launcher killed'; Check 'another launcher' ("$(L)" -ne $l); Same 'its launcher killed'
"## updated right after, handed over by that launcher"; $p = "$(P)"; Install 'new-mo' $M; Up 'updated again'; Check 'the station another, of the new release' ("$(P)" -ne $p -and (& $v) -eq 'f6'); Same 'updated again'
"## the update that restarts"; $l = "$(L)"; Install 'new-mo' $N @{ STILLFAIL_FORCE_RESTART = '1'; STILLFAIL_NO_DRAIN = '1' }; Up 'restarted'; Check 'the launcher another, of the new release' ("$(L)" -ne $l -and (& $v) -eq 'e5'); Same 'restarted'
"## the task ended"; Stop-ScheduledTask -TaskName $T; Start-Sleep 10; "      $(Look)"; Check 'its program gone' (@(W).Count -eq 0); Check 'the runners go on' ("$(& $rs)" -eq $runners -and [bool](Get-Process -Id $agent -ErrorAction SilentlyContinue) -and [bool](Get-Process -Id $shell -ErrorAction SilentlyContinue))
Start-ScheduledTask -TaskName $T; Up 'the task run again'; Same 'the task run again'
"## the task ended as its launcher is new, so that ends too"; End (L); $c = [Diagnostics.Stopwatch]::StartNew(); while (-not @(L).Count -and $c.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 20 }; $n = (L)[0]; [void][Tok]::Freeze($n, $true); Check 'not said in station.json yet' ((Said).pid -ne $n); Stop-ScheduledTask -TaskName $T; Start-Sleep 5; "      $(Look)"
Check 'program and launcher gone' (@(W).Count + @(L).Count -eq 0); Check 'the runners go on' ("$(& $rs)" -eq $runners -and [bool](Get-Process -Id $agent -ErrorAction SilentlyContinue)); Start-ScheduledTask -TaskName $T; Up 'the task run again'; Same 'the task run again'
Set-Content (Join-Path $out 'go') 'go'; $c = [Diagnostics.Stopwatch]::StartNew(); while (-not @(Lines 'ended').Count -and $c.Elapsed.TotalSeconds -lt 30) { Start-Sleep -Milliseconds 300 }; Start-Sleep 3; Turns
Check 'the turn ended in that process, the message given once' (@(Lines 'ended')[0] -eq $agent -and @(Lines 'prompts' | Where-Object { $_ -match 'person' }).Count -eq 1) }
} elseif ($part -eq 'resname') {
function Now { "task '$((Names).Split(',')[0])' $([string](Get-ScheduledTask ((Names).Split(',')[0])).State), programs x$(@(W).Count), launchers x$(@(L).Count), rev $(Rev)" }
"## for comparison: the update that restarts and renames, by the script before the review"
Away; Install 'old-sf' $O; Install 'rev-mo' $M @{ STILLFAIL_FORCE_RESTART = '1' }; Start-Sleep 5; "      $(Now)"
End (L); Enable-ScheduledTask -TaskName $T | Out-Null; Stop-ScheduledTask -TaskName $T; Start-ScheduledTask -TaskName $T; Start-Sleep 20; "      the app's restart after: $(Now)"
"## the same by this one"
Away; Install 'old-sf' $O; $w0 = "$(W)"; $l = "$(L)"; Check 'the old name before' ((Names) -like 'still.fail station*' -and $w0)
Install 'new-mo' $M @{ STILLFAIL_FORCE_RESTART = '1' }; Show; "      $(Now)"; One 'renamed' $T; Up 'renamed'; Check 'the launcher another' ("$(L)" -ne $l); Check 'the task runs, its program another, one of it' ([string](Get-ScheduledTask $T).State -eq 'Running' -and @(W).Count -eq 1 -and "$(W)" -ne $w0); Check 'the template as 3' ((Rev) -eq '3')
"## the app's restart (the launcher ended, the task on, ended, run)"
$l = "$(L)"; End (L); Enable-ScheduledTask -TaskName $T | Out-Null; Stop-ScheduledTask -TaskName $T; Start-ScheduledTask -TaskName $T; Up 'restarted'; Start-Sleep 15; Up 'still'; "      $(Now)"; Check 'one program, the task running, the launcher another' (@(W).Count -eq 1 -and [string](Get-ScheduledTask $T).State -eq 'Running' -and "$(L)" -ne $l)
"## its launcher killed"; $l = "$(L)"; $w = "$(W)"; End (L); Up 'started again'; Check 'by the same program' ("$(W)" -eq $w -and "$(L)" -ne $l)
"## the app's stop"; Off; End (L); Down 'stopped' 40
} elseif ($part -eq 'early') {
foreach ($c0 in @(@('the next release', 'g7', @{}), @('the same release again', 'f6', @{}), @('the update that restarts', 'g7', @{ STILLFAIL_FORCE_RESTART = '1' }))) {
"## $($c0[0]), as the launcher started again is not in station.json yet"; Away; Install 'new-mo' $M; Up 'installed'; $was = (L)[0]; $w0 = "$(W)"; End $was
$c = [Diagnostics.Stopwatch]::StartNew(); while (-not @(L).Count -and $c.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 20 }; $n = (L)[0]; [void][Tok]::Freeze($n, $true); Check 'station.json does not name it' ((Said).pid -ne $n); "      launcher $was, then $n (held); $(Look)"
Install 'new-mo' $(if ($c0[1] -eq 'g7') { $G } else { $M }) $c0[2]; Up 'after it'; Check 'the one held is gone or goes on, not two' (@(L).Count -eq 1); Check 'one program watches it' (@(W).Count -eq 1); Check 'the release is there' ((Get-Content (Join-Path $D 'app\VERSION')).StartsWith($c0[1]))
Start-Sleep 10; Up 'still'; End (L); Up 'its launcher killed' }
} elseif ($part -eq 'admin') {
"      this user's token: $([Tok]::Split()); EnableLUA $((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA); $([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -replace '^.*-', 'rid ')"
# (the built-in Administrator's token is one, never split: a task without the rights has them there all the same)
$one = [Tok]::Split() -like 'one token*'
foreach ($on in $true, $false) { "## administrator rights turned $(if ($on) { 'on' } else { 'off' })"
  $to = if ($on) { 'Highest' } else { 'Limited' }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  function Level([string]$l) { Set-ScheduledTask -TaskName $T -Principal (New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel $l) | Out-Null }
  # (the orphan has the rights from before the change)
  Away; Install 'old-sf' $N $(if ($on) { @{} } else { @{ STILLFAIL_ADMIN = '1' } }); Install 'ren-mo' $M; $w0 = "$(W)"; $was = [Tok]::Elevated((L)[0]); "      before: launcher $was, task $((Get-ScheduledTask $T).Principal.RunLevel) $([string](Get-ScheduledTask $T).State)"
  Check 'the rights before' ($one -or $was -eq $(if ($on) { 'limited' } else { 'elevated' })); Check 'its task as installed' ([string](Get-ScheduledTask $T).Principal.RunLevel -eq $(if ($on) { 'Limited' } else { 'Highest' }))
  Level $to
  $f = Join-Path $env:RUNNER_TEMP 'elev.ps1'; $x = Get-Content -Raw -Encoding UTF8 (Join-Path $in "elev-$on.ps1"); [IO.File]::WriteAllText($f, $x.Replace('@RUN@', (Join-Path $D 'run')).Replace('@DATA@', $D).Replace('@APP@', (Join-Path $D 'app')), (New-Object Text.UTF8Encoding($true)))
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $f
  Up 'after'; $now = [Tok]::Elevated((L)[0]); "      after: launcher $now, station $([Tok]::Elevated((P)[0])), programs $(@(W).Count), task $((Get-ScheduledTask $T).Principal.RunLevel)"
  Check 'the rights asked for' ($one -or $now -eq $(if ($on) { 'elevated' } else { 'limited' })); Check 'its task as asked' ([string](Get-ScheduledTask $T).Principal.RunLevel -eq $to); Check 'the orphan gone' (@(W).Count -eq 1 -and "$(W)" -ne $w0)
  $note = Join-Path $D 'run\elevation.json'; "      noted: $(if (Test-Path $note) { Get-Content -Raw $note } else { 'nothing failed' })"
  End (L); Up 'its launcher killed'; Check 'with the same rights' ([Tok]::Elevated((L)[0]) -eq $now) }
} elseif ($part -like 'up-*') {
# up-<n: the rename alone; w: with the launcher watched too>-<sf: installed for still.fail, on monoid's cloud since; mo: for monoid>
$null, $who, $home0 = $part.Split('-'); $new = if ($who -eq 'n') { 'nnn-mo' } else { 'new-mo' }
"      this script's token: $([Tok]::Split()); EnableLUA $((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA); $([Security.Principal.WindowsIdentity]::GetCurrent().Name -replace '^.*\\')"
function Rights([string]$what, [string]$ver, [string]$name) { $a = At; "      $a"; $T = (Names).Split(',')[0]; Check "$what`: updated" ($own -eq '0' -and $a -like "*version $ver*"); Check "$what`: the task has administrator rights still" ($a -match "task '[^']+' Highest"); Check "$what`: the launcher too, one of it" ($a -like 'launcher elevated x1*'); Check "$what`: windows.json says so still" ($a -like '*admin=True*'); Check "$what`: the task is '$name'" ($T -eq $name); Up $what }
if ($home0 -eq 're') {
"## the update that restarts the station, as a station of main starts it (without the rights)"
$scr = @{ o = 'old-mo'; n = 'nnn-mo'; w = 'new-mo' }[$who]; Install 'old-sf' $O @{ STILLFAIL_ADMIN = '1' }; Show; "      $(At)"; Check 'installed so' ((At) -like 'launcher elevated x1*Highest*'); $l = "$(L)"
OwnUpdate $scr $M 'Limited' "`$env:STILLFAIL_FORCE_RESTART = '1'"; Show; Rights 'restarted' 'f6' 'still.fail station'; Check 'another launcher' ("$(L)" -ne $l)
OwnUpdate $scr $G 'Highest' "`$env:STILLFAIL_FORCE_RESTART = '1'"; Show; Rights 'and the next' 'g7' $(if ($who -eq 'o') { 'still.fail station' } else { 'monoid station' })
} else {
"## installed with administrator rights by main's installer"
if ($home0 -eq 'sf') { Install 'old-sf' $O @{ STILLFAIL_ADMIN = '1' }; $was = 'still.fail station' } else { Install 'old-mo' $O @{ STILLFAIL_ADMIN = '1' }; $was = 'monoid station' }
Show; "      $(At)"; Check 'installed so' ((At) -like 'launcher elevated x1*Highest*')
"## for comparison: main's own script as a station of main starts it (without the rights)"
OwnUpdate 'old-mo' $N 'Limited'; Show; Rights 'main' 'e5' $was
"## the new script as a station of main starts it (without the rights: that one does not read windows.json past its mark)"
OwnUpdate $new $M 'Limited'; Show; Rights 'first' 'f6' $was; if ($who -eq 'w') { Check 'the next comes by the script once more' ((Rev) -eq '3 again') }
Get-Content (Join-Path $D 'stillfail.log') -Tail 4 -Encoding UTF8 | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(220, $_.Length)))" }
"## the next one, started by a station of that release (as windows.json says)"
OwnUpdate $new $G 'Highest'; Show; Rights 'next' 'g7' 'monoid station'; if ($who -eq 'w') { Check 'and no more' ((Rev) -eq '3') }
if ($who -eq 'w') { $T = 'monoid station'; $l = "$(L)"; $w = "$(W)"; End (L); Up 'its launcher killed'; Check 'by its program, with the rights' ("$(L)" -ne $l -and "$(W)" -eq $w -and (At) -like 'launcher elevated*') }
}
} elseif ($part -eq 'own') {
"## a station of the stable release ($((Get-Item (Join-Path $in 'st.zip')).Length) bytes), installed with administrator rights by main's installer, updates itself"
"      this script's token: $([Tok]::Split())"
Install 'old-sf' (Join-Path $in 'st.zip') @{ STILLFAIL_ADMIN = '1' }; Show; "      $(At)"; $v = (Get-Content (Join-Path $D 'app\VERSION')).Trim(); "      version $v"
# (its next release is to come by the installer's script, as where the template's revision is another; the cloud it asks is the real one)
Stop-ScheduledTask 'still.fail station'; End (@(L)); Start-Sleep 5
Set-Content (Join-Path $D 'run\service-template-rev') '0'; [IO.File]::WriteAllText((Join-Path $D 'mesh\cloud.json'), '{"origin":"https://app.youdid.wtf"}')
$cf = Join-Path $D 'config.json'; $c = try { Get-Content -Raw -Encoding UTF8 $cf | ConvertFrom-Json } catch { [pscustomobject]@{} }; $c | Add-Member updateChannel 'beta' -Force; $c | Add-Member autoUpdate $true -Force; [IO.File]::WriteAllText($cf, ($c | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
Start-ScheduledTask 'still.fail station'; $T = 'still.fail station'; Up 'up to update itself'
$port = (Get-Content -Raw (Join-Path $D 'run\ports.json') | ConvertFrom-Json).admin
try { $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "http://127.0.0.1:$port/admin-api/updates/check" -Body '{}' -ContentType 'application/json' -TimeoutSec 100; "      check: $($r.StatusCode) $($r.Content.Substring(0, [Math]::Min(500, $r.Content.Length)))" } catch { "      check: $($_.Exception.Message)" }
$c = [Diagnostics.Stopwatch]::StartNew(); $was = ''; $level = 'none'; $done = $false
while ($c.Elapsed.TotalSeconds -lt 260 -and -not $done) { $u = Get-ScheduledTask | Where-Object { $_.TaskName -match '^(still\.fail|monoid) station update' }
  $l = (@($u | ForEach-Object { "task '$($_.TaskName)' $($_.Principal.RunLevel) $($_.State)" }) + "version $(try { (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction Stop).Substring(0, 7) } catch { 'moving' }); exit $(try { (Get-Content -Raw (Join-Path $D 'run\update.exit') -ErrorAction Stop).Trim() } catch { 'none' })") -join '; '
  if ($u) { $level = [string]@($u)[0].Principal.RunLevel }; if ($l -ne $was) { "      +$([int]$c.Elapsed.TotalSeconds)s $l"; $was = $l }; $done = $u -and $l -match 'exit \d'; Start-Sleep -Milliseconds 300 }
"      its update's task was registered as: $level"; Check 'it updated itself by a task' ($level -ne 'none'); $own = try { (Get-Content -Raw (Join-Path $D 'run\update.exit')).Trim() } catch { 'none' }
Start-Sleep 5; Show; "      $(At)"; Up 'updated by itself'; Check 'the version another' ((Get-Content (Join-Path $D 'app\VERSION')).Trim() -ne $v); Check 'its task and launcher with the rights' ((At) -like 'launcher elevated x1*Highest*')
foreach ($f in 'update.log', 'update.err') { Get-Content (Join-Path $D "run\$f") -Tail 12 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "      $f> $_" } }
Get-Content (Join-Path $D 'stillfail.log') -Encoding UTF8 | Where-Object { $_ -match 'updat' } | Select-Object -Last 14 | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(260, $_.Length)))" }
} elseif ($part -like 'cmd-*') {
# <n|w>: the new script came by a station of main (without the rights), so the old name stays; then stop, start, uninstall
$new = if ($part -eq 'cmd-n') { 'nnn-mo' } else { 'new-mo' }; $T = 'still.fail station'
function Half { Away; Install 'old-sf' $O @{ STILLFAIL_ADMIN = '1' }; OwnUpdate $new $M 'Limited'; "      $(At)"; Check 'the old name stays' ((Names) -eq "$T, $T rescue") }
function Ps1([string]$what, [string]$level) { $o = Join-Path $env:RUNNER_TEMP 'ps1.txt'; $f = Join-Path $env:RUNNER_TEMP 'ps1.ps1'; Remove-Item $o, "$o.code" -ErrorAction SilentlyContinue
  $run = Join-Path $env:RUNNER_TEMP 'stillfail-run.ps1'; Copy-Item (Join-Path $D 'app\bin\stillfail.ps1') $run -Force; Copy-Item (Join-Path $in 'stillfail.ps1') (Join-Path $D 'app\bin\stillfail.ps1') -Force
  [IO.File]::WriteAllText($f, "`$env:USERPROFILE = '$H'; `$env:STILLFAIL_DATA = '$D'`n& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$(Join-Path $D 'app\bin\stillfail.ps1')' $what *> '$o'; Set-Content '$o.code' `$LASTEXITCODE", (New-Object Text.UTF8Encoding($true)))
  Register-ScheduledTask 'zz ps1' -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$f`"") -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $level) -Force | Out-Null; Start-ScheduledTask 'zz ps1'
  $c = [Diagnostics.Stopwatch]::StartNew(); while (-not (Test-Path "$o.code") -and $c.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 500 }; $script:said = if (Test-Path "$o.code") { (Get-Content "$o.code").Trim() } else { 'none' }
  "--- stillfail.ps1 $what ($level): exit $said"; Get-Content $o -ErrorAction SilentlyContinue | Where-Object { $_ } | Select-Object -First 8 | ForEach-Object { "      | $($_.Substring(0, [Math]::Min(200, $_.Length)))" }; Unregister-ScheduledTask 'zz ps1' -Confirm:$false }
"## status, stopped and started, by the old name"; Half; Ps1 'status' 'Limited'; Off; End (L); Down 'stopped' 25; On; Up 'started'; Ps1 'status' 'Highest'
"## uninstalled with the rights"; Ps1 'uninstall' 'Highest'; Start-Sleep 3; Check 'exit 0, no task, no process' ($said -eq '0' -and (Names) -eq '' -and @(Procs).Count -eq 0)
"## uninstalled without them"; Half; Ps1 'uninstall' 'Limited'; Start-Sleep 3; "      left: tasks '$(Names)', processes $(@(Procs).Count), said $said"; Check 'it does not say it is gone where it is not' ($said -ne '0' -or ((Names) -eq '' -and @(Procs).Count -eq 0))
} elseif ($part -eq 'real-uninst') {
"## uninstalled without the rights"; $rel = Join-Path $env:GITHUB_WORKSPACE 'rel'
function Un([string]$ps1, [string]$level) { $o = Join-Path $env:RUNNER_TEMP 'un.txt'; Remove-Item $o, "$o.code" -ErrorAction SilentlyContinue; $f = Join-Path $env:RUNNER_TEMP 'un.ps1'; $run = Join-Path $D 'app\bin\stillfail.ps1'; Copy-Item (Join-Path $in "$ps1.ps1") $run -Force
  [IO.File]::WriteAllText($f, "`$env:USERPROFILE = '$H'; `$env:STILLFAIL_DATA = '$D'`n& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '$run' uninstall *> '$o'; Set-Content '$o.code' `$LASTEXITCODE", (New-Object Text.UTF8Encoding($true)))
  Register-ScheduledTask 'zz un' -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$f`"") -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $level) -Force | Out-Null; Start-ScheduledTask 'zz un'
  $c = [Diagnostics.Stopwatch]::StartNew(); while (-not (Test-Path "$o.code") -and $c.Elapsed.TotalSeconds -lt 90) { Start-Sleep -Milliseconds 500 }; Start-Sleep 3; $script:said = if (Test-Path "$o.code") { (Get-Content "$o.code").Trim() } else { 'none' }
  "--- $ps1.ps1 uninstall ($level): exit $said"; Get-Content $o -ErrorAction SilentlyContinue | Where-Object { $_ } | Select-Object -First 10 | ForEach-Object { "      | $($_.Substring(0, [Math]::Min(260, $_.Length)))" }; Unregister-ScheduledTask 'zz un' -Confirm:$false }
function State { "tasks '$(Names)' $([string](Get-ScheduledTask ((Names).Split(',')[0]) -ErrorAction SilentlyContinue).State), programs $(@(W) -join '+'), launchers $(@(L) -join '+'), stations $(@(P) -join '+'), files $(@(Get-ChildItem (Join-Path $D 'app') -Recurse -File -ErrorAction SilentlyContinue).Count), command $(@(Get-ChildItem (Join-Path $H 'bin') -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join '+')" }
$z = Join-Path $rel 'r1.zip'; Install 'fix-mo' $z @{ STILLFAIL_ADMIN = '1' }; $T = (Names).Split(',')[0]; Up 'installed'; $was = State; "      $was"
Un 'fix' 'Limited'; "      $(State)"; Check 'refused, exit 5' ($said -eq '5'); Check 'nothing changed' ((State) -eq $was); Up 'still'
Un 'fix' 'Highest'; "      $(State)"; Check 'with the rights: gone' ($said -eq '0' -and (Names) -eq '' -and @(Procs).Count -eq 0)
"## for comparison: main's"; Away; Install 'fix-mo' $z @{ STILLFAIL_ADMIN = '1' }; "      $(State)"; Un 'stillfail-old' 'Limited'; "      $(State)"
"## a station without the rights"; Away; Install 'fix-mo' $z; "      $(State)"; Un 'fix' 'Limited'; Check 'gone' ($said -eq '0' -and (Names) -eq '' -and @(Procs).Count -eq 0)
} elseif ($part -like 'real-*') {
# o: the stable release itself, updated to one with this change's installer; m: to one with main's; n: a station of this change to the next
$who = $part.Split('-')[1]; $rel = Join-Path $env:GITHUB_WORKSPACE 'rel'; $cloud = 'http://127.0.0.1:8099'
function Feed([string]$n) { "      feed: $((Invoke-WebRequest -UseBasicParsing "$cloud/use?f=$n").Content)" }
$fake = Join-Path $env:RUNNER_TEMP 'fake'; $out = Join-Path $env:RUNNER_TEMP 'fakeout'; New-Item -ItemType Directory -Force $fake, $out | Out-Null
Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $fake 'claude.exe') -TypeDefinition @'
using System; using System.IO; using System.Diagnostics; using System.Threading; using System.Text;
class P { static int Main(string[] a) {
  string o = Environment.GetEnvironmentVariable("FAKE_OUT"); if (o == null) o = @"OUTDIR"; string pid = Process.GetCurrentProcess().Id.ToString();
  if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
  if (a.Length > 0 && a[0] == "auth") { File.AppendAllText(Path.Combine(o, "asked"), pid + " " + string.Join(" ", a) + "\n"); return 0; }
  int i = Array.IndexOf(a, "--session-id"); if (i < 0) i = Array.IndexOf(a, "--resume"); string sid = i >= 0 ? a[i + 1] : "none";
  File.AppendAllText(Path.Combine(o, "started"), pid + " " + string.Join(" ", a).Length + (Array.IndexOf(a, "--resume") >= 0 ? " resume" : " new") + "\n");
  Stream so = Console.OpenStandardOutput(); Action<string> say = delegate(string s) { byte[] b = new UTF8Encoding(false).GetBytes(s + "\n"); so.Write(b, 0, b.Length); so.Flush(); };
  StreamReader si = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)); string l; int n = 0;
  while ((l = si.ReadLine()) != null) { if (l.IndexOf("\"type\":\"user\"") < 0) continue; n++;
    File.AppendAllText(Path.Combine(o, "prompts"), pid + " " + (l.IndexOf("hello-e2e") >= 0 ? "person" : "station") + "\n");
    say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
    say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
    while (!File.Exists(Path.Combine(o, "go"))) Thread.Sleep(100);
    File.AppendAllText(Path.Combine(o, "ended"), pid + "\n");
    say("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"num_turns\":1,\"session_id\":\"" + sid + "\",\"result\":\"done\"}"); }
  return 0; } }
'@.Replace('OUTDIR', $out)
[Environment]::SetEnvironmentVariable('STILLFAIL_LOCAL_ADMIN', '1', 'User'); [Environment]::SetEnvironmentVariable('FAKE_OUT', $out, 'User')
[Environment]::SetEnvironmentVariable('Path', "$fake;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User'); $env:STILLFAIL_LOCAL_ADMIN = '1'; $env:FAKE_OUT = $out; $env:Path = "$fake;$env:Path"
New-Item -ItemType Directory -Force (Join-Path $D 'homes\cc') | Out-Null
[IO.File]::WriteAllText((Join-Path $D 'config.json'), '{"language":"en","updateChannel":"stable","autoUpdate":true,"profiles":[{"id":"cc","name":"Claude","runtime":"claude","home":"homes/cc","access":{"kind":"anthropic-api","key":"sk-ant-fixture-key"},"models":["claude-opus-5-5"]}]}')
foreach ($e in @{ STILLFAIL_NO_DISCOVERY = '1'; STILLFAIL_NO_DHT = '1'; STILLFAIL_HANDOFF_WAIT_SEC = '30'; STILLFAIL_RELEASE_KEYS = (Get-Content (Join-Path $rel 'key.txt')).Trim() }.GetEnumerator()) { [Environment]::SetEnvironmentVariable($e.Key, $e.Value, 'User'); Set-Item "Env:$($e.Key)" $e.Value }
function Ask([string]$method, [string]$path, $body) {
  $port = (Get-Content -Raw (Join-Path $D 'run\mcp.json') | ConvertFrom-Json).port
  try { $r = Invoke-WebRequest -UseBasicParsing -Method $method -Uri "http://127.0.0.1:$port/admin-api$path" -ContentType 'application/json' -Body $(if ($body) { $body | ConvertTo-Json -Compress }) -TimeoutSec 30; $c = if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { [string]$r.Content }; Write-Host "      $method $path : $($r.StatusCode) $($c.Substring(0, [Math]::Min(300, $c.Length)))"; return ($c | ConvertFrom-Json) }
  catch { $t = ''; try { $t = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}; Write-Host "      $method $path : $($_.Exception.Message) $t"; return $null }
}
function Lines([string]$f) { @(Get-Content (Join-Path $out $f) -ErrorAction SilentlyContinue) }
function Turns { $q = Join-Path $env:RUNNER_TEMP 'q.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{readOnly:true,timeout:5000}); for (const t of d.prepare('SELECT * FROM turns').all()) console.log('      turn '+JSON.stringify(t).slice(0,400))"; $ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop' }
$rs = { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'stillfail-runner*' -and $_.CommandLine -and $_.CommandLine.Contains($D) } | ForEach-Object { [int]$_.ProcessId } | Sort-Object) }
function Now { $l = @(L); "version $(try { (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction Stop).Substring(0, 4) } catch { 'moving' }), launchers $($l -join '+') $(if ($l) { [Tok]::Elevated($l[0]) }), stations $(@(P) -join '+'), programs $(@(W) -join '+'), task '$((Names).Split(',')[0])' $([string](Get-ScheduledTask ((Names).Split(',')[0])).State) $((Get-ScheduledTask ((Names).Split(',')[0])).Principal.RunLevel), rev $(Rev), windows.json $((Get-Content -Raw -Encoding UTF8 (Join-Path $D 'windows.json') -ErrorAction SilentlyContinue) -replace '\s+', ' ')" }
function Talk { "the agent $(if (Get-Process -Id $agent -ErrorAction SilentlyContinue) { 'runs' } else { 'GONE' }), started $(@(Lines 'started').Count)x, asked $(@(Lines 'prompts').Count)x, runners $((& $rs) -join '+')" }
function Log([string]$like, [int]$n = 30) { Get-Content (Join-Path $D 'stillfail.log') -Encoding UTF8 | Where-Object { $_ -match $like } | Select-Object -Last $n | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(330, $_.Length)))" } }
# asks for the update and follows it until <till>; every change said with its second
function Follow([scriptblock]$till, [int]$for) {
  $port = (Get-Content -Raw (Join-Path $D 'run\ports.json') | ConvertFrom-Json).admin; $c = [Diagnostics.Stopwatch]::StartNew(); $was = ''; $script:at = -1
  $job = Start-Job { param($p) try { $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri "http://127.0.0.1:$p/admin-api/updates/check" -Body '{}' -ContentType 'application/json' -TimeoutSec 100; "$($r.StatusCode) $([string]$r.Content)" } catch { "$($_.Exception.Message)" } } -ArgumentList $port
  while ($c.Elapsed.TotalSeconds -lt $for) {
    $u = @(Get-ScheduledTask | Where-Object { $_.TaskName -match '^(still\.fail|monoid) station update' } | ForEach-Object { "$($_.TaskName) $($_.Principal.RunLevel) $($_.State)" }) -join '; '
    $x = @(Get-ChildItem (Join-Path $D 'run') -Filter 'update.exit*' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name)=$((Get-Content $_.FullName -ErrorAction SilentlyContinue) -join '')" }) -join ' '
    $l = "[$u] [$x] step $(try { (Get-Content (Join-Path $D 'run\update.step') -ErrorAction Stop) -join '' } catch { 'none' }), version $(try { (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction Stop).Substring(0, 2) } catch { 'moving' }), launchers $(@(L) -join '+'), programs $(@(W) -join '+'); $(Talk)"
    if ($l -ne $was) { "      +$([int]$c.Elapsed.TotalSeconds)s $l"; $was = $l }
    if (& $till) { $script:at = [int]$c.Elapsed.TotalSeconds; break }; Start-Sleep -Milliseconds 400 }
  "      check answered: $((Receive-Job $job -Wait -AutoRemoveJob) -join ' ' | ForEach-Object { $_.Substring(0, [Math]::Min(300, $_.Length)) })"; "      done at +$($at)s" }
"## installed with administrator rights"; "      this script's token: $([Tok]::Split())"
if ($who -eq 'n') { Install 'fix-mo' (Join-Path $rel 'r1.zip') @{ STILLFAIL_ADMIN = '1' } } else { Install 'old-sf' (Join-Path $rel 'old.zip') @{ STILLFAIL_ADMIN = '1' } }
$T = (Names).Split(',')[0]; Show; "      $(Now)"
Stop-ScheduledTask $T; End (W); End (L); Start-Sleep 5; [IO.File]::WriteAllText((Join-Path $D 'mesh\cloud.json'), "{`"origin`":`"$cloud`"}")
if ($who -eq 'n') { $j = Get-Content -Raw -Encoding UTF8 (Join-Path $D 'windows.json') | ConvertFrom-Json; $j.PSObject.Properties.Remove('admin'); [IO.File]::WriteAllText((Join-Path $D 'windows.json'), ($j | ConvertTo-Json)); '      windows.json no longer says that it has the rights' }
Start-ScheduledTask $T; Up 'up'; "      $(Now)"; Check 'with the rights' ((Now) -like '*elevated*')
"## a turn under way"
$made = Ask 'POST' '/sessions' @{ runtime = 'claude'; profile = 'cc'; model = 'claude-opus-5-5'; title = 'e2e' }; $th = if ($made.thread.id) { $made.thread.id } else { $made.thread.thread.id }; "      session $($made.key) thread $th"
# (a chat of this machine's own person: this station is in no workspace, whose chats it would not run)
$q = Join-Path $env:RUNNER_TEMP 'ws.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{timeout:5000}); console.log('      own chats: '+d.prepare('UPDATE sessions SET ws=?').run('0'.repeat(26)).changes)"
$ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop'
Ask 'POST' "/threads/$th/messages" @{ text = 'hello-e2e' } | Out-Null
$sw = [Diagnostics.Stopwatch]::StartNew(); while (-not (Lines 'prompts') -and $sw.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 300 }
"      asked: $((Lines 'asked') -join '; ')  started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn is under way' (@(Lines 'prompts').Count -eq 1)
$agent = @(Lines 'prompts')[0].Split(' ')[0]
$runners = "$(& $rs)"; "      $(Talk)"
"## the launcher answers no more, and a release comes: the handover gets no answer (76), the installer restarts"
$old = (L)[0]; Feed $(switch ($who) { 'o' { 'r1' } 'm' { 'r1m' } 'n' { 'r2' } }); [void][Tok]::Freeze($old, $true); $v = if ($who -eq 'n') { 'b2' } else { 'a1' }
$done = { @(L).Count -eq 1 -and (L)[0] -ne $old -and (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction SilentlyContinue) -like "$v*" -and (Said).pid -eq (L)[0] }
if ($who -ne 'm') {
  Follow $done 760; "      $(Now)"; Log 'updat|install:|again'; foreach ($f in 'update.log', 'update.err') { Get-Content (Join-Path $D "run\$f") -Tail 12 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "      $f> $_" } }
  Check 'updated by itself' ($at -ge 0); $T = (Names).Split(',')[0]; Up 'updated'; $n = Now; Check 'the task and the launcher with the rights, windows.json says so' ($n -like '*elevated*' -and $n -like '*Highest*' -and $n -match '"admin": ?true'); "      $(Talk)"
  if ($who -eq 'n') { Check 'at once, not after the backoff' ($at -ge 0 -and $at -lt 240); Check 'the turn goes on, the same one, asked once' ((Talk) -like 'the agent runs, started 1x, asked 1x*') }
  Set-Content (Join-Path $out 'go') 'go'; Start-Sleep 8; Turns
} else {
  $fails = { @(Get-ChildItem (Join-Path $D 'run') -Filter 'update.exit*' -ErrorAction SilentlyContinue | Where-Object { (Get-Content $_.FullName) -match '^1' }).Count -gt 0 }
  Follow $fails 300; Start-Sleep 5; "      as it failed: $(Now)"; "      $(Look)"; "      $(Talk)"; Log 'updat|install:|again'; foreach ($f in 'update.log', 'update.err') { Get-Content (Join-Path $D "run\$f") -Tail 12 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "      $f> $_" } }
  Check 'main''s installer fails there' ($at -ge 0); Check 'the turn goes on' ((Talk) -like 'the agent runs, started 1x, asked 1x*')
  Feed 'none'; [void][Tok]::Freeze($old, $false); Start-Sleep 15; "      the launcher answers again: $(Now)"; "      $(Talk)"
  $broken = { Stop-ScheduledTask $T; End (W); Start-Sleep 3; "      its program gone, the launcher there: $(Now)" }
  "## such a computer: the app's stop"; & $broken; Off; End (L); Down 'stopped' 30; On; Up 'started by hand after'
  "## such a computer: its launcher crashes"; & $broken; End (L); Start-Sleep 45; "      45 s after: launchers $(@(L).Count), programs $(@(W).Count), stations $(@(P).Count)"; Start-ScheduledTask $T; Up 'at the next sign-in (the task run)'
  "## such a computer: a release with this change"; & $broken; $old = (L)[0]; Feed 'r2'; $v = 'b2'; Follow { (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction SilentlyContinue) -like 'b2*' -and @(L).Count -eq 1 -and @(P).Count -eq 1 -and @(Get-ChildItem (Join-Path $D 'run') -Filter 'update.exit*' | Where-Object { (Get-Content $_.FullName) -match '^0' }).Count } 420
  Start-Sleep 10; "      $(Now)"; Check 'updated' ($at -ge 0); Log 'updat' 14
}
} elseif ($part -like 'reg-*') {
$rel = Join-Path $env:GITHUB_WORKSPACE 'rel'; $cloud = 'http://127.0.0.1:8099'
function Feed([string]$n) { "      feed: $((Invoke-WebRequest -UseBasicParsing "$cloud/use?f=$n").Content)" }
$fake = Join-Path $env:RUNNER_TEMP 'fake'; $out = Join-Path $env:RUNNER_TEMP 'fakeout'; New-Item -ItemType Directory -Force $fake, $out | Out-Null
Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $fake 'claude.exe') -TypeDefinition @'
using System; using System.IO; using System.Diagnostics; using System.Threading; using System.Text;
class P { static int Main(string[] a) {
  string o = Environment.GetEnvironmentVariable("FAKE_OUT"); if (o == null) o = @"OUTDIR"; string pid = Process.GetCurrentProcess().Id.ToString();
  if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
  if (a.Length > 0 && a[0] == "auth") { File.AppendAllText(Path.Combine(o, "asked"), pid + " " + string.Join(" ", a) + "\n"); return 0; }
  int i = Array.IndexOf(a, "--session-id"); if (i < 0) i = Array.IndexOf(a, "--resume"); string sid = i >= 0 ? a[i + 1] : "none";
  File.AppendAllText(Path.Combine(o, "started"), pid + " " + string.Join(" ", a).Length + (Array.IndexOf(a, "--resume") >= 0 ? " resume" : " new") + "\n");
  Stream so = Console.OpenStandardOutput(); Action<string> say = delegate(string s) { byte[] b = new UTF8Encoding(false).GetBytes(s + "\n"); so.Write(b, 0, b.Length); so.Flush(); };
  StreamReader si = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)); string l; int n = 0;
  while ((l = si.ReadLine()) != null) { if (l.IndexOf("\"type\":\"user\"") < 0) continue; n++;
    File.AppendAllText(Path.Combine(o, "prompts"), pid + " " + (l.IndexOf("hello-e2e") >= 0 ? "person" : "station") + "\n");
    say("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"" + sid + "\",\"model\":\"default\",\"tools\":[],\"mcp_servers\":[]}");
    say("{\"type\":\"assistant\",\"message\":{\"id\":\"m" + pid + n + "\",\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"working\"}]},\"session_id\":\"" + sid + "\"}");
    while (!File.Exists(Path.Combine(o, "go"))) Thread.Sleep(100);
    File.AppendAllText(Path.Combine(o, "ended"), pid + "\n");
    say("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"duration_ms\":1,\"num_turns\":1,\"session_id\":\"" + sid + "\",\"result\":\"done\"}"); }
  return 0; } }
'@.Replace('OUTDIR', $out)
[Environment]::SetEnvironmentVariable('STILLFAIL_LOCAL_ADMIN', '1', 'User'); [Environment]::SetEnvironmentVariable('FAKE_OUT', $out, 'User')
[Environment]::SetEnvironmentVariable('Path', "$fake;" + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User'); $env:STILLFAIL_LOCAL_ADMIN = '1'; $env:FAKE_OUT = $out; $env:Path = "$fake;$env:Path"
New-Item -ItemType Directory -Force (Join-Path $D 'homes\cc') | Out-Null
[IO.File]::WriteAllText((Join-Path $D 'config.json'), '{"language":"en","updateChannel":"stable","autoUpdate":true,"profiles":[{"id":"cc","name":"Claude","runtime":"claude","home":"homes/cc","access":{"kind":"anthropic-api","key":"sk-ant-fixture-key"},"models":["claude-opus-5-5"]}]}')
foreach ($e in @{ STILLFAIL_NO_DISCOVERY = '1'; STILLFAIL_NO_DHT = '1'; STILLFAIL_HANDOFF_WAIT_SEC = '30'; STILLFAIL_RELEASE_KEYS = (Get-Content (Join-Path $rel 'key.txt')).Trim() }.GetEnumerator()) { [Environment]::SetEnvironmentVariable($e.Key, $e.Value, 'User'); Set-Item "Env:$($e.Key)" $e.Value }
function Ask([string]$method, [string]$path, $body) {
  $port = (Get-Content -Raw (Join-Path $D 'run\mcp.json') | ConvertFrom-Json).port
  try { $r = Invoke-WebRequest -UseBasicParsing -Method $method -Uri "http://127.0.0.1:$port/admin-api$path" -ContentType 'application/json' -Body $(if ($body) { $body | ConvertTo-Json -Compress }) -TimeoutSec 30; $c = if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { [string]$r.Content }; Write-Host "      $method $path : $($r.StatusCode) $($c.Substring(0, [Math]::Min(300, $c.Length)))"; return ($c | ConvertFrom-Json) }
  catch { $t = ''; try { $t = (New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd() } catch {}; Write-Host "      $method $path : $($_.Exception.Message) $t"; return $null }
}
function Lines([string]$f) { @(Get-Content (Join-Path $out $f) -ErrorAction SilentlyContinue) }
function Turns { $q = Join-Path $env:RUNNER_TEMP 'q.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{readOnly:true,timeout:5000}); for (const t of d.prepare('SELECT * FROM turns').all()) console.log('      turn '+JSON.stringify(t).slice(0,400))"; $ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop' }
$rs = { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'stillfail-runner*' -and $_.CommandLine -and $_.CommandLine.Contains($D) } | ForEach-Object { [int]$_.ProcessId } | Sort-Object) }
function Now { $l = @(L); "version $(try { (Get-Content (Join-Path $D 'app\VERSION') -ErrorAction Stop).Substring(0, 4) } catch { 'moving' }), launchers $($l -join '+') $(if ($l) { [Tok]::Elevated($l[0]) }), stations $(@(P) -join '+'), programs $(@(W) -join '+'), task '$((Names).Split(',')[0])' $([string](Get-ScheduledTask ((Names).Split(',')[0])).State) $((Get-ScheduledTask ((Names).Split(',')[0])).Principal.RunLevel), rev $(Rev), windows.json $((Get-Content -Raw -Encoding UTF8 (Join-Path $D 'windows.json') -ErrorAction SilentlyContinue) -replace '\s+', ' ')" }
function Talk { "the agent $(if (Get-Process -Id $agent -ErrorAction SilentlyContinue) { 'runs' } else { 'GONE' }), started $(@(Lines 'started').Count)x, asked $(@(Lines 'prompts').Count)x, runners $((& $rs) -join '+')" }
function Log([string]$like, [int]$n = 30) { Get-Content (Join-Path $D 'stillfail.log') -Encoding UTF8 | Where-Object { $_ -match $like } | Select-Object -Last $n | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(330, $_.Length)))" } }

# what station.json, the port and the processes say, until the station answers again; how long none answered
function Port { try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', (Get-Content -Raw (Join-Path $D 'run\mcp.json') | ConvertFrom-Json).port); $c.Close(); $true } catch { $false } }
function Back([int]$old, [int]$for) { $c = [Diagnostics.Stopwatch]::StartNew(); $script:gone = -1; $script:back = -1
  while ($c.Elapsed.TotalSeconds -lt $for) { $p = @(P); if ($script:gone -lt 0 -and $p.Count -and $p -notcontains $old) { $script:gone = [Math]::Round($c.Elapsed.TotalSeconds, 1) }; if ($p.Count -and $p -notcontains $old -and (Port)) { $script:back = [Math]::Round($c.Elapsed.TotalSeconds, 1); break }; Start-Sleep -Milliseconds 100 } }
function Same([string]$what) { "      $(Talk)"; Check "$what`: the agent goes on, the same one, asked once" ((Talk) -like 'the agent runs, started 1x, asked 1x*') }
function Out { $q = Join-Path $env:RUNNER_TEMP 'out.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{readOnly:true,timeout:5000}); console.log(d.prepare('SELECT outcome FROM turns').all().map(t=>t.outcome??'under-way').join(','))"; (& node --no-warnings $q (Join-Path $D 'stillfail.db')) -join '' }
function Asked { @(Lines 'prompts' | Where-Object { $_ -like '*person*' }).Count }
# (the station may give a turn of its own after one: counted by what a person asked, all ended and every one well)
function Well([int]$asked, [int]$for = 60) { $c = [Diagnostics.Stopwatch]::StartNew(); while (-not ((Asked) -ge $asked -and (Out) -match '^(completed,?)+$') -and $c.Elapsed.TotalSeconds -lt $for) { Start-Sleep -Milliseconds 500 }; $script:well = (Asked) -eq $asked -and (Out) -match '^(completed,?)+$'; "      turns: $(Out), a person's asked $(Asked)x, after $([int]$c.Elapsed.TotalSeconds)s" }
function Again([string]$what, [int]$asked) { Ask 'POST' "/threads/$th/messages" @{ text = "hello-e2e $what" } | Out-Null; Well $asked; Check "$what`: a new message is answered, every turn ended well" $well }
$panic = [uint32]"0xC0000409"

$mode = $part.Split('-')[1]; $T = 'still.fail station'; $r1 = Join-Path $rel 'r1.zip'; $r2 = Join-Path $rel 'r2.zip'
"## installed for still.fail, $(if ($mode -eq 'admin') { 'as administrator' } else { 'without any rights' })"
if ($mode -eq 'admin') { Install 'old-sf' $r1 @{ STILLFAIL_ADMIN = '1' } } else { OwnUpdate 'old-sf' $r1 'Limited' }
Show; Up 'installed'; "      $(Now)"; $lv = if ($mode -eq 'admin') { 'Highest' } else { 'Limited' }
"## a turn under way"
$made = Ask 'POST' '/sessions' @{ runtime = 'claude'; profile = 'cc'; model = 'claude-opus-5-5'; title = 'e2e' }; $th = if ($made.thread.id) { $made.thread.id } else { $made.thread.thread.id }; "      session $($made.key) thread $th"
# (a chat of this machine's own person: this station is in no workspace, whose chats it would not run)
$q = Join-Path $env:RUNNER_TEMP 'ws.mjs'; Set-Content $q "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[2],{timeout:5000}); console.log('      own chats: '+d.prepare('UPDATE sessions SET ws=?').run('0'.repeat(26)).changes)"
$ErrorActionPreference = 'Continue'; & node --no-warnings $q (Join-Path $D 'stillfail.db') 2>&1 | ForEach-Object { "$_" }; $ErrorActionPreference = 'Stop'
Ask 'POST' "/threads/$th/messages" @{ text = 'hello-e2e' } | Out-Null
$sw = [Diagnostics.Stopwatch]::StartNew(); while (-not (Lines 'prompts') -and $sw.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 300 }
"      asked: $((Lines 'asked') -join '; ')  started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn is under way' (@(Lines 'prompts').Count -eq 1)
$agent = @(Lines 'prompts')[0].Split(' ')[0]
$runners = "$(& $rs)"; "      $(Talk)"


# every process of the station, the agent's runner and the agent; and both tasks whole, as Windows exports them
function All { "program $(@(W) -join '+') launcher $(@(L) -join '+') station $(@(P) -join '+') rescue $(@(Of 'stillfail-rescue.exe') -join '+') runners $((& $rs) -join '+') agent $agent $([bool](Get-Process -Id $agent -ErrorAction SilentlyContinue))" }
function Whole([string]$n) { [string](Get-ScheduledTask $n).State + "`n" + (Export-ScheduledTask -TaskName $n) }
function Set1([string]$n) { $t = Get-ScheduledTask $n; "level $($t.Principal.RunLevel), sign-in $($t.Principal.LogonType), triggers $(@($t.Triggers | ForEach-Object { $_.CimClass.CimClassName + '/' + $_.Enabled }) -join '+'), enabled $($t.Settings.Enabled), state $($t.State), last run $((Get-ScheduledTaskInfo $n).LastRunTime.ToString('HH:mm:ss'))" }
function Reg([string]$level) { $o = Join-Path $env:RUNNER_TEMP 'reg.txt'; Remove-Item $o -ErrorAction SilentlyContinue; $f = Join-Path $env:RUNNER_TEMP 'reg.ps1'
  [IO.File]::WriteAllText($f, "`$said = foreach (`$n in '$T', '$T rescue') { try { `$xml = Export-ScheduledTask -TaskName `$n -ErrorAction Stop; Register-ScheduledTask -TaskName `$n -Xml `$xml -Force -ErrorAction Stop | Out-Null; 'done' } catch { 'refused: ' + `$_ } }; [IO.File]::WriteAllText('$o', (`$said -join '; '))", (New-Object Text.UTF8Encoding($true)))
  Register-ScheduledTask 'zz reg' -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$f`"") -Principal (New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel $level) -Force | Out-Null; Start-ScheduledTask 'zz reg'
  $c = [Diagnostics.Stopwatch]::StartNew(); while (-not (Test-Path $o) -and $c.Elapsed.TotalSeconds -lt 90) { Start-Sleep -Milliseconds 300 }; Start-Sleep 1; $script:reg = if (Test-Path $o) { Get-Content -Raw $o } else { 'none' }; Unregister-ScheduledTask 'zz reg' -Confirm:$false }
function Kept([string]$what) { Check "$what`: every process the same one" ((All) -eq $all); foreach ($n in $T, "$T rescue") { $now = Whole $n; Check "$what`: '$n' runs, its definition the same to the byte" ($now -ceq $def[$n] -and $now -like 'Running*') }; Same $what }
$all = All; $def = @{}; foreach ($n in $T, "$T rescue") { $def[$n] = Whole $n; "RESULT before '$n': $(Set1 $n)" }; "RESULT before: $all"
"## the running tasks registered again as they are, in a turn, $lv"
Reg $lv; "RESULT registered again: $reg"; Check 'Windows let it' ($reg -eq 'done; done'); foreach ($n in $T, "$T rescue") { "RESULT after '$n': $(Set1 $n)" }; "RESULT after: $(All)"; Kept 'at once'
Start-Sleep 30; Kept 'after 30 s'
if ($mode -eq 'admin') {
"## the same without the rights"; Reg 'Limited'; "RESULT registered again: $reg"; Check 'refused, both' ($reg -like 'refused*; refused*'); Kept 'refused'
"## an update without the rights: no new name"; $w = "$(W)"; OwnUpdate 'fix-mo' $r2 'Limited'; "      $(Now)"; Check 'the old names, one of each' ((Names) -eq "$T, $T rescue"); foreach ($n in $T, "$T rescue") { Check "'$n' the same to the byte" ((Whole $n) -ceq $def[$n]) }; Check 'its program the same one' ("$(W)" -eq $w); Same 'updated'; Up 'updated'
}
"## the update that renames, in the turn, $lv"
$w = "$(W)"; $z = if ($mode -eq 'admin') { $r1 } else { $r2 }; $sh = Shape $T; $shr = Shape "$T rescue"
OwnUpdate 'fix-mo' $z $lv; $old = $T; $T = 'monoid station'; "      $(Now)"; "RESULT renamed: $(All)"; foreach ($n in $T, "$T rescue") { "RESULT renamed '$n': $(Set1 $n)" }
Check 'the new names, one of each' ((Names) -eq "$T, $T rescue"); Check 'what they do and their rights as the old' ((Shape $T) -ceq $sh -and (Shape "$T rescue") -ceq $shr); Check 'its program the same one' ("$(W)" -eq $w); Same 'renamed'; Check 'its runners the same' ("$(& $rs)" -eq $runners); Up 'renamed'
Set-Content (Join-Path $out 'go') 'go'; Well 1; Turns; Check 'the turn ends well' $well; Again 'after that' 2
}
if ($bad) { "== stillfail.log"; Get-Content (Join-Path $D 'stillfail.log') -Tail 60 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(260, $_.Length)))" } }
Away; "`n$bad failed"; exit $bad
