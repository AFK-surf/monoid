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
  Check "$what`: one station runs, by its task" ($w -eq 1 -and $l -eq 1 -and (Get-ScheduledTask -TaskName $name).State -eq 'Running' -and (Get-Process -Id (Said).pid -ErrorAction SilentlyContinue))
  if ("$name rescue" -notin @(Tasks | ForEach-Object { $_.TaskName })) { Check "$what`: rescue by the new name" $false; return }
  Check "$what`: one rescue runs, by its task" (@(Procs | Where-Object { $_.Name -eq 'stillfail-rescue.exe' }).Count -eq 1 -and (Get-ScheduledTask -TaskName "$name rescue").State -eq 'Running')
}
function Away { foreach ($t in Tasks) { Stop-ScheduledTask -TaskName $t.TaskName; Unregister-ScheduledTask -TaskName $t.TaskName -Confirm:$false }; Procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 3
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($D) -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 1; Remove-Item -Recurse -Force $H -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force (Join-Path $D 'mesh') | Out-Null; Set-Content (Join-Path $D 'mesh\cloud.json') '{}' }
$A = Release 'a1'; $B = Release 'b2'; $C = Release 'c3'; $X = Release 'd4' -Broken
$part = $args[1]
Away
if ($part -eq 'main') {
"## a still.fail station, then on monoid's cloud by the installer from before"
Install 'old-sf' $A; Install 'old-mo' $B; Show; One 'before' 'still.fail station'
$s0 = Shape 'still.fail station'; $r0 = Shape 'still.fail station rescue'
"## the new installer"
Install 'new-mo' $C; Show; One 'renamed' 'monoid station'
Check 'the task is the one before but for its name' ((Shape 'monoid station') -eq $s0); Check 'the rescue task too' ((Shape 'monoid station rescue') -eq $r0)
$p = (Said).startedAt; Install 'new-mo' $C; Show; One 'again, the same release' 'monoid station'; Check 'not restarted' ((Said).startedAt -eq $p)
$w = (Procs | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).ProcessId; Install 'new-mo' $A; Show; One 'the next release' 'monoid station'; Check 'handed over, not restarted' ((Procs | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).ProcessId -eq $w)
"## back to the installer from before"
Install 'old-mo' $B; Show; One 'back' 'monoid station'
"## the task ended and started, as at a sign-in"
# (as a sign-out does: every process of it ends)
Stop-ScheduledTask -TaskName 'monoid station'; Procs | Where-Object { $_.Name -ne 'stillfail-rescue.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 5; Start-ScheduledTask -TaskName 'monoid station'; Start-Sleep 25; Show; One 'started anew' 'monoid station'
"## taken away"
$env:USERPROFILE = $H; $env:STILLFAIL_DATA = $D; Copy-Item (Join-Path $in 'stillfail.ps1') (Join-Path $D 'app\bin\stillfail.ps1') -Force
Register-ScheduledTask -TaskName 'still.fail station' -Xml (Export-ScheduledTask -TaskName 'monoid station') -Force | Out-Null
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $D 'app\bin\stillfail.ps1') uninstall; $env:USERPROFILE = $real; Remove-Item Env:STILLFAIL_DATA
Check 'uninstall leaves no task, by either name' ((Names) -eq ''); Check 'nor a process' (@(Procs).Count -eq 0)
} elseif ($part -eq 'turn') {
"## a turn under way as the name changes"
$fake = Join-Path $env:RUNNER_TEMP 'fake'; $out = Join-Path $env:RUNNER_TEMP 'fakeout'; New-Item -ItemType Directory -Force $fake, $out | Out-Null
Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $fake 'claude.exe') -TypeDefinition @'
using System; using System.IO; using System.Diagnostics; using System.Threading; using System.Text;
class P { static int Main(string[] a) {
  string o = Environment.GetEnvironmentVariable("FAKE_OUT"); if (o == null) o = @"OUTDIR"; string pid = Process.GetCurrentProcess().Id.ToString();
  if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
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
Install 'old-sf' $A; Show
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
$t = [Diagnostics.Stopwatch]::StartNew(); while (-not (Lines 'prompts') -and $t.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 300 }
"      started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn is under way' (@(Lines 'prompts').Count -eq 1)
if ($bad) { Away; exit 1 }
$agent = @(Lines 'prompts')[0].Split(' ')[0]
Install 'new-mo' $B; Show; One 'updated as it runs' 'still.fail station'
"      started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'its agent runs on, the same process' ([bool](Get-Process -Id $agent -ErrorAction SilentlyContinue))
Check 'and was asked nothing twice' (@(Lines 'prompts').Count -eq 1)
Set-Content (Join-Path $out 'go') 'go'; Start-Sleep 30
"      ended: $((Lines 'ended') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn ended in that process, the message given once' (@(Lines 'ended')[0] -eq $agent -and @(Lines 'prompts' | Where-Object { $_ -match 'person' }).Count -eq 1)
"## the next update, no turn running"
Install 'new-mo' $C; Show; One 'renamed' 'monoid station'; Turns
Check 'the message still given once' (@(Lines 'prompts' | Where-Object { $_ -match 'person' }).Count -eq 1)
} elseif ($part -eq 'dup') {
"## a turn under way, the update restarting (the release and installer as they are out)"
$fake = Join-Path $env:RUNNER_TEMP 'fake'; $out = Join-Path $env:RUNNER_TEMP 'fakeout'; New-Item -ItemType Directory -Force $fake, $out | Out-Null
Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $fake 'claude.exe') -TypeDefinition @'
using System; using System.IO; using System.Diagnostics; using System.Threading; using System.Text;
class P { static int Main(string[] a) {
  string o = Environment.GetEnvironmentVariable("FAKE_OUT"); if (o == null) o = @"OUTDIR"; string pid = Process.GetCurrentProcess().Id.ToString();
  if (Array.IndexOf(a, "--version") >= 0) { Console.WriteLine("2.1.0 (Claude Code)"); return 0; }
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
Install 'old-sf' $A; Show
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
$t = [Diagnostics.Stopwatch]::StartNew(); while (-not (Lines 'prompts') -and $t.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 300 }
"      started: $((Lines 'started') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
Check 'the turn is under way' (@(Lines 'prompts').Count -eq 1)
if ($bad) { Away; exit 1 }
$agent = @(Lines 'prompts')[0].Split(' ')[0]
function Tree { "      -- processes"; Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(stillfail|claude|node)' } | Sort-Object CreationDate | ForEach-Object { $l = "$($_.CommandLine)"; "      $($_.ProcessId) parent $($_.ParentProcessId) $($_.CreationDate.ToString('HH:mm:ss.fff')) $($_.Name) $($l.Substring(0, [Math]::Min(230, $l.Length)))" } }
function Runners { "      -- run"; Get-ChildItem (Join-Path $D 'run') -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { "      $($_.FullName.Substring($D.Length)) $($_.Length) $($_.LastWriteTime.ToString('HH:mm:ss.fff'))" }; Get-ChildItem (Join-Path $D 'run\runners') -Filter *.json -ErrorAction SilentlyContinue | ForEach-Object { "      $($_.Name): $(Get-Content -Raw $_.FullName)" } }
function Logs { "      -- logs"; Get-ChildItem $D -Recurse -File -Include *.log -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch '\\app' } | ForEach-Object { "      == $($_.FullName.Substring($D.Length))"; Get-Content $_.FullName -Tail 60 -Encoding UTF8 | ForEach-Object { "      > $($_.Substring(0, [Math]::Min(300, $_.Length)))" } } }
Tree; Runners
$j = Join-Path $D 'run\station.json'; "      station.json $(Get-Content -Raw $j)"
# (as a launcher from before says it: the installer then stops the station and starts it, as it does where a hand-over got no answer)
[IO.File]::WriteAllText($j, ((Get-Content -Raw $j) -replace '"renew": ?1', '"renew":0'))
Install 'old-sf' $B; Show
foreach ($n in 1..4) { "   after $($n * 4 - 4)s: $(Get-Date -Format HH:mm:ss.fff) agents: $(@(Get-Process claude -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ', ')  prompts: $((Lines 'prompts') -join '; ')"; Start-Sleep 4 }
Tree; Runners; Turns; Logs
Check 'one agent at a time' (@(Get-Process claude -ErrorAction SilentlyContinue).Count -eq 1)
Set-Content (Join-Path $out 'go') 'go'; Start-Sleep 8
"      ended: $((Lines 'ended') -join '; ')  prompts: $((Lines 'prompts') -join '; ')"; Turns
} elseif ($part -eq 'off') {
"## turned off, the station still running"
Install 'old-sf' $A; Disable-ScheduledTask -TaskName 'still.fail station' | Out-Null; Disable-ScheduledTask -TaskName 'still.fail station rescue' | Out-Null; Show
Install 'new-mo' $B; Show
Check 'the tasks keep their names and stay off' ((Names) -eq 'still.fail station, still.fail station rescue' -and @(Tasks | Where-Object { $_.Settings.Enabled }).Count -eq 0)
Check 'the station updated and runs' ((Said).pid -and (Get-Process -Id (Said).pid -ErrorAction SilentlyContinue) -and (Get-Content (Join-Path $D 'app\VERSION')).StartsWith('b2'))
"## turned off, an update that cannot hand over"
Get-Process -Id (Said).pid | Out-Null; Procs | Where-Object { $_.Name -ne 'stillfail-rescue.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep 5; Show
Install 'new-mo' $A; Show
Check 'the tasks keep their names and stay off, again' ((Names) -eq 'still.fail station, still.fail station rescue' -and @(Tasks | Where-Object { $_.Settings.Enabled }).Count -eq 0)
Check 'the station runs again' ((Said).pid -and (Get-Process -Id (Said).pid -ErrorAction SilentlyContinue))
"## turned on again, the next update"
Enable-ScheduledTask -TaskName 'still.fail station' | Out-Null; Enable-ScheduledTask -TaskName 'still.fail station rescue' | Out-Null
Install 'new-mo' $C; Show; One 'renamed' 'monoid station'
} elseif ($part -eq 'fail') {
"## a release that does not start: all as before"
Install 'old-sf' $A; Show
$s0 = Shape 'still.fail station'
Install 'new-mo' $X; Start-Sleep 20; Show; One 'rolled back' 'still.fail station'; Check 'the task as it was' ((Shape 'still.fail station') -eq $s0); Check 'no windows.json task' (-not ((Get-Content -Raw (Join-Path $D 'windows.json') -ErrorAction SilentlyContinue) -match '"task"'))
"## then one that does"
Install 'new-mo' $C; Show; One 'renamed after all' 'monoid station'
} else {
"## the power cut as both are there"
Install 'old-sf' $A
Register-ScheduledTask -TaskName 'monoid station' -Xml (Export-ScheduledTask -TaskName 'still.fail station') -Force | Out-Null
Start-ScheduledTask -TaskName 'monoid station'; Start-Sleep 5; Show
Check 'two tasks, one station' (@(Procs | Where-Object { $_.Name -eq 'stillfail-station.exe' }).Count -eq 1)
Install 'new-mo' $B; Show; One 'after the next update' 'monoid station'
"## the name another station has"
Away; Install 'old-sf' $A
Register-ScheduledTask -TaskName 'monoid station' -Action (New-ScheduledTaskAction -Execute 'C:\elsewhere\stillfail-station-w.exe' -Argument 'run') -Force | Out-Null
$w = (Procs | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).ProcessId
Install 'new-mo' $B; Show
Check 'the other task is left as it is' ((Get-ScheduledTask -TaskName 'monoid station').Actions[0].Execute -eq 'C:\elsewhere\stillfail-station-w.exe')
Check 'the station keeps its name and hands over' ((Get-ScheduledTask -TaskName 'still.fail station').State -eq 'Running' -and (Procs | Where-Object { $_.Name -eq 'stillfail-station-w.exe' }).ProcessId -eq $w)
"## still.fail's own cloud"
Away; Install 'old-sf' $A; $s0 = Shape 'still.fail station'; Install 'new-sf' $B; Show; One 'still.fail' 'still.fail station'; Check 'its task as it was' ((Shape 'still.fail station') -eq $s0)
}
Away; "`n$bad failed"; exit $bad
